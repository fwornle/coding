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
//
// What glass wrote is recorded in a receipt in the glass home (pi-settings.json):
// the file, and whether glass created it and which directories. `glass uninstall`
// reads it back (removePiCompaction) and takes out exactly that entry, so the
// machine is left as glass found it; an entry the user has since changed stays.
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
export function ensurePiCompaction({ env = process.env, home = os.homedir(), glassHome } = {}) {
  const dir = piAgentDir(env, home);
  const file = path.join(dir, 'settings.json');
  const fileExisted = fs.existsSync(file);
  let settings = {};
  if (fileExisted) {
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
  const createdDirs = missingDirs(dir);
  fs.mkdirSync(dir, { recursive: true });
  writeJson(file, settings);
  if (glassHome) {
    const receipts = readReceipts(glassHome).filter((r) => r.file !== file);
    receipts.push({ file, key: PI_PROXY_AUTO_KEY, reserveTokens: PI_PROXY_AUTO_RESERVE_TOKENS, createdFile: !fileExisted, createdDirs });
    fs.mkdirSync(glassHome, { recursive: true });
    writeJson(receiptFile(glassHome), receipts);
  }
  return { file, written: true };
}

/**
 * Undo what ensurePiCompaction recorded in the glass home's receipt: remove the
 * proxy-auto entry when it still holds the value glass wrote and nothing else,
 * drop the objects that leaves empty, and remove the file and the directories glass
 * created when nothing else is in them. Anything the user changed since stays.
 * @returns {{ file: string, result: string }[]}
 */
export function removePiCompaction({ glassHome }) {
  const out = [];
  for (const r of readReceipts(glassHome)) {
    if (!fs.existsSync(r.file)) { out.push({ file: r.file, result: 'gone' }); continue; }
    let settings;
    try { settings = JSON.parse(fs.readFileSync(r.file, 'utf8').replace(/^\uFEFF/, '')); } catch { out.push({ file: r.file, result: 'unreadable, left alone' }); continue; }
    const overrides = settings?.compaction?.modelOverrides;
    const entry = isPlainObject(overrides) ? overrides[r.key] : undefined;
    if (!isPlainObject(entry) || entry.reserveTokens !== r.reserveTokens || Object.keys(entry).length !== 1) {
      out.push({ file: r.file, result: 'changed since, left alone' }); continue;
    }
    delete overrides[r.key];
    if (!Object.keys(overrides).length) delete settings.compaction.modelOverrides;
    if (!Object.keys(settings.compaction).length) delete settings.compaction;
    if (r.createdFile && !Object.keys(settings).length) {
      fs.rmSync(r.file, { force: true });
      for (const d of [...(r.createdDirs || [])].reverse()) {
        try { fs.rmdirSync(d); } catch { break; } // not empty: pi has put its own files there
      }
      out.push({ file: r.file, result: 'removed' });
    } else {
      writeJson(r.file, settings);
      out.push({ file: r.file, result: 'entry removed' });
    }
  }
  return out;
}

const receiptFile = (glassHome) => path.join(glassHome, 'pi-settings.json');

function readReceipts(glassHome) {
  try {
    const v = JSON.parse(fs.readFileSync(receiptFile(glassHome), 'utf8'));
    return Array.isArray(v) ? v : [];
  } catch { return []; }
}

/** The directories mkdir -p would create for `dir`, outermost first. */
function missingDirs(dir) {
  const missing = [];
  for (let d = path.resolve(dir); !fs.existsSync(d); d = path.dirname(d)) {
    missing.unshift(d);
    if (path.dirname(d) === d) break;
  }
  return missing;
}

function writeJson(file, value) {
  const tmp = `${file}.${process.pid}.part`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  fs.renameSync(tmp, file);
}
