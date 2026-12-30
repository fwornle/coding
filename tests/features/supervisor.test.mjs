/**
 * The coding supervisor (lib/platform/supervisor.mjs, scripts/coding-supervisor.mjs):
 * coding's host daemons on Linux/WSL without a systemd user manager, run from
 * the SAME unit files systemd would run.
 *
 * Two halves: every shipped unit must parse into the argv systemd would build
 * (a quoting slip there is a daemon that never starts, silently), and a live
 * round trip through the real CLI — start, crash and respawn, timer runs,
 * disable, restart, shutdown — in a throwaway CODING_HOME.
 */

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { splitExec, parseSpan, daemonSpec, loadSpecs, unitEnv } from '../../lib/platform/supervisor.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const render = (text) => text.replaceAll('__CODING_REPO__', '/opt/coding').replaceAll('__CODING_VAR__', '/opt/runtime').replaceAll('__NODE_DIR__', '/opt/node/bin');

describe('unit parsing', () => {
  test('ExecStart splits the way systemd does: quotes, and $$ for a literal $', () => {
    assert.deepEqual(
      splitExec(`/bin/sh -c 'exec node "$$@"' node "/opt/coding/scripts/x.mjs" --state-file "/a b/s.json"`),
      ['/bin/sh', '-c', 'exec node "$@"', 'node', '/opt/coding/scripts/x.mjs', '--state-file', '/a b/s.json']);
    assert.deepEqual(splitExec('/bin/bash "/opt/coding/scripts/job.sh"'), ['/bin/bash', '/opt/coding/scripts/job.sh']);
    assert.deepEqual(splitExec('a "x\\"y" z'), ['a', 'x"y', 'z']);
    assert.throws(() => splitExec('a "open'), /unterminated/);
    assert.throws(() => splitExec('-/bin/true'), /prefix not supported/);
  });

  test('time spans', () => {
    assert.equal(parseSpan('30'), 30_000);
    assert.equal(parseSpan('3600s'), 3_600_000);
    assert.equal(parseSpan('5min'), 300_000);
    assert.equal(parseSpan('1h 30min'), 5_400_000);
    assert.equal(parseSpan(undefined, 100), 100);
    assert.throws(() => parseSpan('3 weeks'), /not supported/);
  });

  test('every shipped unit parses, and its program is an absolute path', () => {
    const dir = path.join(REPO, 'systemd');
    for (const f of fs.readdirSync(dir).filter((n) => n.endsWith('.service'))) {
      const id = f.slice(0, -'.service'.length);
      const timer = path.join(dir, `${id}.timer`);
      const spec = daemonSpec(id, render(fs.readFileSync(path.join(dir, f), 'utf8')),
        fs.existsSync(timer) ? render(fs.readFileSync(timer, 'utf8')) : undefined);
      assert.match(spec.argv[0], /^\//, `${id}: ${spec.argv[0]}`);
      assert.equal(spec.cwd, '/opt/coding', id);
      assert.match(spec.env.PATH, /^\/opt\/node\/bin:/, `${id}: the unit's PATH puts the installer's node first`);
      assert.match(spec.stdout ?? '', /^append:\/opt\/(coding|runtime)\//, `${id}: logs where systemd would`);
      if (spec.timer) {
        assert.equal(spec.type, 'oneshot', `${id}: a timer drives a oneshot`);
        assert.ok(spec.timer.everyMs >= 60_000, id);
      } else {
        assert.equal(spec.restart, 'always', `${id}: a long-running daemon restarts`);
      }
    }
  });

  test('the sh -c wrapper hands the script to node as $1, not as part of the -c text', () => {
    const spec = daemonSpec('guard', render(fs.readFileSync(path.join(REPO, 'systemd', 'guard.service'), 'utf8')));
    assert.deepEqual(spec.argv, ['/bin/sh', '-c', 'exec node "$@"', 'node', '/opt/coding/scripts/coding-guard-daemon.mjs']);
    assert.equal(spec.env.CODING_GUARD_PORT, '3035');
  });

  test('a daemon gets a user-manager environment, not the launching shell', () => {
    const env = unitEnv({ env: { PATH: '/n/bin:/usr/bin', X: '1' } }, { HOME: '/h', SECRET_TOKEN: 's', WSL_INTEROP: '/run/x' });
    assert.deepEqual(env, { HOME: '/h', WSL_INTEROP: '/run/x', PATH: '/n/bin:/usr/bin', X: '1' });
  });
});

describe('a live supervisor in a throwaway CODING_HOME', { skip: process.platform === 'win32' }, () => {
  let HOME;
  let UNITS;
  let WORK;
  const cli = (...args) => spawnSync(process.execPath, [path.join(REPO, 'scripts', 'coding-supervisor.mjs'), ...args],
    { encoding: 'utf8', timeout: 20_000, env: { ...process.env, CODING_HOME: HOME } });
  const status = () => JSON.parse(cli('status', '--json').stdout);
  const waitFor = async (what, fn, ms = 10_000) => {
    const end = Date.now() + ms;
    for (;;) {
      const v = fn();
      if (v) return v;
      if (Date.now() > end) assert.fail(`timed out waiting for ${what}: ${JSON.stringify(status())}`);
      await new Promise((r) => setTimeout(r, 100));
    }
  };
  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

  before(() => {
    HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'coding-supervisor-'));
    UNITS = path.join(HOME, '.coding', 'supervisor', 'units');
    WORK = path.join(HOME, 'work');
    fs.mkdirSync(UNITS, { recursive: true });
    fs.mkdirSync(WORK);
    // A long-running daemon that records its pid, and a job that counts its runs.
    fs.writeFileSync(path.join(WORK, 'svc.mjs'),
      "import fs from 'node:fs';\nfs.writeFileSync('svc.pid', String(process.pid));\nsetInterval(() => {}, 1000);\n");
    fs.writeFileSync(path.join(WORK, 'job.sh'), 'echo run >> runs.txt\n');
    fs.writeFileSync(path.join(UNITS, 'svc.service'), [
      '[Service]', 'Type=simple', `WorkingDirectory=${WORK}`, `Environment=PATH=${path.dirname(process.execPath)}:/usr/bin:/bin`,
      `ExecStart=/bin/sh -c 'exec node "$$@"' node "${WORK}/svc.mjs"`, 'Restart=always', 'RestartSec=1',
      `StandardOutput=append:${WORK}/svc.log`, `StandardError=append:${WORK}/svc.log`, ''].join('\n'));
    fs.writeFileSync(path.join(UNITS, 'job.service'), [
      '[Service]', 'Type=oneshot', `WorkingDirectory=${WORK}`, `ExecStart=/bin/sh "${WORK}/job.sh"`, ''].join('\n'));
    fs.writeFileSync(path.join(UNITS, 'job.timer'), ['[Timer]', 'OnActiveSec=0', 'OnUnitActiveSec=1s', ''].join('\n'));
  });

  after(() => {
    cli('shutdown');
    fs.rmSync(HOME, { recursive: true, force: true });
  });

  const svcPid = () => { try { return Number(fs.readFileSync(path.join(WORK, 'svc.pid'), 'utf8')); } catch { return 0; } };
  const runs = () => { try { return fs.readFileSync(path.join(WORK, 'runs.txt'), 'utf8').split('\n').filter(Boolean).length; } catch { return 0; } };

  test('status says plainly when no supervisor runs', () => {
    const r = cli('status');
    assert.equal(r.status, 3);
    assert.match(r.stdout, /NOT running/);
  });

  test('loadSpecs reads both units', () => {
    assert.deepEqual([...loadSpecs(UNITS).keys()], ['job', 'svc']);
  });

  test('ensure starts it once; a second ensure finds it', () => {
    const first = cli('ensure');
    assert.equal(first.status, 0, first.stderr);
    assert.match(first.stdout, /supervisor started/);
    const second = cli('ensure');
    assert.match(second.stdout, /already running/);
  });

  test('the daemon runs, and comes back after it dies', async () => {
    const pid = await waitFor('svc to start', () => svcPid() && alive(svcPid()) && svcPid());
    process.kill(pid, 'SIGKILL');
    const again = await waitFor('svc to respawn', () => svcPid() !== pid && alive(svcPid()) && svcPid());
    assert.notEqual(again, pid);
    assert.ok(status().status.daemons.svc.runs >= 2);
  });

  test('the timer job runs repeatedly', async () => {
    await waitFor('two timer runs', () => runs() >= 2);
    assert.equal(status().status.daemons.job.state, 'scheduled');
  });

  test('restart replaces the process', async () => {
    const before_ = svcPid();
    assert.equal(cli('restart', 'svc').status, 0);
    await waitFor('a new svc pid', () => svcPid() !== before_ && alive(svcPid()));
    assert.ok(!alive(before_), 'the old process is gone');
  });

  test('disable stops it and keeps it stopped; enable brings it back', async () => {
    const pid = svcPid();
    assert.equal(cli('disable', 'svc').status, 0);
    await waitFor('svc to stop', () => !alive(pid));
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(svcPid(), pid, 'not respawned while disabled');
    assert.match(cli('status').stdout, /svc\s+disabled/);
    assert.equal(cli('enable', 'svc').status, 0);
    await waitFor('svc back', () => svcPid() !== pid && alive(svcPid()));
  });

  test('an unknown id is refused, not silently recorded', () => {
    const r = cli('enable', 'nope');
    assert.equal(r.status, 1);
    assert.match(r.stderr, /not installed under the supervisor: nope/);
  });

  test('shutdown stops every daemon and the supervisor', async () => {
    const pid = svcPid();
    const r = cli('shutdown');
    assert.equal(r.status, 0, r.stdout + r.stderr);
    await waitFor('svc gone', () => !alive(pid));
    assert.equal(cli('status').status, 3);
    assert.ok(!fs.existsSync(path.join(HOME, '.coding', 'supervisor', 'supervisor.pid')));
  });
});
