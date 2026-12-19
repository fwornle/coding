// lib/glass/keys.mjs — glass's secrets, owner-only `NAME=value` files.
//
//   CLUSTER_OPS_KEY   the cluster's gateway key: model lists on the Cluster page, and
//                     offload to a cluster gateway
//   OFFLOAD_KEY       an offload endpoint's key when it is not a cluster gateway
//                     — these two in the machine's SHARED offload .env
//                     (home.mjs offloadHome: ~/.config/llm-offload/.env), the file
//                     coding's proxy reads its cluster key from too, so one key
//                     serves both tools
//   CLUSTER_MON_KEY   the cluster's status services' key (read-only node status),
//                     in GLASS_HOME/.env
//
// Comments, blank lines and any other variable are kept as they are when glass
// writes one of its own. A file other users can read is refused (POSIX only;
// Windows has no such mode bits). Re-read on every call: a hand edit applies to
// the next request.
//
// Moved once, never copied: the single-key files of earlier set-ups (cluster.key,
// cluster-status.key, offload.key) into GLASS_HOME/.env, and a shared key found
// there into the shared .env. A file whose variable is not set yet becomes that
// variable; one holding the same value is removed; one holding another value is
// left in place and reported, since glass cannot tell which is right.
import fs from 'node:fs';
import path from 'node:path';

// No import from the proxy here: coding's obs-api loads this module (through
// cluster.mjs) from the source tree, where glass's proxy/ does not exist.
import { offloadHome } from './home.mjs';

export const KEY_NAMES = { ops: 'CLUSTER_OPS_KEY', mon: 'CLUSTER_MON_KEY', offload: 'OFFLOAD_KEY' };
const LEGACY = { ops: 'cluster.key', mon: 'cluster-status.key', offload: 'offload.key' };

const LINE = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/;

/** `NAME=value` pairs of a .env text; quotes around a value are dropped. */
export function parseEnv(text) {
  const out = {};
  for (const line of String(text || '').split(/\r?\n/)) {
    if (/^\s*#/.test(line)) continue;
    const m = LINE.exec(line);
    if (!m) continue;
    let v = m[2].trim();
    if (/^(['"]).*\1$/.test(v)) v = v.slice(1, -1);
    out[m[1]] = v;
  }
  return out;
}

/** `text` with `name` set to `value` in place, appended when absent, removed when value is ''. */
export function setEnvLine(text, name, value) {
  const lines = String(text || '').split(/\r?\n/);
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  const at = lines.findIndex((l) => !/^\s*#/.test(l) && LINE.exec(l)?.[1] === name);
  if (!value) { if (at >= 0) lines.splice(at, 1); } else if (at >= 0) lines[at] = `${name}=${value}`; else lines.push(`${name}=${value}`);
  return lines.length ? `${lines.join('\n')}\n` : '';
}

/** One owner-only .env file: { file, read() → { vars, problem }, writeVar(name, value) }. */
function envFile(dir, { platform, label }) {
  const file = path.join(dir, '.env');
  const stat = (f) => { try { return fs.statSync(f); } catch { return null; } };
  function read() {
    const s = stat(file);
    if (!s) return { vars: {}, problem: '' };
    if (platform !== 'win32' && (s.mode & 0o077)) return { vars: {}, problem: `${label} is readable by other users — make it owner-only (chmod 600)` };
    try { return { vars: parseEnv(fs.readFileSync(file, 'utf8')), problem: '' }; } catch { return { vars: {}, problem: `${label} cannot be read` }; }
  }
  function writeVar(name, value) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    let text = '';
    try { text = fs.readFileSync(file, 'utf8'); } catch { /* new file */ }
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, setEnvLine(text, name, value), { mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, file);
  }
  return { file, read, writeVar };
}

/** The keys that live in the shared offload .env rather than GLASS_HOME/.env. */
const SHARED = new Set(['ops', 'offload']);

export function createKeyStore(home, { platform = process.platform, env = process.env } = {}) {
  const own = envFile(home, { platform, label: '.env' });
  const sharedDir = offloadHome(home, env);
  const sharedEnv = envFile(sharedDir, { platform, label: path.join(sharedDir, '.env') });
  const { file } = own;
  const readFile = own.read;
  const writeVar = own.writeVar;
  const stat = (f) => { try { return fs.statSync(f); } catch { return null; } };
  const openToOthers = (s) => platform !== 'win32' && Boolean(s.mode & 0o077);
  // The shared .env, as the proxy's offload-settings.mjs reads and writes it.
  const shared = {
    envFile: sharedEnv.file,
    readKey(name) {
      const { vars, problem } = sharedEnv.read();
      return { key: problem ? '' : String(vars[name] || '').trim(), problem };
    },
    writeKey: (name, value) => sharedEnv.writeVar(name, String(value || '').trim()),
  };

  /** Moves the earlier key file of `which` into .env; a problem when it holds another value. */
  function migrate(which) {
    const f = path.join(home, LEGACY[which]);
    const s = stat(f);
    if (!s) return '';
    const name = KEY_NAMES[which];
    if (openToOthers(s)) return `${LEGACY[which]} is readable by other users — make it owner-only (chmod 600), then glass moves it into .env as ${name}`;
    let legacy = '';
    try { legacy = fs.readFileSync(f, 'utf8').trim(); } catch { return `${LEGACY[which]} cannot be read`; }
    const { vars, problem } = readFile();
    if (problem) return '';
    // A shared key may have moved on to the shared .env already: compare with that.
    const current = vars[name] || (SHARED.has(which) ? shared.readKey(name).key : '');
    if (legacy && !current) writeVar(name, legacy);
    else if (legacy && current !== legacy) return `${LEGACY[which]} holds another key than ${name} in .env — remove the one that is wrong`;
    try { fs.rmSync(f); } catch { /* gone */ }
    return '';
  }

  /** A shared key still in GLASS_HOME/.env moves to the shared .env; a problem when both hold different keys. */
  function share(which) {
    const name = KEY_NAMES[which];
    const { vars, problem } = readFile();
    // An unreadable GLASS_HOME/.env may hold the key still: say so while there is none.
    if (problem) return shared.readKey(name).key ? '' : problem;
    const own = String(vars[name] || '').trim();
    if (!own) return '';
    const there = shared.readKey(name);
    if (there.problem) return '';
    if (!there.key) shared.writeKey(name, own);
    else if (there.key !== own) return `${name} in ${file} holds another key than ${shared.envFile} — remove the one that is wrong`;
    writeVar(name, '');
    return '';
  }

  /** { key, name, problem, file } for 'ops' | 'mon' | 'offload'; `file` is where it lives. */
  function read(which) {
    const name = KEY_NAMES[which];
    const leftover = migrate(which);
    if (SHARED.has(which)) {
      const moved = share(which);
      const k = shared.readKey(name);
      // Not moved (another key there): the one in GLASS_HOME/.env is not used.
      return { key: k.key, name, problem: k.problem || leftover || moved, file: shared.envFile };
    }
    const { vars, problem } = readFile();
    return { key: problem ? '' : String(vars[name] || '').trim(), name, problem: problem || leftover, file };
  }

  /** Sets (or with '' removes) `which` where it lives; true when one is set. */
  function write(which, key) {
    const k = String(key || '').trim();
    if (SHARED.has(which)) shared.writeKey(KEY_NAMES[which], k);
    else writeVar(KEY_NAMES[which], k);
    return Boolean(k);
  }

  return { read, write, file, sharedFile: shared.envFile };
}
