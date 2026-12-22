// lib/glass/pi-settings.mjs — the one setting glass writes into pi's own config:
// the compaction reserve of the proxy's auto model.
//
// pi compacts a session when its context exceeds contextWindow - reserveTokens.
// proxy-auto has a 200k window; with pi's default reserve (16k) a session grows to
// ~184k before it compacts, long past the proxy's local-demotion ceiling, so every
// late turn is answered by the standard model. A 120k reserve compacts at ~80k.
//
// pi has no environment override for this, so it goes into settings.json
// (PI_CODING_AGENT_DIR, else ~/.pi/agent) — the same entry coding writes
// (lib/agents/proxy-routing.mjs writePiSettings). Only filled in when that model
// has no reserve yet: a reserve the user set is theirs, as is everything else in
// the file. A file pi itself could not read is left alone.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** The model whose reserve glass fills in, provider-qualified as pi keys it. */
export const PI_PROXY_AUTO_KEY = 'rapid-proxy-pi/proxy-auto';
/** Its reserve: compaction at ~80k of a 200k window. */
export const PI_PROXY_AUTO_RESERVE_TOKENS = 120000;

const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

/** pi's agent dir, as pi resolves it. */
export function piAgentDir(env = process.env, home = os.homedir()) {
  return env.PI_CODING_AGENT_DIR || path.join(home, '.pi', 'agent');
}

/**
 * Fill in proxy-auto's compaction reserve in pi's settings.json when absent.
 * @returns {{ file: string, written: boolean, reason?: string }}
 */
export function ensurePiCompaction({ env = process.env, home = os.homedir() } = {}) {
  const dir = piAgentDir(env, home);
  const file = path.join(dir, 'settings.json');
  let settings = {};
  if (fs.existsSync(file)) {
    try {
      const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
      settings = text.trim() ? JSON.parse(text) : {};
    } catch (e) {
      return { file, written: false, reason: `unreadable: ${e.message}` };
    }
    if (!isPlainObject(settings)) return { file, written: false, reason: 'not a JSON object' };
  }
  const compaction = isPlainObject(settings.compaction) ? settings.compaction : {};
  const overrides = isPlainObject(compaction.modelOverrides) ? compaction.modelOverrides : {};
  const entry = isPlainObject(overrides[PI_PROXY_AUTO_KEY]) ? overrides[PI_PROXY_AUTO_KEY] : {};
  if (entry.reserveTokens !== undefined) return { file, written: false, reason: 'already set' };
  entry.reserveTokens = PI_PROXY_AUTO_RESERVE_TOKENS;
  overrides[PI_PROXY_AUTO_KEY] = entry;
  compaction.modelOverrides = overrides;
  settings.compaction = compaction;
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${file}.${process.pid}.part`;
  fs.writeFileSync(tmp, `${JSON.stringify(settings, null, 2)}\n`);
  fs.renameSync(tmp, file);
  return { file, written: true };
}
