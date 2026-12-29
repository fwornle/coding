/**
 * kgbench --box: every cell's agent in a sealed box (lib/sealed-box/box.mjs).
 *
 * The sandbox (lib/kgbench/sandbox.mjs) controls what is in the TREE. It cannot control what
 * the agent brings with it: the host's session stores, prompt history, memory index and user
 * hooks are all reachable from a cell that runs on the host, and each has carried an answer
 * into a cell before (runner.mjs agentEnv documents one). In a box the agent sees the run
 * tree and a fresh home holding only its login. Nothing of an earlier cell survives into the
 * next one.
 *
 * WHAT THE BOX GETS, PER RUN:
 *   - the LLM proxy's model routes, relayed by the gate: model calls stay measured, as on the
 *     host; the proxy's settings, routing and usage records are refused;
 *   - each HTTP MCP server an arm names on the host's loopback (graphify), relayed by the
 *     gate with only the tools the arms are granted;
 *   - each stdio MCP server an arm names (codegraph, `docker exec -i coding-services …`),
 *     run ON THE HOST per connection by a relay (lib/sealed-box/mcp-relay.mjs). The box has
 *     no Docker socket, so it could not start that command itself, and must not;
 *   - for claude, a CONNECT proxy to its login hosts only.
 * Nothing else: no other port, no route out.
 *
 * The MCP config is rewritten ONCE, at arm resolution (boxMcpConfig): every place that
 * derives an agent's server list from it — claude's --mcp-config, copilot's .vscode/mcp.json,
 * opencode's pinned config — then names the box's way to the same servers.
 */

import { BOX_HOME_VOLUME, BOX_IMAGE, MCP_RELAY_IN_BOX, toBoxUrls } from '../sealed-box/box.mjs';
import { startStdioRelay } from '../sealed-box/mcp-relay.mjs';
import { openBoxSession } from '../sealed-box/session.mjs';

const isLoopbackUrl = (u) => {
  try { return /^(localhost|127\.0\.0\.1|\[::1\])$/.test(new URL(u).hostname); } catch { return false; }
};
const isHttp = (s) => s.type === 'http' || s.type === 'sse' || Boolean(s.url);
const stdioKey = (s) => JSON.stringify([s.command ?? '', ...(s.args ?? [])]);

/**
 * What the gate must offer for these arms: the HTTP MCP servers on the host's loopback (with
 * the union of the tools the arms grant on each) and the distinct stdio servers.
 * @returns {{ http: Array<{port:number, path:string, tools:string[]}>, stdio: Array<{key:string, command:string, args:string[], env?:object}> }}
 */
export function mcpNeeds(arms) {
  const http = new Map();
  const stdio = new Map();
  for (const arm of arms) {
    for (const [name, s] of Object.entries(arm.mcpConfig?.mcpServers ?? {})) {
      if (isHttp(s)) {
        if (!isLoopbackUrl(s.url)) continue; // not on this host: the box has no route to it anyway
        const u = new URL(s.url);
        const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
        const key = `${port}:${u.pathname}`;
        const entry = http.get(key) ?? { port, path: u.pathname, tools: new Set() };
        const prefix = `mcp__${name}__`;
        for (const t of arm.allowedTools ?? []) if (t.startsWith(prefix)) entry.tools.add(t.slice(prefix.length));
        http.set(key, entry);
      } else {
        const key = stdioKey(s);
        if (!stdio.has(key)) stdio.set(key, { key, command: s.command ?? '', args: s.args ?? [], ...(s.env ? { env: s.env } : {}) });
      }
    }
  }
  return {
    // a server whose tools no arm grants is still relayed with none: every call refused
    http: [...http.values()].filter((r) => r.tools.size).map((r) => ({ ...r, tools: [...r.tools].sort() })),
    stdio: [...stdio.values()],
  };
}

/**
 * An arm's MCP config as the box must see it: loopback URLs → the gate; a stdio server →
 * the relay client on the port its host-side relay listens on (`ports`, by stdioKey).
 */
export function boxMcpConfig(mcpConfig, ports) {
  const servers = {};
  for (const [name, s] of Object.entries(mcpConfig?.mcpServers ?? {})) {
    if (isHttp(s)) { servers[name] = { ...s, url: toBoxUrls(s.url) }; continue; }
    const port = ports.get(stdioKey(s));
    if (!port) throw new Error(`kgbench --box: no relay for MCP server ${name}`);
    // env stays on the host side: the relay runs the real command there
    servers[name] = { command: 'node', args: [MCP_RELAY_IN_BOX, String(port)] };
  }
  return { ...mcpConfig, mcpServers: servers };
}

/**
 * Set up the boxes for one run: start the stdio relays, rewrite the arms' MCP config, and
 * open a box session (lib/sealed-box/session.mjs) — which checks every agent can run boxed
 * and refuses the run, rather than run those cells on the host under a run that says `box`.
 *
 * @returns {Promise<{ arms: object[], box: object }>} the arms with box MCP config, and the session
 */
export async function createKgbenchBox({
  runId, agents, arms, proxyPort, image = BOX_IMAGE, volume = BOX_HOME_VOLUME, env = process.env,
  log = () => {}, startRelay = startStdioRelay, open = openBoxSession,
}) {
  const needs = mcpNeeds(arms);
  const relays = [];
  const ports = new Map();
  const closeRelays = () => { for (const r of relays) { try { r.close(); } catch { /* best effort */ } } };
  try {
    for (const s of needs.stdio) {
      const r = await startRelay({ command: s.command, args: s.args, env: { ...env, ...(s.env ?? {}) }, log: (l) => log(`  mcp relay (${s.command}): ${l.trim()}`) });
      relays.push(r);
      ports.set(s.key, r.port);
    }
    const boxedArms = arms.map((a) => ({ ...a, mcpConfig: boxMcpConfig(a.mcpConfig, ports) }));
    const session = await open({
      id: `kgbench-${runId}`, agents, proxyPort, mcp: needs.http, stdio: [...ports.values()], image, volume, env,
    });
    const box = {
      ...session,
      describe: {
        ...session.describe,
        mcp_http_relays: needs.http,
        mcp_stdio_relays: needs.stdio.map((s) => [s.command, ...s.args].join(' ')),
      },
      stop() { session.stop(); closeRelays(); },
    };
    return { arms: boxedArms, box };
  } catch (err) {
    closeRelays();
    throw err;
  }
}
