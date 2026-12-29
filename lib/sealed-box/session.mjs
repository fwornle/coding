// lib/sealed-box/session.mjs — many agent processes, each in its own sealed box, for one run.
//
// box.mjs builds one box. A harness that runs a matrix (kgbench, experiment-run) needs the
// same thing many times over, for several agents: this opens it once per run.
//
//   const session = await openBoxSession({ id, agents, proxyPort, … });
//   const cmd = session.command({ agent, args, env, cwd });   // spawn cmd.bin cmd.args { env: cmd.env }
//   …                                                          // when it exits: cmd.cleanup()
//   session.stop();
//
// Per agent: Docker, the image and a login are checked up front (a run that cannot box
// every agent it names is refused, never run partly on the host), and one gated network is
// started, offering the LLM proxy's model routes and whatever MCP relays the caller names. Per
// process: a fresh staging directory (the agent's provider config, taken from the env the
// harness built for it) and a container named for removal, since killing the docker client
// does not stop the container.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { BOX_HOME_VOLUME, BOX_IMAGE, boxSupport, boxedCommand, describeBoxEngine, returnLogin, stageHostConfig, startBoxNet, takeLogin } from './box.mjs';
import { ROUTING_ENV_VARS, wireAgentEnv } from '../agents/proxy-routing.mjs';

/**
 * Env a harness sets on purpose: carried into the box even when the host's shell already has
 * the same value (a coding-launched shell has ANTHROPIC_BASE_URL already).
 */
export const BOX_KEEP_ENV = [...ROUTING_ENV_VARS, 'CODING_KNOWLEDGE_INJECTION', 'TASK_ID',
  'CODING_EXPERIMENT_TASK_ID', 'CODING_EXPERIMENT_GOAL'];

/** A Docker-safe name part: lowercase, [a-z0-9_.-]. */
export const dockerSafe = (s) => String(s).toLowerCase().replace(/[^a-z0-9_.-]/g, '-');

/**
 * @param {object} o
 * @param {string} o.id              names the networks and containers (kgbench-<run>, exp-<run>)
 * @param {string[]} o.agents        every agent the run will box
 * @param {number|string} o.proxyPort the LLM proxy's port on the host; only its model routes pass
 * @param {Array<{port,path,tools}>} [o.mcp]  HTTP MCP relays (box.mjs startBoxNet)
 * @param {number[]} [o.stdio]       ports of host-side stdio MCP relays
 * @returns {Promise<object>} the session — or throws, naming every agent that cannot be boxed
 */
export async function openBoxSession({
  id, agents, proxyPort, mcp = [], stdio = [], image = BOX_IMAGE, volume = BOX_HOME_VOLUME, env = process.env,
  support = boxSupport, startNet = startBoxNet, run = spawnSync, home = os.homedir(),
}) {
  const supports = {};
  const refused = [];
  for (const agent of [...new Set(agents)]) {
    const s = support({ agent, image, volume, env });
    if (s.ok) supports[agent] = s; else refused.push(`${agent}: ${s.reason}`);
  }
  if (refused.length) throw new Error(`--box cannot run here — ${refused.join('; ')}`);
  // one engine for the run (boxSupport detected it); the CLI that removes its containers
  const first = Object.values(supports)[0];
  const engine = first?.engine;
  const bin = engine?.bin || 'docker';

  const nets = new Map();
  const live = new Set();
  const stop = () => {
    for (const cleanup of [...live]) cleanup();
    for (const n of nets.values()) { try { n.stop(); } catch { /* best effort */ } }
    nets.clear();
  };
  const safeId = dockerSafe(id);
  try {
    for (const agent of Object.keys(supports)) {
      nets.set(agent, await startNet({ id: `${safeId}-${agent}`, agent, image, env, llm: [Number(proxyPort)], mcp, stdio, ...(engine ? { engine } : {}) }));
    }
  } catch (err) {
    stop();
    throw err;
  }
  let n = 0;
  return {
    describe: {
      image,
      volume: Object.values(supports).some((s) => s.volume) ? volume : null,
      engine: [...nets.values()][0]?.engine ?? null,
      forwarded_ports: [Number(proxyPort)],
      // the engine kind and the limits every cell ran under: runs compare only like with like
      ...(describeBoxEngine(first) ? { runtime: describeBoxEngine(first) } : {}),
    },

    /**
     * The env as a box needs it routed. copilot's own route (api.githubcopilot.com) is closed
     * in the box, so an unwired copilot is wired to the proxy's BYOK seam here, or refused.
     */
    async routeEnv(agent, agentEnv, { model, taskId } = {}) {
      if (agent !== 'copilot' || agentEnv.COPILOT_PROVIDER_BASE_URL) return agentEnv;
      const wired = await wireAgentEnv('copilot', agentEnv, { model, taskId, port: proxyPort, tries: 1, retryDelayMs: 0 });
      if (wired.unrouted) throw new Error('--box: copilot could not be routed to the LLM proxy (BYOK), and its own route is closed in the box');
      return wired.env;
    },

    /**
     * The engine command (docker or podman) for one agent process, run in `cwd` with `work` mounted (default:
     * cwd). Call cleanup() once it has exited: it removes the container and the staging.
     */
    command({ agent, args, env: agentEnv, cwd, work = cwd, baseEnv = process.env }) {
      if (!supports[agent]) throw new Error(`--box: ${agent} was not opened in this session`);
      n += 1;
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${safeId.slice(0, 40)}-box-`));
      const name = `${safeId}-${agent}-${n}`.slice(0, 63);
      const { piDir } = stageHostConfig(agent, { env: agentEnv, home, dir });
      let login;
      try { login = takeLogin({ agent, box: supports[agent], dir, name, run }); } catch (err) {
        fs.rmSync(dir, { recursive: true, force: true });
        throw err;
      }
      const cmd = boxedCommand({
        login, agent, args, env: agentEnv, baseEnv, work, cwd, dir, box: supports[agent], net: nets.get(agent), name,
        piDir, keep: BOX_KEEP_ENV,
      });
      const cleanup = () => {
        if (!live.delete(cleanup)) return;
        run(bin, ['rm', '-f', name], { encoding: 'utf8', timeout: 60_000 });
        try { returnLogin({ agent, box: supports[agent], login, name, run }); } catch { /* the volume keeps the login it has */ }
        fs.rmSync(dir, { recursive: true, force: true });
      };
      live.add(cleanup);
      return { ...cmd, name, cleanup };
    },

    stop,
  };
}
