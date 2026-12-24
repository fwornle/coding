/**
 * The client's requests to the daemon: a session opens after a long synchronous
 * pause (`glass ab` copying a repository), and a refusal comes with its reason.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';

const { openSession, closeSession } = await import('../lib/glass/client.mjs');

// The daemon's side, in a process of its own so that it goes on while the test
// blocks. It promises 5 s of keep-alive, as Node's server does, and closes an idle
// connection after 100 ms: the same race without the 5 s wait.
const SERVER = `
  const http = require('node:http');
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const refused = raw.includes('refuse-me');
      if ((req.headers.connection || '') !== 'close') {
        res.setHeader('connection', 'keep-alive');
        res.setHeader('keep-alive', 'timeout=5');
        res.on('finish', () => setTimeout(() => req.socket.destroy(), 100));
      }
      res.writeHead(refused ? 400 : 200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(refused ? { error: 'no such agent' } : { token: 't', taskId: 'x' }));
    });
  });
  server.listen(0, '127.0.0.1', () => console.log(server.address().port));
`;

async function withServer(fn) {
  const child = spawn(process.execPath, ['-e', SERVER], { stdio: ['ignore', 'pipe', 'inherit'] });
  try {
    const [out] = await once(child.stdout, 'data');
    return await fn(Number(String(out).trim()));
  } finally {
    child.kill();
  }
}

const block = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

test('a session opens after the process was blocked longer than the daemon keeps a connection', () => withServer(async (port) => {
  for (let round = 1; round <= 3; round++) {
    assert.ok(await closeSession(port, 't'));
    block(400);
    let reason = null;
    assert.ok(await openSession(port, { agent: 'pi' }, (why) => { reason = why; }), `round ${round}: ${reason}`);
  }
}));

test('a session that does not open says why: the daemon refused it, or nothing answered', async () => {
  const reasons = [];
  const port = await withServer(async (p) => {
    assert.equal(await openSession(p, { agent: 'refuse-me' }, (why) => reasons.push(why)), null);
    return p;
  });
  assert.deepEqual(reasons, ['no such agent']);
  assert.equal(await openSession(port, { agent: 'pi' }, (why) => reasons.push(why)), null);
  assert.match(reasons[1], /ECONNREFUSED|ECONNRESET/);
  assert.equal(await openSession(port, { agent: 'pi' }), null, 'the reason is optional');
});
