// lib/sealed-box/box.mjs — a sealed box: one trial's agent in a container that holds
// nothing of earlier trials. `glass ab run --box`, `kgbench --box` and
// `experiment-run --box` run every trial's agent through it.
//
// The container is coding's agent box (`coding box build`): an image with claude,
// copilot, opencode and pi, an entrypoint that drops to your user id, and a network
// gate. The same on macOS, Windows (Docker Desktop) and Linux, because inside it is
// always Linux. What a trial's agent gets:
//
//   - its trial copy, read-write, at the same path (Windows: C:\x → /c/x), and nothing
//     else of the machine: no home directory, no other repository, no /tmp of yours;
//   - a fresh home (tmpfs) holding only the agent's LOGIN, copied from the box home
//     volume (takeLogin; the volume itself is never mounted where an agent runs) by stage.mjs: claude's credentials and account, copilot's config,
//     opencode's auth. Never a session store, a prompt history or a file history —
//     those hold earlier trials' answers, the leak this mode exists to stop;
//   - the provider config of the host the experiment means (pi's agent dir without
//     its sessions, opencode's config), staged into the trial directory;
//   - a network with no route out: an --internal network whose only other member is
//     the gate, which passes what the caller names (glass ab's door, or the LLM
//     proxy's model routes), relays the MCP servers it names, and, for claude, runs a CONNECT
//     proxy limited to its login hosts. Every model call goes through the host's
//     proxy, as it would without the box, so it is measured (and, for glass, scanned).
//
// The agent is the image's build of it, not the host's: both variants run the same one.

import { spawnSync } from 'node:child_process';
import dgram from 'node:dgram';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { LOGIN } from './stage.mjs';
import { boxLimits, boxSecurityArgs, containerEngine, engineIsDesktop, gateHostArgs, gateSecurityArgs } from './engine.mjs';

export const BOX_IMAGE = 'coding-agent-box:latest';
export const BOX_HOME_VOLUME = 'coding-box-home';
export const BOX_HOME = '/home/agent';
const GATE = '/opt/coding-box/gate';
const GATE_CONNECT_PORT = 3128;
const STAGE_IN_BOX = '/opt/glass-ab/stage.mjs';
/** The stdio MCP client (mcp-relay.mjs) as the box sees it: `node <this> <port>`. */
export const MCP_RELAY_IN_BOX = '/opt/glass-ab/mcp-relay.mjs';
const LOGIN_IN_BOX = '/mnt/glass-ab/login';
const HOST_CONFIG_IN_BOX = '/mnt/glass-ab/host';
export const STAGER = fileURLToPath(new URL('./stage.mjs', import.meta.url));
export const MCP_RELAY = fileURLToPath(new URL('./mcp-relay.mjs', import.meta.url));

/** A host path as the box sees it: the same on macOS and Linux; C:\a\b → /c/a/b on Windows. */
export function boxPath(hostPath, platform = process.platform) {
  if (platform !== 'win32') return hostPath;
  const m = /^([A-Za-z]):[\\/]*(.*)$/.exec(hostPath);
  return m ? `/${m[1].toLowerCase()}/${m[2].replace(/\\/g, '/')}` : hostPath.replace(/\\/g, '/');
}

/** Loopback URLs (anywhere in a string: JSON, a proxy URL with credentials) → host.docker.internal. */
export function toBoxUrls(value) {
  return String(value).replace(/(\bhttps?:\/\/(?:[^@/\s"']*@)?)(?:127\.0\.0\.1|localhost|\[::1\])(?=[:/"'\s]|$)/g, '$1host.docker.internal');
}

/** The engine's CLI (docker or podman, engine.mjs): run(<bin>, args). */
const cli = (engine, run, args) => run(engine.bin, args, { encoding: 'utf8', timeout: 60_000 });

/**
 * Can --box run here? A container engine answers (Docker or Podman, engine.mjs), the image
 * is there, and for claude and copilot the box home volume holds a login (you logged in
 * inside the box once). The result carries the engine and the box's limits (sealed profile:
 * CODING_BOX_CPUS / _MEMORY / _PIDS override).
 * @returns {{ ok: true, image, volume, uid, gid, engine, limits } | { ok: false, reason }}
 */
export function boxSupport({ agent, image = BOX_IMAGE, volume = BOX_HOME_VOLUME, run = spawnSync, platform = process.platform, env = process.env, engine = containerEngine({ env, run }) } = {}) {
  if (!engine.ok) return { ok: false, reason: `no container engine is running or installed — install and start Docker or Podman (${engine.reason})` };
  const docker = (r, args) => cli(engine, r, args);
  const img = docker(run, ['image', 'inspect', '--format', '{{.Id}}', image]);
  if (img.status !== 0) return { ok: false, reason: `no image ${image} — build coding's agent box: coding box build` };
  if (agent === 'copilot' && !COPILOT_TOKEN_ENV.some((k) => env[k])) {
    return { ok: false, reason: "copilot's login is in the OS keychain, which a container cannot read — export COPILOT_GITHUB_TOKEN (a token with Copilot access; GH_HOST too for a GitHub Enterprise host)" };
  }
  const vol = docker(run, ['volume', 'inspect', volume]);
  if (vol.status !== 0) {
    if (agent === 'claude' && !env.ANTHROPIC_API_KEY && !env.CLAUDE_CODE_OAUTH_TOKEN) return { ok: false, reason: `no box home volume ${volume} — log claude in inside the box once: coding --claude --box` };
    return { ok: true, image, volume: null, ...ids(platform), engine, limits: boxLimits(engine, { profile: 'sealed', env }) };
  }
  return { ok: true, image, volume, ...ids(platform), engine, limits: boxLimits(engine, { profile: 'sealed', env }) };
}

/** What a run records about its box's engine and limits (run.json, the A/B record). */
export function describeBoxEngine(support) {
  if (!support?.engine) return null;
  const e = support.engine;
  return {
    engine: e.kind, bin: e.bin, rootless: e.rootless, ...(e.os ? { os: e.os } : {}),
    limits: support.limits?.applied ?? null, ...(support.limits?.notes?.length ? { limit_notes: support.limits.notes } : {}),
  };
}

const ids = (platform) => (platform === 'win32' ? { uid: 1000, gid: 1000 } : { uid: process.getuid?.() ?? 1000, gid: process.getgid?.() ?? 1000 });

/** Env keys never carried into the box: the host's own, meaningless or harmful there. */
const HOST_ONLY = new Set(['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'TMP', 'TEMP', 'PWD', 'OLDPWD', 'SHLVL', '_',
  'GIT_CEILING_DIRECTORIES', 'CLAUDE_CODE_TMPDIR', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME',
  'PI_CODING_AGENT_DIR', 'NODE_EXTRA_CA_CERTS', 'OPENCODE_CONFIG', 'COPILOT_PROVIDERS_CONFIG']);
/**
 * Logins given by env: carried in although they are the host's own. copilot's usual login
 * is in the OS keychain, which no container reaches: COPILOT_GITHUB_TOKEN (or GH_TOKEN,
 * with GH_HOST for a GitHub Enterprise host) is how it logs in in the box.
 */
export const LOGIN_ENV = ['COPILOT_GITHUB_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN', 'GH_HOST', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN'];
const COPILOT_TOKEN_ENV = ['COPILOT_GITHUB_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN'];
/** Env keys whose value is a host file the box must read. */
const FILE_ENV = ['NODE_EXTRA_CA_CERTS', 'OPENCODE_CONFIG', 'COPILOT_PROVIDERS_CONFIG'];

/**
 * Stage what the host means the agent to use, into <dir>/host: pi's agent dir without
 * its sessions (mounted read-write so pi can write this trial's), opencode's config.
 * Returns { piDir } — the staged pi dir, or null.
 */
export function stageHostConfig(agent, { env, home, dir }) {
  const out = { piDir: null };
  if (agent === 'pi') {
    // An allow-list: pi's agent dir also holds its sessions (earlier answers) and its own
    // installation (host binaries, of no use in a Linux box).
    const src = env.PI_CODING_AGENT_DIR || path.join(home, '.pi', 'agent');
    const dest = path.join(dir, 'pi-agent');
    fs.mkdirSync(dest, { recursive: true, mode: 0o700 });
    for (const name of PI_FILES) {
      const f = path.join(src, name);
      if (!fs.existsSync(f) || !fs.statSync(f).isFile()) continue;
      // its providers point at the host's loopback (the proxy, a relay): the box's way there
      if (name.endsWith('.json')) fs.writeFileSync(path.join(dest, name), toBoxUrls(fs.readFileSync(f, 'utf8')));
      else fs.copyFileSync(f, path.join(dest, name));
    }
    for (const sub of PI_DIRS) {
      for (const e of safeReaddir(path.join(src, sub))) {
        const f = path.join(src, sub, e);
        if (!fs.statSync(f).isFile()) continue; // pi loads the files themselves; a subdirectory is not copied
        fs.mkdirSync(path.join(dest, sub), { recursive: true });
        fs.copyFileSync(f, path.join(dest, sub, e));
      }
    }
    out.piDir = dest;
  }
  if (agent === 'opencode') {
    const xdg = env.XDG_CONFIG_HOME || path.join(home, '.config');
    const dest = path.join(dir, 'host', 'opencode');
    fs.mkdirSync(dest, { recursive: true });
    for (const name of ['opencode.json', 'opencode.jsonc']) {
      const f = path.join(xdg, 'opencode', name);
      if (fs.existsSync(f)) fs.writeFileSync(path.join(dest, name), toBoxUrls(fs.readFileSync(f, 'utf8')));
    }
    // its login is a file (a provider's OAuth), so the host's own goes in, like pi's
    const auth = path.join(env.XDG_DATA_HOME || path.join(home, '.local', 'share'), 'opencode', 'auth.json');
    if (fs.existsSync(auth)) fs.copyFileSync(auth, path.join(dest, 'auth.json'));
    fs.chmodSync(dest, 0o700);
  }
  fs.mkdirSync(path.join(dir, 'host'), { recursive: true });
  return out;
}

/** pi's config and login, of its agent dir; extensions and prompt templates as files. */
export const PI_FILES = ['models.json', 'models-store.json', 'settings.json', 'auth.json', 'trust.json', 'AGENTS.md', 'SYSTEM.md', 'APPEND_SYSTEM.md'];
const PI_DIRS = ['extensions', 'prompts'];

const safeReaddir = (d) => { try { return fs.readdirSync(d); } catch { return []; } };

/**
 * The container flags every sealed container shares: no capability beyond the entrypoint's,
 * a fresh home and /tmp, your uid. The caller adds its network and limits.
 */
function sealedArgs({ engine, box, name }) {
  return ['run', '--rm', '-i', '--name', name, '--hostname', name, '--label', 'glass.ab.box=1',
    ...boxSecurityArgs(engine),
    '--tmpfs', `${BOX_HOME}:rw,exec,mode=0700`, '--tmpfs', '/tmp:rw,exec,mode=1777',
    '-e', `CODING_BOX_UID=${box.uid}`, '-e', `CODING_BOX_GID=${box.gid}`, '-e', 'CODING_BOX_PASTE=off', '-e', 'DISABLE_AUTOUPDATER=1'];
}

/** stage.mjs in a helper container: the volume mounted, no network, no agent, no trial files. */
function loginHelper({ verb, agent, box, name, mode, input, run, stager }) {
  const engine = box.engine || DOCKER;
  return run(engine.bin, [...sealedArgs({ engine, box, name }), '--network', 'none',
    '-v', `${stager}:${STAGE_IN_BOX}:ro`, '-v', `${box.volume}:${LOGIN_IN_BOX}${mode === 'ro' ? ':ro' : ''}`,
    box.image, 'node', STAGE_IN_BOX, `--${verb}`, agent, '--login', LOGIN_IN_BOX], { encoding: 'utf8', timeout: 60_000, input: input ?? '' });
}

/**
 * The agent's own login files, copied from the volume into <dir>/login. The box gets that
 * directory, never the volume: it also holds the other agents' logins and old sessions.
 * @returns {null | { dir: string, files: object }} null when there is no login to give
 */
export function takeLogin({ agent, box, dir, name, run = spawnSync, stager = STAGER }) {
  if (!box.volume || !LOGIN[agent]?.copy.length) return null;
  const r = loginHelper({ verb: 'export', agent, box, name: `${name}-login`.slice(-63), mode: 'ro', run, stager });
  if (r.status !== 0) throw new Error(`the ${agent} login could not be read from the volume ${box.volume}: ${(r.stderr || r.error?.message || `exit ${r.status}`).trim()}`);
  const files = JSON.parse(r.stdout || '{}');
  if (!Object.keys(files).length) return null;
  const login = path.join(dir, 'login');
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(login, rel)), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(login, rel), text, { mode: 0o600 });
  }
  return { dir: login, files };
}

/**
 * Once the box is gone: a login token the agent refreshed goes back to the volume, and the
 * copy is deleted. The agent could write to that directory, so a file that is now a link, or
 * reached through one, is not read: it would name a file of the host.
 * @returns {string[]} the files written back
 */
export function returnLogin({ agent, box, login, name, run = spawnSync, stager = STAGER }) {
  if (!login) return [];
  try {
    const files = {};
    const root = fs.realpathSync(login.dir);
    for (const rel of LOGIN[agent].writeBack) {
      const f = path.join(root, rel);
      try {
        const st = fs.lstatSync(f);
        if (!st.isFile() || st.size > MAX_LOGIN_BYTES || fs.realpathSync(f) !== f) continue;
        const text = fs.readFileSync(f, 'utf8');
        if (login.files[rel] === undefined || text === login.files[rel]) continue;
        JSON.parse(text);
        files[rel] = text;
      } catch { /* gone, or half-written: the volume keeps what it has */ }
    }
    if (!Object.keys(files).length) return [];
    const r = loginHelper({ verb: 'import', agent, box, name: `${name}-login`.slice(-63), mode: 'rw', input: JSON.stringify(files), run, stager });
    return r.status === 0 ? Object.keys(files) : [];
  } finally {
    fs.rmSync(login.dir, { recursive: true, force: true });
  }
}
const MAX_LOGIN_BYTES = 1024 * 1024;

/**
 * A shell command in a sealed box of its own, on the files an agent left: the trial copy, a
 * fresh home, the same limits, no network, no login and none of the host's environment.
 * What the agent wrote then runs with the box's rights, not yours.
 */
export function boxedShell({ command, env = {}, baseEnv, work, cwd = work, box, name, platform = process.platform }) {
  const engine = box.engine || DOCKER;
  const argv = [...sealedArgs({ engine, box, name }), ...(box.limits?.args || []), '--network', 'none'];
  for (const k of Object.keys(env)) argv.push('-e', k);
  argv.push('-v', `${work}:${boxPath(work, platform)}`, '-w', boxPath(cwd, platform), box.image, 'sh', '-c', command);
  return { bin: engine.bin, args: argv, env: { ...baseEnv, ...Object.fromEntries(Object.entries(env).map(([k, v]) => [k, boxPath(v, platform)])) } };
}

/**
 * The `docker run` for one trial's agent.
 * @param {object} o
 * @param {string} o.agent           claude | copilot | opencode | pi
 * @param {string[]} o.args          the agent's arguments (host paths in them are mapped)
 * @param {object} o.env             the trial's env (session routing included)
 * @param {object} o.baseEnv         the env before the session: only what differs, plus a few, goes in
 * @param {string} o.work            the trial copy (mounted whole)
 * @param {string} [o.cwd]           where in it the agent starts (default: the copy)
 * @param {string} o.dir             the trial directory (staged config lives here)
 * @param {object} o.box             boxSupport() result
 * @param {object} o.net             startBoxNet() result
 * @param {string} o.name            container name
 * @param {object|null} [o.login]    takeLogin() result
 * @param {string[]} [o.read]        more host files the agent must read (mounted read-only)
 * @param {string|null} [o.piDir]    stageHostConfig().piDir
 * @param {string[]} [o.argFiles]    host files glass itself names in the arguments (the pi
 *                                   extension): mounted read-only. A path in YOUR arguments
 *                                   (--agent-arg) is not — the box sees its copy, nothing else.
 * @param {string[]} [o.keep]        env keys carried in even when the host has the same value:
 *                                   the routing a harness wired (ANTHROPIC_BASE_URL, the
 *                                   copilot BYOK, …) may equal what the host's shell already has
 */
export function boxedCommand({ agent, args, env, baseEnv, work, cwd = work, dir, box, net: gate, name, login = null, read = [], piDir = null, argFiles = [], keep = [], platform = process.platform, stager = STAGER, mcpRelay = MCP_RELAY }) {
  const bp = (p) => boxPath(p, platform);
  const engine = box.engine || DOCKER;
  const argv = [...sealedArgs({ engine, box, name }), ...(box.limits?.args || []),
    '--network', gate.network, '--add-host', `host.docker.internal:${gate.ip}`];
  const mounts = new Map();
  const mount = (host, target, mode) => { if (!mounts.has(target)) mounts.set(target, `${host}:${target}${mode === 'ro' ? ':ro' : ''}`); };
  mount(work, bp(work), 'rw');
  mount(path.join(dir, 'host'), HOST_CONFIG_IN_BOX, 'ro');
  mount(stager, STAGE_IN_BOX, 'ro');
  if (gate.mcpPorts?.length) mount(mcpRelay, MCP_RELAY_IN_BOX, 'ro');
  if (login) mount(login.dir, LOGIN_IN_BOX, 'rw'); // rw: a refreshed login token comes back (returnLogin)
  if (piDir) mount(piDir, bp(piDir), 'rw');
  for (const f of read) if (f && fs.existsSync(f)) mount(f, bp(f), 'ro');

  const pass = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined || HOST_ONLY.has(k)) continue;
    if (baseEnv[k] === v && !['LANG', 'LC_ALL', 'TERM', ...LOGIN_ENV, ...keep].includes(k)) continue; // the host's own env stays out
    pass[k] = LOGIN_ENV.includes(k) ? v : toBoxUrls(v);
  }
  for (const k of FILE_ENV) {
    if (!env[k] || !fs.existsSync(env[k])) continue;
    mount(env[k], bp(env[k]), 'ro');
    pass[k] = bp(env[k]);
  }
  if (piDir) pass.PI_CODING_AGENT_DIR = bp(piDir);
  pass.PWD = bp(cwd);
  pass.GIT_CEILING_DIRECTORIES = bp(path.dirname(work));
  // claude is not routed through glass's proxy: its login refresh goes to the gate's
  // CONNECT proxy (its login hosts only). The model calls go to ANTHROPIC_BASE_URL.
  if (agent === 'claude') {
    pass.HTTPS_PROXY = `http://host.docker.internal:${GATE_CONNECT_PORT}`;
    pass.https_proxy = pass.HTTPS_PROXY;
  }
  pass.NO_PROXY = 'host.docker.internal,localhost,127.0.0.1';
  pass.no_proxy = pass.NO_PROXY;
  // `-e KEY` with the value in the docker client's env: tokens never on a command line
  for (const k of Object.keys(pass)) argv.push('-e', k);
  for (const m of mounts.values()) argv.push('-v', m);

  const mapped = args.map((a) => (argFiles.includes(a) && fs.existsSync(a) ? (mount(a, bp(a), 'ro'), bp(a)) : a));
  // mounts added while mapping the arguments
  for (const m of mounts.values()) if (!argv.includes(m)) argv.push('-v', m);
  argv.push('-w', bp(cwd), box.image,
    'node', STAGE_IN_BOX, '--agent', agent, '--login', login ? LOGIN_IN_BOX : '', '--host', HOST_CONFIG_IN_BOX, '--',
    agent, ...mapped);
  return { bin: engine.bin, args: argv, env: { ...baseEnv, ...pass } };
}

/** A box support built by hand (tests, an older caller) names no engine: Docker, as before. */
const DOCKER = { ok: true, bin: 'docker', kind: 'docker', rootless: false, remote: false, os: '', hostName: 'host.docker.internal', controllers: null };

/**
 * How a container reaches the host's 127.0.0.1, by the engine, not the OS: a desktop
 * engine (Docker Desktop on macOS, Windows or Linux, and in WSL through its integration;
 * Rancher Desktop, OrbStack) answers host.docker.internal with the host's loopback. A
 * native engine (Linux, or dockerd inside WSL) does not: its host-gateway is the Docker
 * bridge's address, where the daemon on 127.0.0.1 is not listening — glass forwards it.
 */
export function engineReach({ run = spawnSync, engine = containerEngine({ run }) } = {}) {
  const label = engine.kind === 'podman' ? `podman ${engine.remote ? 'machine' : engine.os || 'native'}${engine.rootless ? ' (rootless)' : ''}` : engine.os;
  return { engine: label || 'unknown', forward: !engineIsDesktop(engine), kind: engine.kind };
}

/**
 * The experiment's network: an --internal network whose only other member is the gate.
 * The gate offers exactly what the caller names:
 *   ports  host ports forwarded as they are (glass ab's door);
 *   llm    ports of an LLM proxy, of which only the model routes pass (gate.mjs LLM_POST,
 *          LLM_GET): the proxy also serves its own routing and settings, to whoever reaches it;
 *   mcp    HTTP MCP servers on the host's loopback, relayed with only their listed tools
 *          ({ port, path, tools }: graphify);
 *   stdio  ports of host-side stdio MCP relays (mcp-relay.mjs startStdioRelay), forwarded
 *          as they are; the box reaches them with `node MCP_RELAY_IN_BOX <port>`;
 * and, for claude, a CONNECT proxy to its login hosts through your web proxy, if you have
 * one. On a native engine (engineReach) a forwarder on the Docker bridge's address
 * carries the gate's connections to each of those on 127.0.0.1 for the run's duration.
 * The agent sees the same either way.
 */
export async function startBoxNet({ id, agent, image, ports = [], llm = [], mcp = [], stdio = [], env = process.env, run = spawnSync, engine = containerEngine({ env, run }), reach = engineReach({ run, engine }), interfaces = os.networkInterfaces }) {
  const docker = (r, args) => cli(engine, r, args);
  const network = `glass-ab-${id}`;
  const gateName = `${network}-gate`;
  const cleanup = [];
  const stop = () => {
    docker(run, ['rm', '-f', gateName]);
    docker(run, ['network', 'rm', network]);
    for (const c of cleanup.reverse()) { try { c(); } catch { /* best effort */ } }
  };
  const fail = (what, res) => {
    stop();
    throw new Error(`the box network: ${what} failed: ${(res?.stderr || res?.stdout || res?.message || '').trim()}`);
  };
  docker(run, ['rm', '-f', gateName]);
  docker(run, ['network', 'rm', network]);
  let res = docker(run, ['network', 'create', '--internal', '--label', 'glass.ab.box=1', network]);
  if (res.status !== 0) fail('creating the internal network', res);
  const upstreamRaw = env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy || '';
  const upstream = upstreamRaw ? toBoxUrls(upstreamRaw) : '';
  const forwardPorts = [...new Set([...ports, ...stdio].map(Number))];
  const gateArgs = ['run', '-d', '--name', gateName, '--label', 'glass.ab.box=1', '--network', 'bridge',
    ...gateSecurityArgs(engine), '--entrypoint', 'node'];
  if (reach.forward) gateArgs.push(...gateHostArgs(engine));
  gateArgs.push(image, `${GATE}/gate.mjs`, '--target', engine.hostName);
  for (const p of forwardPorts) gateArgs.push('--forward', String(p));
  for (const p of llm) gateArgs.push('--llm', String(p));
  for (const r of mcp) gateArgs.push('--mcp', `${r.port}:${r.path}:${r.tools.join(',')}`);
  gateArgs.push('--connect', String(GATE_CONNECT_PORT), '--allow-file', `${GATE}/egress-allow.json`, '--agent', agent);
  if (upstream) gateArgs.push('--upstream', upstream);
  res = docker(run, gateArgs);
  if (res.status !== 0) fail('starting the gate', res);
  // After the gate: podman brings its bridge (podman0) up only once a container is on it, and
  // the forwarders listen on that bridge's address. The gate dials the host per connection, so
  // nothing reaches it before they listen (it is not ready, and on no network of the box's yet).
  if (reach.forward) {
    // Rootless podman's bridge lives in its own network namespace, out of the host's reach;
    // its host.containers.internal is pasta's alias for the host's primary address. There the
    // forwarders listen, answering only connections from this machine (pasta's are).
    const viaPasta = engine.kind === 'podman' && engine.rootless;
    const ip = viaPasta ? await primaryAddress() : bridgeAddress({ run, interfaces, engine });
    if (!ip) fail(viaPasta ? 'reading the host\'s primary address' : 'reading the bridge address', { stderr: viaPasta ? 'no route out to take it from' : 'neither the bridge network nor its interface names one' });
    const hostPorts = [...forwardPorts, ...llm.map(Number), ...mcp.map((r) => Number(r.port))];
    const up = /^https?:\/\/(?:[^@/]*@)?(?:127\.0\.0\.1|localhost):(\d+)/.exec(upstreamRaw);
    if (up) hostPorts.push(Number(up[1]));
    for (const p of new Set(hostPorts)) {
      try {
        const server = await forwarder(ip, p, { localOnly: viaPasta, interfaces });
        cleanup.push(() => server.close());
      } catch (err) { fail(`forwarding ${ip}:${p} to 127.0.0.1:${p}`, err); }
    }
  }
  res = docker(run, ['network', 'connect', network, gateName]);
  if (res.status !== 0) fail('connecting the gate', res);
  res = docker(run, ['inspect', '-f', `{{(index .NetworkSettings.Networks "${network}").IPAddress}}`, gateName]);
  const ip = (res.stdout || '').trim();
  if (res.status !== 0 || !/^\d+\.\d+\.\d+\.\d+$/.test(ip)) fail('reading the gate address', res);
  for (let i = 0; i < 100; i++) {
    const logs = docker(run, ['logs', gateName]);
    if (/"ready":true/.test(`${logs.stdout}`)) return { network, ip, gateName, stop, engine: reach.engine, forwarded: reach.forward, mcpPorts: stdio.map(Number) };
    if (/unknown argument --llm/.test(`${logs.stderr}${logs.stdout}`)) fail('the gate', { stderr: `the image ${image} is older than this checkout — rebuild it: coding box build` });
    if (/"fatal"/.test(`${logs.stderr}${logs.stdout}`)) fail('the gate', logs);
    await new Promise((r) => setTimeout(r, 100));
  }
  fail('waiting for the gate', { stderr: 'not ready after 10 s' });
  return null;
}

/**
 * The host's address on the Docker bridge — where host-gateway points. The bridge network's
 * IPAM names it on some engines and not on others (only the subnet); the bridge interface
 * (docker0) always has it, and on a native engine glass runs on that same host.
 */
export function bridgeAddress({ run = spawnSync, interfaces = os.networkInterfaces, engine = DOCKER } = {}) {
  const ipv4 = (s) => (/^\d+\.\d+\.\d+\.\d+$/.test(s) ? s : null);
  // podman's default network is `podman` (netavark), its interface podman0
  const r = engine.kind === 'podman'
    ? cli(engine, run, ['network', 'inspect', 'podman', '--format', '{{range .Subnets}}{{.Gateway}},{{.Subnet}} {{end}}|{{.NetworkInterface}}'])
    : cli(engine, run, ['network', 'inspect', 'bridge', '--format', '{{range .IPAM.Config}}{{.Gateway}},{{.Subnet}} {{end}}|{{index .Options "com.docker.network.bridge.name"}}']);
  const [configs = '', name = ''] = `${r.stdout || ''}`.trim().split('|');
  const pairs = configs.trim().split(/\s+/).filter(Boolean).map((c) => c.split(','));
  const fromIpam = pairs.map(([gw]) => ipv4(gw)).find(Boolean);
  if (fromIpam) return fromIpam;
  // listed only while the bridge has a container on it (Node skips a link that is down)
  const nic = (interfaces()[name.trim() || 'docker0'] || []).find((a) => a.family === 'IPv4' || a.family === 4);
  if (nic) return nic.address;
  // Docker gives the bridge the first host address of its subnet
  const subnet = pairs.map(([, sn]) => /^(\d+)\.(\d+)\.(\d+)\.(\d+)\/\d+$/.exec(sn || '')).find(Boolean);
  return subnet ? `${subnet[1]}.${subnet[2]}.${subnet[3]}.${Number(subnet[4]) + 1}` : null;
}

/** A TCP forwarder: <ip>:<port> → 127.0.0.1:<port>. Resolves once listening. */
function forwarder(ip, port, { localOnly = false, interfaces = os.networkInterfaces } = {}) {
  return new Promise((resolve, reject) => {
    const server = net.createServer((c) => {
      // on an address the LAN can reach: only this machine's own connections get through
      if (localOnly && !isLocalAddress(c.remoteAddress, interfaces)) { c.destroy(); return; }
      const up = net.connect(port, '127.0.0.1');
      c.pipe(up).pipe(c);
      const end = () => { c.destroy(); up.destroy(); };
      c.on('error', end);
      up.on('error', end);
    });
    server.once('error', reject);
    server.listen(port, ip, () => resolve(server));
  });
}

/** Is `addr` one of this machine's own addresses (loopback included)? */
export function isLocalAddress(addr, interfaces = os.networkInterfaces) {
  const a = String(addr || '').replace(/^::ffff:/, '');
  if (a === '127.0.0.1' || a === '::1') return true;
  return Object.values(interfaces()).flat().some((i) => i && i.address === a);
}

/**
 * The host's primary IPv4 — the source address of its default route (a UDP connect sends
 * nothing). pasta gives a rootless podman namespace this address as host.containers.internal.
 */
export function primaryAddress() {
  return new Promise((resolve) => {
    const sock = dgram.createSocket('udp4');
    sock.once('error', () => { sock.close(); resolve(null); });
    sock.connect(53, '192.0.2.1', () => {
      let a = null;
      try { a = sock.address().address; } catch { /* none */ }
      sock.close();
      resolve(a && a !== '0.0.0.0' ? a : null);
    });
  });
}
