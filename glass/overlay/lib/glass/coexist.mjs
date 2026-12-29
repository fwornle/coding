// lib/glass/coexist.mjs — another local LLM proxy on the same machine (coding's
// on 12435, a gateway shim, …), which glass cannot see through.
//
//   claude    an ANTHROPIC_BASE_URL on loopback that is not glass: glass forwards
//             there, so the call is recorded twice (both counts are right, the
//             sum is not) and the other tool files it under glass's session id
//   opencode, providers with a plain-HTTP base URL (a local model server, another
//   pi,       tool's proxy) are relayed through the daemon for the run: measured, and
//   copilot   (copilot: its BYOK provider, COPILOT_PROVIDER_BASE_URL)
//             named with the glass session, so a proxy there files its copy under
//             glass's task id and the combined usage view counts the call once. No
//             warning: nothing is left to fix.
//   tmux      started inside an existing tmux session, glass takes over its status
//             bar for the run (and puts it back afterwards)
//
// Pure apart from reading the agents' config files. Never edits them.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

function loopbackUrl(raw) {
  try {
    const u = new URL(raw);
    return LOOPBACK.has(u.hostname) ? u : null;
  } catch {
    return null;
  }
}

/** JSON (or JSONC: // and /* comments, trailing commas) → object, else null. */
export function parseLoose(text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  try { return JSON.parse(text); } catch { /* try JSONC */ }
  const stripped = text
    .replace(/("(?:[^"\\]|\\.)*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (m, str) => str || '')
    .replace(/,(\s*[}\]])/g, '$1');
  try { return JSON.parse(stripped); } catch { return null; }
}

function readJson(file) {
  try { return parseLoose(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

/**
 * opencode's project config files, outermost first: `opencode.json` (or `.jsonc`) in
 * each directory from the nearest git root down to `cwd`, as opencode looks for them.
 * Without a git root above `cwd`, only `cwd` itself. Empty when no `cwd` is given.
 */
function opencodeProjectConfigs(cwd) {
  if (!cwd) return [];
  const start = path.resolve(cwd);
  const dirs = [];
  for (let d = start; ; d = path.dirname(d)) {
    dirs.unshift(d);
    if (fs.existsSync(path.join(d, '.git'))) break;
    if (path.dirname(d) === d) { dirs.splice(0, dirs.length, start); break; }
  }
  return dirs.map((d) => readJson(path.join(d, 'opencode.json')) || readJson(path.join(d, 'opencode.jsonc')));
}

/**
 * opencode's merged config (model + providers), in opencode's order: the global file,
 * OPENCODE_CONFIG, the project's files (when `cwd` is given), then OPENCODE_CONFIG_CONTENT.
 */
export function opencodeConfig(env = process.env, home = os.homedir(), cwd = null) {
  const xdg = env.XDG_CONFIG_HOME || path.join(home, '.config');
  const layers = [
    readJson(path.join(xdg, 'opencode', 'opencode.json')) || readJson(path.join(xdg, 'opencode', 'opencode.jsonc')),
    env.OPENCODE_CONFIG ? readJson(env.OPENCODE_CONFIG) : null,
    ...opencodeProjectConfigs(cwd),
    parseLoose(env.OPENCODE_CONFIG_CONTENT),
  ].filter((c) => c && typeof c === 'object');
  let model = null;
  const providers = {};
  for (const c of layers) {
    if (typeof c.model === 'string') model = c.model;
    for (const [id, p] of Object.entries(c.provider || {})) {
      providers[id] = { ...providers[id], ...p, options: { ...providers[id]?.options, ...p?.options } };
    }
  }
  return { model, providers };
}

/** opencode providers with a plain-HTTP base URL: id → URL. glass relays these for a run. */
export function opencodeHttpProviders(env = process.env, home = os.homedir(), cwd = null) {
  const out = {};
  for (const [id, p] of Object.entries(opencodeConfig(env, home, cwd).providers)) {
    const url = p?.options?.baseURL;
    if (typeof url === 'string' && /^http:\/\//i.test(url)) out[id] = url;
  }
  return out;
}

/**
 * Where opencode's built-in github-copilot provider sends its calls: copilot-api.<tenant>
 * for an enterprise login, else the public Copilot API. glass relays it there by
 * configuration, so opencode's own login reaches the daemon without interception.
 * Reads only the login's `enterpriseUrl`, never its tokens. null when opencode has no
 * github-copilot login, or its config already gives the provider a base URL (plain
 * HTTP is relayed as such; an HTTPS one is the user's choice and is left alone).
 */
export function opencodeCopilotUpstream(env = process.env, home = os.homedir(), cwd = null) {
  if (opencodeConfig(env, home, cwd).providers['github-copilot']?.options?.baseURL) return null;
  const dataHome = env.XDG_DATA_HOME || path.join(home, '.local', 'share');
  const login = readJson(path.join(dataHome, 'opencode', 'auth.json'))?.['github-copilot'];
  if (!login || typeof login !== 'object') return null;
  const domain = String(login.enterpriseUrl || '').replace(/^https?:\/\//i, '').replace(/\/.*$/, '').toLowerCase();
  return domain ? `https://copilot-api.${domain}` : 'https://api.githubcopilot.com';
}

/** The relay id of copilot's BYOK provider. */
export const COPILOT_BYOK = 'copilot-byok';

/**
 * copilot's BYOK provider when the environment sets one on plain HTTP: { 'copilot-byok': URL },
 * else {}. copilot reads COPILOT_PROVIDER_BASE_URL only while COPILOT_PROVIDERS_CONFIG names
 * no file (a file named there wins over the variables), so then there is nothing to relay.
 */
export function copilotHttpProviders(env = process.env) {
  const url = env.COPILOT_PROVIDER_BASE_URL;
  if (env.COPILOT_PROVIDERS_CONFIG || typeof url !== 'string' || !/^http:\/\//i.test(url)) return {};
  return { [COPILOT_BYOK]: url };
}

const piDir = (env, home) => env.PI_CODING_AGENT_DIR || path.join(home, '.pi', 'agent');

/** pi's own providers (models.json): id → provider. */
export function piProviders(env = process.env, home = os.homedir()) {
  return readJson(path.join(piDir(env, home), 'models.json'))?.providers || {};
}

/** The GitHub Enterprise domain of opencode's or pi's github-copilot login, or null. Never reads its tokens out. */
export function copilotEnterprise(agent, env = process.env, home = os.homedir()) {
  const file = agent === 'opencode' ? path.join(env.XDG_DATA_HOME || path.join(home, '.local', 'share'), 'opencode', 'auth.json')
    : agent === 'pi' ? path.join(piDir(env, home), 'auth.json') : null;
  const url = file && readJson(file)?.['github-copilot']?.enterpriseUrl;
  return url ? String(url).replace(/^https?:\/\//i, '').replace(/\/.*$/, '').toLowerCase() || null : null;
}

/** pi providers (models.json) with a plain-HTTP base URL: id → URL. glass relays these for a run. */
export function piHttpProviders(env = process.env, home = os.homedir()) {
  const out = {};
  for (const [id, p] of Object.entries(piProviders(env, home))) {
    const url = p?.baseUrl;
    if (typeof url === 'string' && /^http:\/\//i.test(url)) out[id] = url;
  }
  return out;
}

/**
 * The providers a `glass <agent>` session relays through the daemon: the agent's
 * plain-HTTP providers (copilot: its BYOK provider; one already on this daemon — a nested glass run — is left
 * as it is), and opencode's github-copilot login, relayed to its Copilot API host
 * (that relay needs no interception, so it stays on under --no-intercept).
 */
export function sessionRelays(agent, { env = process.env, home = os.homedir(), cwd = null, port, intercept = true }) {
  const plainHttp = agent === 'opencode' ? opencodeHttpProviders(env, home, cwd)
    : agent === 'pi' ? piHttpProviders(env, home)
      : agent === 'copilot' ? copilotHttpProviders(env) : {};
  const relays = intercept
    ? Object.fromEntries(Object.entries(plainHttp).filter(([, url]) => !url.startsWith(`http://127.0.0.1:${port}/relay/`)))
    : {};
  const copilot = agent === 'opencode' && !relays['github-copilot'] ? opencodeCopilotUpstream(env, home, cwd) : null;
  if (copilot) relays['github-copilot'] = copilot;
  return relays;
}

/**
 * What `glass doctor` warns about when glass shares the machine with another proxy.
 * @returns {string[]} one line per finding, empty when there is nothing to say
 */
export function coexistWarnings({ env = process.env, home = os.homedir(), port, glassTmux = Boolean(env.GLASS_TMUX_OWNED) } = {}) {
  const lines = [];
  const base = env.ANTHROPIC_BASE_URL && loopbackUrl(env.ANTHROPIC_BASE_URL);
  if (base && Number(base.port) !== port) {
    lines.push(`claude: ANTHROPIC_BASE_URL=${env.ANTHROPIC_BASE_URL} is another local proxy — glass claude forwards through it and both record each call. Start glass from a terminal that tool's launcher did not set up.`);
  }
  if (env.TMUX && !glassTmux) {
    lines.push('tmux: inside an existing tmux session — glass <agent> shows its status bar there for the run and restores yours afterwards. --no-tmux leaves it alone.');
  }
  return lines;
}
