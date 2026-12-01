/**
 * The three daemon backends, asserted on every platform.
 *
 * `lib/features/daemons.mjs` speaks launchd, systemd --user and Task Scheduler.
 * Until this file existed, only the launchd path had ever run — the other two
 * were shipped-but-unverified, and a wrong flag or argument order in either
 * would have surfaced as "the toggle did nothing" on a machine none of us was
 * sitting at.
 *
 * These are CONTRACT tests: they drive the real code with a substituted
 * executor and assert the exact command lines and the parsing of real command
 * output. They run everywhere, so a Linux regression is caught on a Mac.
 *
 * The live round-trip against an actual service manager is
 * scripts/test-daemon-backend.mjs, run by the daemon-backends CI job on Linux
 * and Windows runners. Contract tests catch the wrong command; the live test
 * catches a command that is right on paper and rejected in practice.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { DAEMONS, platform, listRunning, start, stop, restart, restartHint, reconcile } from '../../lib/features/daemons.mjs';
import { SUPERVISOR_CLI } from '../../lib/platform/supervisor.mjs';

/** An executor that records calls and replays canned output. */
function recorder(responses = {}) {
  const calls = [];
  const exec = async (cmd, args) => {
    calls.push([cmd, ...args]);
    const key = [cmd, ...args].join(' ');
    for (const [pattern, value] of Object.entries(responses)) {
      if (key.includes(pattern)) return { ok: true, stdout: value, stderr: '' };
    }
    return { ok: true, stdout: '', stderr: '' };
  };
  return { exec, calls, joined: () => calls.map((c) => c.join(' ')) };
}

/**
 * Pinned, not read from the host.
 *
 * This was `process.getuid ? process.getuid() : 0`, mirroring a bare
 * `process.getuid()` in the launchd backend. On windows-latest `process.getuid`
 * is undefined, so the test quietly fell back to 0 while the implementation
 * threw `TypeError: process.getuid is not a function` — the two launchd cases
 * were the only failures in that CI job, on every run of it.
 *
 * A literal removes the ambient dependency entirely: the backend now takes the
 * uid through `opts` like it already takes `platform` and `exec`, so this
 * asserts a command line that is identical on every runner. 501 is macOS's
 * first console user, so the string under test looks like the real thing.
 */
const UID = 501;

/**
 * Pinned for the same reason as UID: launchd and systemd paths are built from
 * the home directory, and reading the runner's would make the asserted command
 * line differ per host — which is what forced the launchd assertion below to be
 * a regex with `.*` where the plist path belongs. A fixed home lets it assert
 * the whole string instead, on every OS.
 */
const HOME = '/Users/contract-test';

describe('platform detection', () => {
  test('maps node platform names and accepts an override', () => {
    assert.equal(platform({ platform: 'darwin' }), 'macos');
    assert.equal(platform({ platform: 'linux' }), 'linux');
    assert.equal(platform({ platform: 'win32' }), 'windows');
    // The override also accepts our own vocabulary, so callers can pass either.
    assert.equal(platform({ platform: 'macos' }), 'macos');
    assert.equal(platform({ platform: 'windows' }), 'windows');
    assert.equal(platform({ platform: 'sunos' }), 'unsupported');
  });
});

describe('linux — systemd --user', () => {
  const opts = (r) => ({ platform: 'linux', exec: r.exec });

  test('listRunning asks for ACTIVE services in a parseable form', async () => {
    const r = recorder();
    await listRunning(opts(r));
    assert.deepEqual(r.calls[0], [
      'systemctl', '--user', 'list-units', '--type=service,timer',
      '--state=active', '--no-legend', '--plain',
    ]);
    // --no-legend --plain matter: without them systemctl emits a header, a
    // trailing summary and unicode bullets, and the first column stops being
    // the unit name.
  });

  test('listRunning parses real systemctl output, and ignores units that are not ours', async () => {
    const r = recorder({
      'list-units': [
        'obs-api.service                loaded active running Coding observations API',
        'lsl-lock-sweeper.service       loaded active running Coding LSL lock sweeper',
        'pipewire.service               loaded active running PipeWire Multimedia Service',
        'dbus.service                   loaded active running D-Bus User Message Bus',
      ].join('\n'),
    });
    const running = await listRunning(opts(r));
    assert.deepEqual([...running].sort(), ['lsl-lock-sweeper', 'obs-api']);
  });

  test('stop disables as well as stopping', async () => {
    // Stopping alone leaves the unit enabled, so it comes back at the next
    // login and a feature switched off today switches itself on tomorrow.
    const r = recorder();
    await stopForced('obs-api', opts(r));
    assert.deepEqual(r.joined(), [
      'systemctl --user stop obs-api.service',
      'systemctl --user disable obs-api.service',
    ]);
  });

  test('a missing unit file is skipped, and runs no commands', async () => {
    const r = recorder();
    const result = await stop('obs-api', { ...opts(r), exists: () => false });
    assert.equal(result.action, 'skipped');
    assert.deepEqual(r.joined(), [], 'nothing should be executed for a unit that is not there');
  });

  test('start enables before starting', async () => {
    const r = recorder();
    await startForced('obs-api', opts(r));
    assert.deepEqual(r.joined(), [
      'systemctl --user enable obs-api.service',
      'systemctl --user start obs-api.service',
    ]);
  });

  test('an interval job is driven through its timer, not its oneshot service', async () => {
    // Starting the service of a timer pair runs the job once and schedules
    // nothing; stopping it stops nothing. The timer is what is on or off.
    const r = recorder();
    const withTimer = { ...opts(r), exists: () => true };
    await start('lsl-lock-sweeper', withTimer);
    await stop('lsl-lock-sweeper', withTimer);
    assert.deepEqual(r.joined(), [
      'systemctl --user enable lsl-lock-sweeper.timer',
      'systemctl --user start lsl-lock-sweeper.timer',
      'systemctl --user stop lsl-lock-sweeper.timer',
      'systemctl --user disable lsl-lock-sweeper.timer',
    ]);
  });

  test('listRunning counts an active timer as its daemon running', async () => {
    // Between runs an interval job's service is inactive; only its timer is.
    const r = recorder({
      'list-units': [
        'lsl-lock-sweeper.timer         loaded active waiting coding: stale git-lock sweeper',
        'obs-api.service                loaded active running coding: observations API',
        'apt-daily.timer                loaded active waiting Daily apt download activities',
      ].join('\n'),
    });
    assert.deepEqual([...(await listRunning(opts(r)))].sort(), ['lsl-lock-sweeper', 'obs-api']);
  });

  test('restart is a try-restart: a stopped daemon stays stopped', async () => {
    const r = recorder();
    await restart('llm-cli-proxy', { ...opts(r), ...installed });
    assert.deepEqual(r.joined(), ['systemctl --user try-restart llm-cli-proxy.service']);
    assert.equal(restartHint('llm-cli-proxy', { platform: 'linux' }), 'systemctl --user restart llm-cli-proxy.service');
  });

  test('unit names carry the .service suffix but no com.coding prefix', async () => {
    // The prefix is launchd's; a systemd unit called com.coding.obs-api.service
    // would simply not exist.
    const r = recorder();
    await startForced('sub-agent-live-claude', opts(r));
    for (const call of r.joined()) {
      assert.match(call, /sub-agent-live-claude\.service$/);
      assert.doesNotMatch(call, /com\.coding/);
    }
  });
});

describe('linux — the coding supervisor (no systemd user manager)', () => {
  // Only the supervisor's unit exists: WSL without systemd, after install.sh.
  const supOnly = (r) => ({
    platform: 'linux', exec: r.exec, home: HOME,
    exists: (p) => p === `${HOME}/.coding/supervisor/units/obs-api.service`,
  });
  const cli = (...args) => [process.execPath, SUPERVISOR_CLI, ...args].join(' ');

  test('start, stop and restart go to the supervisor CLI, never to systemctl', async () => {
    const r = recorder();
    await start('obs-api', supOnly(r));
    await stop('obs-api', supOnly(r));
    await restart('obs-api', supOnly(r));
    assert.deepEqual(r.joined(), [cli('enable', 'obs-api'), cli('disable', 'obs-api'), cli('restart', 'obs-api')]);
    assert.equal(restartHint('obs-api', supOnly(r)), `node ${SUPERVISOR_CLI} restart obs-api`);
  });

  test('listRunning reads the supervisor status, minus disabled and failed daemons', async () => {
    const r = recorder({
      'status --json': JSON.stringify({
        running: true,
        state: { disabled: ['guard'], restart: {} },
        status: { daemons: {
          'obs-api': { state: 'running' }, 'lsl-lock-sweeper': { state: 'scheduled' },
          guard: { state: 'stopped' }, 'prompt-classifier': { state: 'failed' }, stranger: { state: 'running' },
        } },
      }),
    });
    const running = await listRunning(supOnly(r));
    assert.deepEqual([...running].sort(), ['lsl-lock-sweeper', 'obs-api']);
  });

  test('a dead supervisor counts nothing as running', async () => {
    const r = recorder({ 'status --json': JSON.stringify({ running: false, state: { disabled: [] }, status: { daemons: { 'obs-api': { state: 'running' } } } }) });
    assert.deepEqual([...(await listRunning(supOnly(r)))], []);
  });

  test('a systemd unit wins over a supervisor one, and a systemd-only machine never asks the supervisor', async () => {
    const r = recorder();
    await start('obs-api', { platform: 'linux', exec: r.exec, home: HOME, exists: () => true });
    await listRunning({ platform: 'linux', exec: r.exec, home: HOME, exists: (p) => p.includes('/.config/systemd/') });
    assert.ok(r.joined().every((c) => c.startsWith('systemctl ')), r.joined().join('\n'));
  });
});

describe('windows — Task Scheduler', () => {
  const opts = (r) => ({ platform: 'windows', exec: r.exec });

  test('isInstalled queries the task by its full path', async () => {
    const r = recorder();
    await import('../../lib/features/daemons.mjs').then((m) => m.isInstalled('obs-api', opts(r)));
    assert.deepEqual(r.calls[0], ['schtasks', '/Query', '/TN', '\\coding\\obs-api']);
  });

  test('listRunning treats a Disabled task as not running', async () => {
    const disabled = recorder({ '/Query': 'Status: Disabled\nTaskName: \\coding\\obs-api' });
    assert.equal((await listRunning(opts(disabled))).size, 0);

    const ready = recorder({ '/Query': 'Status: Ready\nTaskName: \\coding\\obs-api' });
    const running = await listRunning(opts(ready));
    assert.ok(running.size > 0, 'a Ready task must count as running');
  });

  // Windows has no unit FILE to stat, so its existence check shells out to
  // schtasks /Query — which is why every start/stop here opens with one.
  const afterProbe = (r) => {
    assert.deepEqual(r.joined()[0], 'schtasks /Query /TN \\coding\\obs-api',
      'the existence check must run before anything is changed');
    return r.joined().slice(1);
  };

  test('stop ends the task AND disables it', async () => {
    const r = recorder();
    await stopForced('obs-api', opts(r));
    assert.deepEqual(afterProbe(r), [
      'schtasks /End /TN \\coding\\obs-api',
      'schtasks /Change /TN \\coding\\obs-api /DISABLE',
    ]);
  });

  test('start enables the task then runs it', async () => {
    const r = recorder();
    await startForced('obs-api', opts(r));
    assert.deepEqual(afterProbe(r), [
      'schtasks /Change /TN \\coding\\obs-api /ENABLE',
      'schtasks /Run /TN \\coding\\obs-api',
    ]);
  });

  test('task paths use backslashes, which is not optional on schtasks', async () => {
    const r = recorder();
    await startForced('lsl-lock-sweeper', opts(r));
    for (const call of r.joined()) assert.match(call, /\\coding\\lsl-lock-sweeper/);
  });
});

describe('macos — launchd', () => {
  const opts = (r) => ({ platform: 'macos', exec: r.exec, uid: UID, home: HOME });

  test('listRunning parses the third column of launchctl list', async () => {
    const r = recorder({
      list: [
        'PID\tStatus\tLabel',
        '123\t0\tcom.coding.obs-api',
        '-\t0\tcom.coding.lsl-lock-sweeper',
        '456\t0\tcom.apple.something',
      ].join('\n'),
    });
    const running = await listRunning(opts(r));
    assert.deepEqual([...running].sort(), ['lsl-lock-sweeper', 'obs-api']);
  });

  test('stop boots out AND disables', async () => {
    // launchctl disable writes to the override database; without it a plist
    // with RunAtLoad returns at the next login.
    const r = recorder();
    await stopForced('obs-api', opts(r));
    assert.deepEqual(r.joined(), [
      `launchctl bootout gui/${UID}/com.coding.obs-api`,
      `launchctl disable gui/${UID}/com.coding.obs-api`,
    ]);
  });

  test('start enables then bootstraps the plist', async () => {
    const r = recorder();
    await startForced('obs-api', opts(r));
    // Whole strings, not a regex with `.*` where the path goes. That looseness
    // was covering for a plist path built with the HOST's separator, so on
    // Windows it happily matched a `C:\Users\...\...plist` argument — the one
    // place a wrong path could hide is the one place the assertion stopped
    // looking. With home and uid both pinned there is nothing host-dependent
    // left to tolerate.
    assert.deepEqual(r.joined(), [
      `launchctl enable gui/${UID}/com.coding.obs-api`,
      `launchctl bootstrap gui/${UID} ${HOME}/Library/LaunchAgents/com.coding.obs-api.plist`,
    ]);
  });

  test('a uid cannot be silently invented when the host has no getuid', async () => {
    // The old fallback returned 0 here, which is ROOT's launchd domain — a
    // different and privileged target, produced silently. Refusing is the only
    // honest answer; production never reaches it, because this branch runs only
    // when platform() is 'macos' and every Mac has process.getuid.
    const real = process.getuid;
    try {
      delete process.getuid;
      // Awaited, and the restore below therefore happens AFTER the call. Without
      // the await the finally put process.getuid back before stop() had even
      // reached guiUid, so the test asserted nothing and leaked a rejection.
      await assert.rejects(
        () => stop('obs-api', {
          platform: 'macos',
          exec: async () => ({ ok: true, stdout: '', stderr: '' }),
          exists: () => true,
        }),
        /cannot resolve a uid/,
      );
    } finally {
      if (real) process.getuid = real;
    }
  });
});

describe('reconcile', () => {
  test('starts what is missing and stops what should not run', async () => {
    const r = recorder({
      'list-units': 'obs-api.service loaded active running x\nmeasurement-reconciler.service loaded active running x',
    });
    const resolved = {
      features: Object.fromEntries(
        [...new Set(Object.values(DAEMONS))].map((f) => [f, { enabled: f === 'observations' }]),
      ),
    };
    const out = await reconcile(resolved, { platform: 'linux', exec: r.exec });

    // observations is on and obs-api is running -> unchanged.
    assert.ok(out.unchanged.includes('obs-api'));
    // performance is off and measurement-reconciler is running -> stop it.
    assert.ok(out.stopped.some((s) => s.name === 'measurement-reconciler'));
    // Nothing else was running, so nothing else needs stopping.
    for (const s of out.stopped) {
      assert.notEqual(s.name, 'obs-api');
    }
  });

  test('every daemon is considered exactly once', async () => {
    const r = recorder();
    const resolved = {
      features: Object.fromEntries([...new Set(Object.values(DAEMONS))].map((f) => [f, { enabled: true }])),
    };
    const out = await reconcile(resolved, { platform: 'linux', exec: r.exec });
    const seen = [...out.started.map((x) => x.name), ...out.stopped.map((x) => x.name), ...out.unchanged];
    assert.deepEqual(seen.sort(), Object.keys(DAEMONS).sort());
  });
});

// ── helpers ──────────────────────────────────────────────────────────────────
//
// start()/stop() short-circuit on "not installed", which is right in production
// and useless here: no runner has a com.coding.* unit file. `exists` is the
// seam that satisfies that check, so the assertions are about the BACKEND
// rather than about the guard.

// Every unit file exists EXCEPT a .timer, so these assert the plain-service path;
// the timer path has its own test, which says so explicitly.
const installed = { exists: (p) => !String(p).endsWith('.timer') };
const startForced = (name, opts) => start(name, { ...opts, ...installed });
const stopForced = (name, opts) => stop(name, { ...opts, ...installed });
