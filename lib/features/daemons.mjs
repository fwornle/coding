/**
 * Platform-abstracted control of the background daemons `coding` installs.
 *
 * Three service managers, one vocabulary:
 *
 *   macOS    launchd            ~/Library/LaunchAgents/<label>.plist
 *   Linux    systemd --user     ~/.config/systemd/user/<name>.service
 *                               (+ <name>.timer for an interval job)
 *            coding supervisor  ~/.coding/supervisor/units/<name>.service
 *                               — the same units, where no systemd user
 *                               manager runs (WSL without systemd); see
 *                               lib/platform/supervisor.mjs
 *   Windows  Task Scheduler     \coding\<name>
 *
 * This module only STARTS and STOPS units that already exist. Installing them
 * is install.sh's job, and deliberately stays there: creating a unit is a change
 * to the user's machine that belongs in the mutation manifest they consented to,
 * not in a config-apply step.
 *
 * Every operation is idempotent and reports what it actually did, because
 * "stopped" and "was not installed in the first place" lead to very different
 * next steps for whoever is reading the output.
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync } from 'node:fs';
import { homedir, platform as osPlatform } from 'node:os';
import { posix as posixPath } from 'node:path';

import { FEATURE_IDS } from './index.mjs';
import { SUPERVISOR_CLI } from '../platform/supervisor.mjs';

const exec = promisify(execFile);

/**
 * The host daemons, and which feature owns each.
 *
 * The container-side half of this table lives in docker/entrypoint.sh; both are
 * cross-checked against docs/architecture/features.md by
 * tests/features/daemon-gating.test.mjs.
 *
 * Names are given without the `com.coding.` prefix (macOS) / `.service` suffix
 * (Linux), which each backend adds.
 */
export const DAEMONS = {
  'lsl-lock-sweeper': 'lsl',
  'sub-agent-live-claude': 'lsl',
  'sub-agent-live-copilot': 'lsl',
  'sub-agent-live-opencode': 'lsl',
  'sub-agent-sweep': 'lsl',
  'obs-api': 'observations',
  'llm-cli-proxy': 'llm-proxy',
  'prompt-classifier': 'llm-proxy',
  'measurement-reconciler': 'performance',
  'context-turns-sweeper': 'performance',
  'health-coordinator': 'health',
  guard: 'constraints',
};

/** Daemons that no longer exist. The installers remove an installed copy. */
export const RETIRED_DAEMONS = ['digest-refs-sweeper'];

/**
 * @param {{platform?: string}} [opts] force a platform; used by the contract
 *   tests, which have to assert the systemd and schtasks command lines on a
 *   machine that runs neither. Without this seam those two backends could only
 *   ever be exercised on their own OS, which is exactly the gap that left them
 *   shipped-but-unverified.
 * @returns {'macos'|'linux'|'windows'|'unsupported'}
 */
export function platform(opts = {}) {
  switch (opts.platform || osPlatform()) {
    case 'macos': case 'darwin': return 'macos';
    case 'linux': return 'linux';
    case 'windows': case 'win32': return 'windows';
    default: return 'unsupported';
  }
}

/**
 * The uid launchd's GUI domain is keyed on — `gui/<uid>`.
 *
 * WHY THIS IS A FUNCTION AND NOT `process.getuid()` AT THE CALL SITE.
 * `process.getuid` DOES NOT EXIST ON WINDOWS. Reading it bare threw
 * `TypeError: process.getuid is not a function` and took out both launchd
 * contract tests on the windows-latest runner — the only two failures in that
 * job, red on every run of it in this repo's history.
 *
 * That is not a Windows bug in a macOS code path. It is a hole in the premise
 * this whole file is built on, stated in its own test header: every backend is
 * asserted on every platform, so a Linux regression is caught on a Mac. Building
 * a launchd command line must therefore not require the host to BE a Mac — the
 * `platform` seam above exists for exactly this reason, and the uid was the one
 * piece of ambient host state that had no such seam.
 *
 * `opts.uid` is that seam. The tests pin a literal through it, so the assertion
 * no longer depends on whatever uid the runner happens to have — which is also
 * what the test's own `process.getuid ? process.getuid() : 0` was papering
 * over: two sides independently guessing the same fallback is an agreement that
 * holds only until one of them changes.
 */
function guiUid(opts = {}) {
  if (Number.isInteger(opts.uid)) return opts.uid;
  if (typeof process.getuid !== 'function') {
    // Deliberately NOT `?? 0`, which is what this used to do. `gui/0` is ROOT's
    // launchd domain — booting a per-user LaunchAgent into it is not a benign
    // default, it is a different and privileged target. A fallback that exists
    // only so a test stops throwing, and that lies about where the command
    // lands, is worse than the throw it replaced. Unreachable in production:
    // this branch is only entered when platform() === 'macos', and every macOS
    // host has process.getuid.
    throw new Error(
      'launchd: cannot resolve a uid — process.getuid() does not exist on this '
      + 'platform. Pass opts.uid to build a launchd command line off a non-POSIX host.'
    );
  }
  return process.getuid();
}

/**
 * Home directory, with the same seam as `platform`, `exec`, `exists` and `uid`.
 *
 * The last piece of ambient host state these path builders read. Without it a
 * contract test cannot assert a whole command line — only a regex with a `.*`
 * where the path should be, which is exactly what the launchd assertion had to
 * settle for, and exactly where a wrong path would hide.
 */
function homeDir(opts = {}) {
  return opts.home || homedir();
}

const label = (name) => `com.coding.${name}`;
/**
 * launchd and systemd paths are POSIX paths. ALWAYS — including when this code
 * is running on Windows.
 *
 * These used to be built with `join` from 'node:path', which on Windows IS
 * `path.win32.join`. So on the windows-latest runner the launchd bootstrap
 * argument came out as
 *
 *   C:\Users\runneradmin\Library\LaunchAgents\com.coding.obs-api.plist
 *
 * — backslashes, and a drive letter, in a launchctl command line. Neither
 * service manager can exist on a host where that is the right separator:
 * launchd is macOS-only and systemd --user is Linux-only, so the host's
 * separator is never the correct one to use here. `posix.join` is not a
 * portability concession, it is the accurate joiner for both targets.
 *
 * On macOS and Linux this changes nothing at all — homedir() is already a POSIX
 * path there and posix.join and win32.join agree on it. What it changes is that
 * the command line is now identical on every host, which is the property the
 * contract tests are for.
 */
const plistPath = (name, opts) =>
  posixPath.join(homeDir(opts), 'Library', 'LaunchAgents', `${label(name)}.plist`);
const unitPath = (name, opts, kind = 'service') =>
  posixPath.join(homeDir(opts), '.config', 'systemd', 'user', `${name}.${kind}`);

/**
 * The systemd unit to drive for a daemon: its .timer when it has one, else its
 * .service.
 *
 * An interval job (the sweepers — launchd's StartInterval) is a oneshot service
 * plus a timer. Enabling or starting the SERVICE of such a pair runs the job
 * once and leaves nothing scheduled; stopping it stops nothing, because between
 * runs it is not running. The timer is the thing that is on or off.
 */
/**
 * Where a unit lives when the coding supervisor runs it. CODING_HOME is the same
 * seam lib/platform/supervisor.mjs uses; opts.home wins for the contract tests.
 */
const supervisorUnitPath = (name, opts = {}) =>
  posixPath.join(opts.home || process.env.CODING_HOME || homedir(), '.coding', 'supervisor', 'units', `${name}.service`);

/**
 * Which Linux backend owns a daemon: systemd when its unit is installed there,
 * else the supervisor when installed there, else none. A machine moves from the
 * supervisor to systemd by re-running install.sh, which removes the supervisor's
 * copy, so at most one of the two is ever installed.
 */
const linuxBackend = (name, opts = {}) => {
  const exists = opts.exists || existsSync;
  if (exists(unitPath(name, opts))) return 'systemd';
  if (exists(supervisorUnitPath(name, opts))) return 'supervisor';
  return null;
};

/** One supervisor CLI call, through the same executor seam as everything else. */
const supervisor = (args, opts) => run(process.execPath, [SUPERVISOR_CLI, ...args], opts);

const systemdUnit = (name, opts = {}) =>
  ((opts.exists || existsSync)(unitPath(name, opts, 'timer')) ? `${name}.timer` : `${name}.service`);

/**
 * Run a command, never throwing. Callers decide what a non-zero status means.
 *
 * @param {{exec?: (cmd: string, args: string[]) => Promise<{ok, stdout, stderr}>}} [opts]
 *   substitute the executor. Same reason as `platform` above: it is the only
 *   way to assert that the Linux and Windows backends build the right command
 *   lines without being on Linux or Windows.
 */
async function run(cmd, args, opts = {}) {
  if (opts.exec) return opts.exec(cmd, args);
  try {
    const { stdout, stderr } = await exec(cmd, args, { timeout: 20000 });
    return { ok: true, stdout: stdout || '', stderr: stderr || '' };
  } catch (err) {
    return { ok: false, stdout: err.stdout || '', stderr: err.stderr || err.message, code: err.code };
  }
}

/**
 * Is a unit installed on this machine? A daemon that was never installed is not
 * an error — a wrapper-scoped install has none of them — so callers must be able
 * to tell "not installed" from "failed to stop".
 */
export async function isInstalled(name, opts = {}) {
  // The third seam, with `platform` and `exec`: those three are everything that
  // differs between "this machine" and the machine a contract test is asserting
  // about. No runner has a com.coding.* unit file, so without this the Linux
  // and macOS backends could only ever be reached through the not-installed
  // early return.
  const exists = opts.exists || existsSync;
  switch (platform(opts)) {
    case 'macos':
      return exists(plistPath(name, opts));
    case 'linux':
      return linuxBackend(name, { ...opts, exists }) !== null;
    case 'windows': {
      const r = await run('schtasks', ['/Query', '/TN', `\\coding\\${name}`], opts);
      return r.ok;
    }
    default:
      return false;
  }
}

/** Which of our daemons are currently loaded/active. */
export async function listRunning(opts = {}) {
  const out = new Set();
  switch (platform(opts)) {
    case 'macos': {
      const r = await run('launchctl', ['list'], opts);
      if (!r.ok) return out;
      for (const line of r.stdout.split('\n')) {
        const name = line.trim().split(/\s+/)[2];
        if (name?.startsWith('com.coding.')) out.add(name.slice('com.coding.'.length));
      }
      return out;
    }
    case 'linux': {
      // Timers too: an interval job's service is inactive between runs, and its
      // timer being active is what "running" means for it.
      const r = await run('systemctl', ['--user', 'list-units', '--type=service,timer', '--state=active', '--no-legend', '--plain'], opts);
      if (r.ok) {
        for (const line of r.stdout.split('\n')) {
          const unit = line.trim().split(/\s+/)[0];
          const m = /^(.+)\.(service|timer)$/.exec(unit || '');
          if (m && DAEMONS[m[1]]) out.add(m[1]);
        }
      }
      // Daemons under the coding supervisor. Asked only when one is installed
      // there, so a systemd machine never pays for the extra node start.
      if (Object.keys(DAEMONS).some((name) => linuxBackend(name, opts) === 'supervisor')) {
        const s = await supervisor(['status', '--json'], opts);
        try {
          const { running, state, status } = JSON.parse(s.stdout);
          const disabled = new Set(state?.disabled ?? []);
          for (const [name, d] of Object.entries((running && status?.daemons) || {})) {
            if (DAEMONS[name] && !disabled.has(name) && ['running', 'restarting', 'scheduled', 'starting'].includes(d.state)) out.add(name);
          }
        } catch { /* supervisor not answering: nothing of its counts as running */ }
      }
      return out;
    }
    case 'windows': {
      for (const name of Object.keys(DAEMONS)) {
        const r = await run('schtasks', ['/Query', '/TN', `\\coding\\${name}`, '/FO', 'LIST'], opts);
        if (r.ok && !/Disabled/i.test(r.stdout)) out.add(name);
      }
      return out;
    }
    default:
      return out;
  }
}

/**
 * Stop a daemon and keep it stopped.
 *
 * On macOS `bootout` alone is not enough: a plist in ~/Library/LaunchAgents with
 * RunAtLoad comes back at the next login, so a feature switched off today would
 * quietly switch itself on tomorrow. `launchctl disable` records the decision in
 * launchd's override database, which is what makes it stick.
 */
export async function stop(name, opts = {}) {
  const { dryRun = false } = opts;
  if (!(await isInstalled(name, opts))) return { name, action: 'skipped', reason: 'not installed' };
  if (dryRun) return { name, action: 'would-stop' };

  switch (platform(opts)) {
    case 'macos': {
      const target = `gui/${guiUid(opts)}/${label(name)}`;
      await run('launchctl', ['bootout', target], opts);
      const dis = await run('launchctl', ['disable', target], opts);
      // bootout returns non-zero when the job was already unloaded, which is a
      // success for our purposes; `disable` is the operation that must land.
      return { name, action: 'stopped', ok: dis.ok, detail: dis.ok ? '' : dis.stderr.trim() };
    }
    case 'linux': {
      if (linuxBackend(name, opts) === 'supervisor') {
        const r = await supervisor(['disable', name], opts);
        return { name, action: 'stopped', ok: r.ok, detail: r.ok ? '' : r.stderr.trim() };
      }
      const unit = systemdUnit(name, opts);
      await run('systemctl', ['--user', 'stop', unit], opts);
      const dis = await run('systemctl', ['--user', 'disable', unit], opts);
      return { name, action: 'stopped', ok: dis.ok, detail: dis.ok ? '' : dis.stderr.trim() };
    }
    case 'windows': {
      await run('schtasks', ['/End', '/TN', `\\coding\\${name}`], opts);
      const dis = await run('schtasks', ['/Change', '/TN', `\\coding\\${name}`, '/DISABLE'], opts);
      return { name, action: 'stopped', ok: dis.ok, detail: dis.ok ? '' : dis.stderr.trim() };
    }
    default:
      return { name, action: 'skipped', reason: `unsupported platform ${osPlatform()}` };
  }
}

/** Start a daemon, undoing a previous stop. */
export async function start(name, opts = {}) {
  const { dryRun = false } = opts;
  if (!(await isInstalled(name, opts))) {
    // Enabling a feature whose daemon was never installed is the case
    // `coding-features repair` exists for; say so rather than reporting success.
    return { name, action: 'skipped', reason: 'not installed — run: coding-features repair' };
  }
  if (dryRun) return { name, action: 'would-start' };

  switch (platform(opts)) {
    case 'macos': {
      const domain = `gui/${guiUid(opts)}`;
      await run('launchctl', ['enable', `${domain}/${label(name)}`], opts);
      const boot = await run('launchctl', ['bootstrap', domain, plistPath(name, opts)], opts);
      // "service already bootstrapped" is success, not failure.
      const already = /already (bootstrapped|loaded)/i.test(boot.stderr);
      return { name, action: 'started', ok: boot.ok || already, detail: boot.ok || already ? '' : boot.stderr.trim() };
    }
    case 'linux': {
      if (linuxBackend(name, opts) === 'supervisor') {
        const r = await supervisor(['enable', name], opts);
        return { name, action: 'started', ok: r.ok, detail: r.ok ? '' : r.stderr.trim() };
      }
      const unit = systemdUnit(name, opts);
      await run('systemctl', ['--user', 'enable', unit], opts);
      const st = await run('systemctl', ['--user', 'start', unit], opts);
      return { name, action: 'started', ok: st.ok, detail: st.ok ? '' : st.stderr.trim() };
    }
    case 'windows': {
      await run('schtasks', ['/Change', '/TN', `\\coding\\${name}`, '/ENABLE'], opts);
      const st = await run('schtasks', ['/Run', '/TN', `\\coding\\${name}`], opts);
      return { name, action: 'started', ok: st.ok, detail: st.ok ? '' : st.stderr.trim() };
    }
    default:
      return { name, action: 'skipped', reason: `unsupported platform ${osPlatform()}` };
  }
}

/**
 * Restart a running daemon in place — launchd's `kickstart -k`.
 *
 * For a caller that knows the daemon is wedged rather than switched off (the
 * health coordinator after a network change). Unlike start(), it does not
 * enable anything: a daemon the user stopped stays stopped.
 */
export async function restart(name, opts = {}) {
  const { dryRun = false } = opts;
  if (!(await isInstalled(name, opts))) return { name, action: 'skipped', reason: 'not installed' };
  if (dryRun) return { name, action: 'would-restart' };

  switch (platform(opts)) {
    case 'macos': {
      const r = await run('launchctl', ['kickstart', '-k', `gui/${guiUid(opts)}/${label(name)}`], opts);
      return { name, action: 'restarted', ok: r.ok, detail: r.ok ? '' : r.stderr.trim() };
    }
    case 'linux': {
      if (linuxBackend(name, opts) === 'supervisor') {
        // The supervisor restarts only a daemon it runs; a disabled one stays off.
        const r = await supervisor(['restart', name], opts);
        return { name, action: 'restarted', ok: r.ok, detail: r.ok ? '' : r.stderr.trim() };
      }
      // try-restart: restarts it if it is running, and leaves a stopped one alone.
      const r = await run('systemctl', ['--user', 'try-restart', `${name}.service`], opts);
      return { name, action: 'restarted', ok: r.ok, detail: r.ok ? '' : r.stderr.trim() };
    }
    case 'windows': {
      await run('schtasks', ['/End', '/TN', `\\coding\\${name}`], opts);
      const r = await run('schtasks', ['/Run', '/TN', `\\coding\\${name}`], opts);
      return { name, action: 'restarted', ok: r.ok, detail: r.ok ? '' : r.stderr.trim() };
    }
    default:
      return { name, action: 'skipped', reason: `unsupported platform ${osPlatform()}` };
  }
}

/** The command a person runs to restart a daemon on this platform, for hints. */
export function restartHint(name, opts = {}) {
  switch (platform(opts)) {
    case 'macos': return `launchctl kickstart -k gui/$(id -u)/${label(name)}`;
    case 'linux':
      return linuxBackend(name, opts) === 'supervisor'
        ? `node ${SUPERVISOR_CLI} restart ${name}`
        : `systemctl --user restart ${name}.service`;
    case 'windows': return `schtasks /Run /TN \\coding\\${name}`;
    default: return `coding-features repair`;
  }
}

/**
 * Bring the daemons in line with a resolved feature set.
 *
 * @param {ReturnType<import('./index.mjs').loadFeatures>} resolved
 * @param {{dryRun?: boolean}} [opts]
 * @returns {Promise<{started: object[], stopped: object[], unchanged: string[]}>}
 */
export async function reconcile(resolved, opts = {}) {
  const running = await listRunning(opts);
  const out = { started: [], stopped: [], unchanged: [] };

  for (const [name, feature] of Object.entries(DAEMONS)) {
    const want = resolved.features[feature]?.enabled === true;
    const is = running.has(name);
    if (want === is) { out.unchanged.push(name); continue; }
    const result = want ? await start(name, opts) : await stop(name, opts);
    (want ? out.started : out.stopped).push(result);
  }
  return out;
}

/** Every feature named by a daemon, for the drift test. */
export function daemonFeatures() {
  return [...new Set(Object.values(DAEMONS))].filter((f) => FEATURE_IDS.includes(f));
}
