/**
 * keepDaemon: a running `glass <agent>` starts the daemon again when it stops
 * answering (glass stop, a crash), so live sessions do not sit on
 * "connection refused" until some new glass command happens to start one.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { keepDaemon } = await import('../lib/glass/client.mjs');

const tick = (ms) => new Promise((r) => setTimeout(r, ms));

test('starts the daemon when it stops answering, and leaves a healthy one alone', async () => {
  let up = true;
  const started = [];
  const stop = keepDaemon({
    home: '/nowhere', port: 1, env: {}, intervalMs: 10, homeExists: () => true,
    check: async () => (up ? { ok: true } : null),
    ensure: async (o) => { started.push(o.port); up = true; return { ok: true }; },
  });
  await tick(40);
  assert.equal(started.length, 0, 'a healthy daemon is not restarted');
  up = false;
  await tick(40);
  stop();
  assert.equal(started.length, 1, 'a stopped daemon is started once');
});

test('does nothing once the glass home is gone (uninstall)', async () => {
  let ensured = 0;
  const stop = keepDaemon({
    home: '/nowhere', port: 1, env: {}, intervalMs: 10, homeExists: () => false,
    check: async () => null, ensure: async () => { ensured++; },
  });
  await tick(40);
  stop();
  assert.equal(ensured, 0);
});

test('one start at a time, and a failing start is retried on a later tick', async () => {
  let calls = 0;
  let inFlight = 0;
  let maxInFlight = 0;
  const stop = keepDaemon({
    home: '/nowhere', port: 1, env: {}, intervalMs: 5, homeExists: () => true,
    check: async () => null,
    ensure: async () => {
      calls++; inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
      await tick(20); inFlight--;
      if (calls === 1) throw new Error('spawn failed');
    },
  });
  await tick(80);
  stop();
  assert.equal(maxInFlight, 1);
  assert.ok(calls >= 2, `retried after a failure (calls=${calls})`);
});

test('stop() ends the watch', async () => {
  let checks = 0;
  const stop = keepDaemon({
    home: '/nowhere', port: 1, env: {}, intervalMs: 5, homeExists: () => true,
    check: async () => { checks++; return { ok: true }; }, ensure: async () => {},
  });
  await tick(20);
  stop();
  const seen = checks;
  await tick(30);
  assert.equal(checks, seen);
});
