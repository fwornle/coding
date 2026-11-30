// lib/glass/ab-confine.mjs — `glass ab run --confine`: the agent sees its trial copy, not the machine.
//
// Removing an answer key from the trial's copy does nothing about the copies elsewhere
// on the disk: the questions file in ~/Downloads, the training data, last week's
// session logs, the experiment's own records. An agent with a shell or a file tool
// finds them. --confine runs the agent under the platform's file-system sandbox, with
// a view of the machine that holds only what an agent needs to run:
//
//   read      the system's own directories (/usr, /bin, /etc, /opt, /System, …)
//   read      the agent's installation (and node's, for an agent that is a node script)
//   read+write the trial's copy and a temp directory of its own (TMPDIR)
//   read+write the agent's own state (login, settings), with its session history
//             hidden: earlier sessions are a record of earlier answers
//   nothing   everything else: the home directory, other top-level directories
//             (/workspace, /app, /mnt, …), /tmp, mounted volumes
//
//   macOS  sandbox-exec, with a generated profile (deny by path, allow the view back)
//   Linux  bubblewrap (bwrap): tmpfs over what is hidden, the view bound back in;
//          needs user namespaces, which many containers do not allow — then --confine
//          refuses, it never runs a trial unconfined
//   other  refused: no file-system sandbox a command line can drive
//
// The network is not confined: the agent must reach the daemon and its model. What
// the confinement cannot see (a hook adding to the prompt, a URL fetched by a tool) the
// leak scan of every model call still does (ab-leak.mjs).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

/** Top-level directories a confined agent keeps (read-only on Linux, by path on macOS). */
const SYSTEM_TOP = {
  darwin: new Set(['Applications', 'Library', 'System', 'bin', 'sbin', 'usr', 'opt', 'private', 'dev', 'etc', 'var', 'cores', 'nix']),
  linux: new Set(['usr', 'bin', 'sbin', 'lib', 'lib32', 'lib64', 'libx32', 'etc', 'opt', 'nix', 'snap', 'dev', 'proc', 'sys', 'run', 'var', 'boot']),
};
/** Under the system directories, what is still personal or shared scratch: hidden. */
const HIDDEN_SYSTEM = { darwin: ['/private/tmp', '/private/var/root'], linux: ['/var/tmp'] };

/**
 * Where an agent keeps its state, and which parts of it are session history.
 * The state stays readable and writable (logins live there); the history is hidden.
 * `hide` is hidden on every platform; `hideEmpty` only where the sandbox can put an
 * empty directory in its place (Linux), because the agent writes its new session
 * there and reads it back: on macOS, denying the directory stops the agent, so it
 * stays readable and the leak scan is what watches it.
 */
export function agentState(agent, { home, env = {} }) {
  const xdg = (k, d) => env[k] || path.join(home, d);
  switch (agent) {
    case 'claude': {
      const dir = env.CLAUDE_CONFIG_DIR || path.join(home, '.claude');
      return {
        rw: [dir, path.join(home, '.claude.json'), path.join(home, '.claude.json.backup')],
        hide: ['projects', 'sessions', 'todos', 'shell-snapshots', 'file-history', 'paste-cache', 'session-env', 'debug', 'plans']
          .map((d) => path.join(dir, d)),
      };
    }
    case 'copilot': {
      const dir = path.join(env.XDG_CONFIG_HOME || home, '.copilot');
      return {
        // its packages unpack into the cache directory (macOS: ~/Library/Caches)
        rw: [dir, path.join(env.COPILOT_CACHE_HOME || path.join(home, 'Library', 'Caches'), 'copilot'), path.join(xdg('XDG_CACHE_HOME', '.cache'), 'copilot')],
        hide: ['history-session-state', 'logs'].map((d) => path.join(dir, d)),
        hideEmpty: [path.join(dir, 'session-state')],
      };
    }
    case 'opencode': {
      const data = path.join(xdg('XDG_DATA_HOME', '.local/share'), 'opencode');
      return {
        rw: [path.join(xdg('XDG_CONFIG_HOME', '.config'), 'opencode'), data,
          path.join(xdg('XDG_STATE_HOME', '.local/state'), 'opencode'), path.join(xdg('XDG_CACHE_HOME', '.cache'), 'opencode')],
        hide: ['storage', 'snapshot', 'log'].map((d) => path.join(data, d)),
      };
    }
    case 'pi': {
      const dir = env.PI_CODING_AGENT_DIR || path.join(home, '.pi', 'agent');
      return { rw: [dir, path.join(xdg('XDG_DATA_HOME', '.local/share'), 'pi-node')], hide: [path.join(dir, 'sessions')] };
    }
    default:
      throw new Error(`unknown agent ${agent}`);
  }
}

const real = (p) => { try { return fs.realpathSync.native(p); } catch { return null; } };

/**
 * What running `bin` needs to read: the directory its real file is in and the one
 * above it (a release directory with its libraries), the node_modules tree it sits
 * in, and — for a script — the interpreter its shebang names, found on PATH.
 * Never `/`, a top-level directory or the home directory (or above it): a launcher in
 * ~/bin, or one whose shebang is /bin/sh, would otherwise open the whole machine.
 */
export function runtimePaths(bin, env = process.env, home = env.HOME || os.homedir()) {
  const out = new Set();
  const tooWide = (p) => {
    const r = path.resolve(p);
    return r.split(path.sep).filter(Boolean).length < 2 || r === path.resolve(home) || path.resolve(home).startsWith(r + path.sep);
  };
  const add = (p) => { if (p && !tooWide(p)) out.add(p); };
  const r0 = real(bin);
  if (r0) {
    add(path.dirname(r0));
    add(path.dirname(path.dirname(r0)));
    const nm = r0.indexOf(`${path.sep}node_modules${path.sep}`);
    if (nm > 0) add(r0.slice(0, nm + '/node_modules'.length));
  }
  let head = '';
  try {
    const fd = fs.openSync(real(bin) || bin, 'r');
    const buf = Buffer.alloc(256);
    const n = fs.readSync(fd, buf, 0, 256, 0);
    fs.closeSync(fd);
    head = buf.subarray(0, n).toString('utf8');
  } catch { /* not readable: nothing to add */ }
  const shebang = /^#!\s*(\S+)(?:\s+(\S+))?/.exec(head);
  if (shebang) {
    const interp = path.basename(shebang[1]) === 'env' ? shebang[2] : shebang[1];
    const found = interp && (path.isAbsolute(interp) ? interp : whichOn(interp, env));
    const r = found && real(found);
    if (r) { add(path.dirname(r)); add(path.dirname(path.dirname(r))); }
  }
  return [...out];
}

function whichOn(name, env) {
  for (const dir of String(env.PATH || '').split(path.delimiter)) {
    const p = path.join(dir, name);
    try { if (fs.statSync(p).isFile()) return p; } catch { /* next */ }
  }
  return null;
}

/**
 * Whether --confine can run here, and with what.
 * @returns {{ ok: true, tool: string } | { ok: false, reason: string }}
 */
export function confineSupport({ platform = process.platform, env = process.env, run = spawnSync } = {}) {
  if (platform === 'darwin') {
    return fs.existsSync('/usr/bin/sandbox-exec') ? { ok: true, tool: '/usr/bin/sandbox-exec' } : { ok: false, reason: '/usr/bin/sandbox-exec is missing' };
  }
  if (platform === 'linux') {
    const bwrap = whichOn('bwrap', env);
    if (!bwrap) return { ok: false, reason: 'bubblewrap (bwrap) is not installed — apt install bubblewrap, dnf install bubblewrap, …' };
    const probe = run(bwrap, ['--dev-bind', '/', '/', '--', 'true'], { encoding: 'utf8', timeout: 15_000 });
    if (probe.status !== 0) {
      return { ok: false, reason: `bwrap cannot create a sandbox here (${(probe.stderr || probe.error?.message || `exit ${probe.status}`).trim().split('\n')[0]}) — user namespaces are off, as in many containers` };
    }
    return { ok: true, tool: bwrap };
  }
  return { ok: false, reason: `no file-system sandbox on ${platform}` };
}

/**
 * The top-level directories of `/` a confined agent does not see. Directories only:
 * a symlink points into a directory judged on its own, and a file (/.dockerenv) is
 * not where a repository or a copy of an answer key lives.
 */
function hiddenTops(platform, root = '/') {
  let entries = [];
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { /* none */ }
  const keep = SYSTEM_TOP[platform];
  return entries.filter((e) => e.isDirectory() && !keep.has(e.name)).map((e) => path.join(root, e.name));
}

const uniq = (xs) => [...new Set(xs.filter(Boolean))];
const sbString = (p) => `"${p.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

/**
 * The confined command for one trial.
 * @param {object} o
 * @param {string} o.agent, o.bin, o.work (the copy), o.tmp (its TMPDIR), o.home
 * @param {string[]} [o.read]  further paths to keep readable (the glass CA, the pi extension)
 * @param {string[]} [o.write] further paths to keep writable
 * @returns {{ bin: string, args: string[], env: object, profile?: string }}
 */
export function confinedCommand({ platform = process.platform, tool, agent, bin, args, env, work, tmp, home = os.homedir(), read = [], write = [] }) {
  const state = agentState(agent, { home, env });
  const rw = uniq([work, tmp, ...state.rw, ...write].map((p) => real(p) || p));
  // macOS logins (claude, copilot) are in the keychain, read through its files
  const keychains = platform === 'darwin' ? [path.join(home, 'Library', 'Keychains')] : [];
  const ro = uniq([...runtimePaths(bin, env, home), ...keychains, ...read].map((p) => real(p) || p));
  const hide = uniq([...state.hide, ...(platform === 'linux' ? state.hideEmpty || [] : [])].map((p) => real(p) || p));
  // claude keeps its scratch in /tmp/claude-<uid> unless told otherwise
  const runEnv = { ...env, TMPDIR: tmp, TMP: tmp, TEMP: tmp, CLAUDE_CODE_TMPDIR: tmp };
  if (platform === 'darwin') {
    const hidden = uniq([...hiddenTops('darwin'), ...HIDDEN_SYSTEM.darwin, '/Users', '/Volumes']);
    const sub = (ps) => ps.map((p) => `(subpath ${sbString(p)})`).join(' ');
    const profile = [
      '(version 1)',
      '(allow default)',
      `(deny file-read-data file-write* ${sub(hidden)})`,
      ro.length ? `(allow file-read-data ${sub(ro)})` : '',
      `(allow file-read-data file-write* ${sub(rw)})`,
      hide.length ? `(deny file-read-data ${sub(hide)})` : '',
      '',
    ].filter((l) => l !== '').join('\n');
    return { bin: tool, args: ['-p', profile, bin, ...args], env: runEnv, profile };
  }
  if (platform === 'linux') {
    const hidden = uniq([...hiddenTops('linux'), ...HIDDEN_SYSTEM.linux]);
    const b = ['--dev-bind', '/', '/'];
    for (const h of hidden) if (fs.existsSync(h)) b.push('--tmpfs', h);
    for (const p of ro) if (fs.existsSync(p)) b.push('--ro-bind', p, p);
    for (const p of rw) if (fs.existsSync(p)) b.push('--bind', p, p);
    for (const p of hide) if (fs.existsSync(p)) b.push('--tmpfs', p);
    b.push('--die-with-parent', '--chdir', work, '--');
    return { bin: tool, args: [...b, bin, ...args], env: runEnv };
  }
  throw new Error(`--confine: no file-system sandbox on ${platform}`);
}
