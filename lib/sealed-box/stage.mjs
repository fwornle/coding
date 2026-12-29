// lib/sealed-box/stage.mjs — runs INSIDE the box (box.mjs), as your user, before the agent.
//
//   node stage.mjs --agent <name> --login <box home volume dir|''> --host <staged host config> -- <agent> <args…>
//
// The home is an empty tmpfs. Into it goes the agent's login and nothing else of the
// box home volume — an allow-list, because what the volume also holds (session stores,
// prompt history, file history) is earlier trials' answers. Then the agent runs; when it
// exits, a login file it changed (a refreshed OAuth token) is written back to the volume,
// so the next box still has a working login. Node builtins only: this file is mounted
// into the box on its own.
//
// The login directory the agent's box sees holds only that agent's files. The volume itself
// (every agent's login, old session stores) is only ever mounted in a helper container that
// runs no agent (box.mjs takeLogin / returnLogin):
//
//   node stage.mjs --export <agent> --login <volume>   the agent's login files, as JSON on stdout
//   node stage.mjs --import <agent> --login <volume>   the refreshed ones, as JSON on stdin

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Per agent: files copied from the volume (relative to the home), and those written back when changed. */
export const LOGIN = {
  claude: { copy: ['.claude/.credentials.json', '.claude.json'], writeBack: ['.claude/.credentials.json'] },
  copilot: { copy: ['.copilot/config.json'], writeBack: ['.copilot/config.json'] },
  opencode: { copy: ['.local/share/opencode/auth.json'], writeBack: ['.local/share/opencode/auth.json'] },
  pi: { copy: [], writeBack: [] },
};

/** `.claude.json` keeps per-project state (and in older versions prompt history): the account only. */
export function claudeAccount(text) {
  const j = JSON.parse(text);
  delete j.projects;
  delete j.history;
  return `${JSON.stringify(j, null, 2)}\n`;
}

export function stage({ agent, login, host, home }) {
  const spec = LOGIN[agent];
  if (!spec) throw new Error(`unknown agent ${agent}`);
  const copied = new Map();
  if (login) {
    for (const rel of spec.copy) {
      const src = path.join(login, rel);
      if (!fs.existsSync(src)) continue;
      const dest = path.join(home, rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
      let text = fs.readFileSync(src, 'utf8');
      if (rel === '.claude.json') text = claudeAccount(text);
      fs.writeFileSync(dest, text, { mode: 0o600 });
      copied.set(rel, text);
    }
  }
  // the host's provider config and login for opencode (pi's agent dir is mounted on its own)
  const hostAuth = path.join(host, 'opencode', 'auth.json');
  if (agent === 'opencode' && fs.existsSync(hostAuth)) {
    const dest = path.join(home, '.local', 'share', 'opencode', 'auth.json');
    fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
    fs.copyFileSync(hostAuth, dest);
    fs.chmodSync(dest, 0o600);
    copied.delete('.local/share/opencode/auth.json'); // the host's: not written back to the volume
  }
  for (const name of ['opencode.json', 'opencode.jsonc']) {
    const src = path.join(host, 'opencode', name);
    if (!fs.existsSync(src)) continue;
    const dest = path.join(home, '.config', 'opencode', name);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
  }
  return copied;
}

export function writeBack({ agent, login, home, copied }) {
  if (!login) return [];
  const back = [];
  for (const rel of LOGIN[agent].writeBack) {
    const f = path.join(home, rel);
    if (!fs.existsSync(f)) continue;
    const text = fs.readFileSync(f, 'utf8');
    if (!copied.has(rel) || copied.get(rel) === text) continue; // only what came from the volume goes back
    try { JSON.parse(text); } catch { continue; } // never write back a half-written file
    fs.writeFileSync(path.join(login, rel), text, { mode: 0o600 });
    back.push(rel);
  }
  return back;
}

/** The login files of `agent` in the volume: { "<path in the home>": "<text>" }. */
export function exportLogin({ agent, login }) {
  const files = {};
  for (const rel of LOGIN[agent]?.copy ?? []) {
    const f = path.join(login, rel);
    if (!fs.existsSync(f)) continue;
    const text = fs.readFileSync(f, 'utf8');
    files[rel] = rel === '.claude.json' ? claudeAccount(text) : text;
  }
  return files;
}

/** Write refreshed login files into the volume: only those `agent` may write back, only JSON. */
export function importLogin({ agent, login, files }) {
  const back = [];
  for (const rel of LOGIN[agent]?.writeBack ?? []) {
    if (typeof files?.[rel] !== 'string') continue;
    try { JSON.parse(files[rel]); } catch { continue; }
    fs.mkdirSync(path.dirname(path.join(login, rel)), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(login, rel), files[rel], { mode: 0o600 });
    back.push(rel);
  }
  return back;
}

function parse(argv) {
  const o = { agent: null, login: '', host: '' };
  const i = argv.indexOf('--');
  const own = i < 0 ? argv : argv.slice(0, i);
  for (let k = 0; k < own.length; k += 2) o[own[k].replace(/^--/, '')] = own[k + 1] ?? '';
  return { ...o, command: i < 0 ? [] : argv.slice(i + 1) };
}

// Run as its own main (mounted into the box alone, so no isMainModule import): both sides by
// their real path, so a symlinked release dir or /var → /private/var still matches.
const isMain = () => {
  try { return Boolean(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url)); } catch { return false; }
};
if (isMain()) {
  const o = parse(process.argv.slice(2));
  if (o.export) {
    process.stdout.write(JSON.stringify(exportLogin({ agent: o.export, login: o.login })));
    process.exit(0);
  }
  if (o.import) {
    importLogin({ agent: o.import, login: o.login, files: JSON.parse(fs.readFileSync(0, 'utf8')) });
    process.exit(0);
  }
  const home = os.homedir();
  const copied = stage({ agent: o.agent, login: o.login, host: o.host, home });
  const child = spawn(o.command[0], o.command.slice(1), { stdio: 'inherit' });
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => child.kill(sig));
  child.on('error', (err) => { process.stderr.write(`glass ab box: ${err.message}\n`); process.exit(127); });
  child.on('exit', (code, signal) => {
    try { writeBack({ agent: o.agent, login: o.login, home, copied }); } catch (err) { process.stderr.write(`glass ab box: login write-back failed: ${err.message}\n`); }
    process.exit(code ?? (signal ? 128 : 1));
  });
}
