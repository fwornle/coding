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

test('a daemon started while the port is held leaves before it opens the databases', async () => {
  const net = await import('node:net');
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { spawn } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'glass-second-'));
  const busy = net.createServer(() => {}); // takes connections, answers nothing
  await new Promise((r) => busy.listen(0, '127.0.0.1', r));
  const port = busy.address().port;
  const child = spawn(process.execPath, [fileURLToPath(new URL('../bin/glass.mjs', import.meta.url)), 'daemon'],
    { env: { ...process.env, GLASS_HOME: home, GLASS_PORT: String(port) }, stdio: ['ignore', 'ignore', 'pipe'] });
  let err = '';
  child.stderr.on('data', (d) => { err += d; });
  const code = await new Promise((r) => child.once('close', r));
  await new Promise((r) => { busy.close(r); busy.closeAllConnections?.(); });
  assert.equal(code, 1);
  assert.match(err, new RegExp(`port ${port} is in use`));
  assert.deepEqual(fs.readdirSync(home), [], 'nothing opened');
  fs.rmSync(home, { recursive: true, force: true });
});
