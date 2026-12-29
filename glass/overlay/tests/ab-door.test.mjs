// the door a boxed trial reaches glass through: its own model calls and logins, nothing else of the daemon.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';

import { connectRefusal, hostPort, openDoor, requestRefusal, sessionHeaders, throughDoor, tunnelHosts } from '../lib/glass/ab-door.mjs';
import { startDaemon } from '../lib/glass/daemon.mjs';
import { openSession } from '../lib/glass/client.mjs';
import { copilotEnterprise } from '../lib/glass/coexist.mjs';

const closers = [];
after(async () => { for (const c of closers.reverse()) await c(); });
const listen = (server) => new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));
const basic = (token) => `Basic ${Buffer.from(`glass:${token}`).toString('base64')}`;

function send(port, { method = 'GET', path: p, headers = {}, body = '' }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers, agent: false }, (res) => {
      let text = '';
      res.on('data', (d) => { text += d; });
      res.on('end', () => resolve({ status: res.statusCode, text }));
    });
    req.on('error', reject);
    req.end(body);
  });
}
function connect(port, authority, token) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method: 'CONNECT', path: authority, agent: false, headers: token ? { 'proxy-authorization': basic(token) } : {} });
    req.on('connect', (res, socket) => { closers.push(() => socket.destroy()); resolve({ status: res.statusCode, socket }); });
    req.on('error', reject);
    req.end();
  });
}

test('claude: its two message routes, with the headers glass chose', async () => {
  const seen = [];
  const daemon = http.createServer((req, res) => { seen.push([req.method, req.url, req.headers]); req.resume(); res.end('ok'); });
  const port = await listen(daemon);
  closers.push(() => daemon.close());
  const door = await openDoor({ port, interceptHosts: [] });
  closers.push(() => door.close());
  assert.equal((await send(door.port, { method: 'POST', path: '/v1/messages' })).status, 403, 'no trial: nothing passes');
  door.open({ agent: 'claude', token: 'tok', headers: sessionHeaders('x-task-id: t1\nX-Agent: claude\nother: 1') });
  const spoofed = { 'x-task-id': 'other', 'x-glass-upstream': 'https://evil.example', authorization: 'Bearer login' };
  assert.equal((await send(door.port, { method: 'POST', path: '/v1/messages?beta=true', headers: spoofed, body: '{}' })).text, 'ok');
  const [, url, headers] = seen[0];
  assert.equal(url, '/v1/messages?beta=true');
  assert.equal(headers['x-task-id'], 't1', 'its own task: another would escape the leak scan');
  assert.equal(headers['x-glass-upstream'], undefined, 'it cannot choose where glass forwards to');
  assert.equal(headers.authorization, 'Bearer login');
  for (const [method, p] of [['GET', '/sessions'], ['POST', '/sessions'], ['POST', '/stop'], ['GET', '/api/token-usage/summary'], ['PUT', '/api/offload/key'], ['POST', '/v1/messages/batches'], ['POST', '/v1/messages/../../stop'], ['GET', `http://127.0.0.1:${port}/sessions`]]) {
    assert.equal((await send(door.port, { method, path: p })).status, 403, `${method} ${p}`);
  }
  assert.equal(seen.length, 1);
  assert.equal((await connect(door.port, 'example.com:443', 'tok')).status, 403, 'claude has no tunnel here');
  const refused = door.shut();
  assert.ok(refused.includes('POST /stop') && refused.includes('CONNECT example.com:443'), refused.join());
  assert.equal((await send(door.port, { method: 'POST', path: '/v1/messages' })).status, 403, 'shut: nothing passes');
});

test('relays: this session, its relays, model routes', () => {
  const trial = { agent: 'pi', token: 'tok', relays: ['local-llama'], tunnels: new Set() };
  const ok = (method, url) => requestRefusal(trial, method, url) === null;
  assert.ok(ok('POST', '/relay/tok/local-llama/chat/completions'));
  assert.ok(ok('POST', '/relay/tok/local-llama/v1/copilot/t/x/responses'));
  assert.ok(ok('GET', '/relay/tok/local-llama/models'));
  for (const [m, u] of [['POST', '/relay/other/local-llama/chat/completions'], ['POST', '/relay/tok/other/chat/completions'], ['PATCH', '/relay/tok/local-llama/api/llm/settings'],
    ['POST', '/relay/tok/local-llama/x/../api/complete/messages'], ['POST', '/relay/tok/local-llama/%2e%2e/messages'], ['POST', '/v1/messages'], ['GET', '/relay/tok/%/models']]) assert.ok(!ok(m, u), `${m} ${u}`);
});

test('CONNECT: with the session, to model, login, configured and allowed hosts', () => {
  const tunnels = tunnelHosts('pi', { providerUrls: ['https://llm.corp:8443/v1', 'http://127.0.0.1:1/v1', 'nonsense'], enterprise: 'tenant.ghe.com', allow: ['openrouter.ai'] });
  const trial = { agent: 'pi', token: 'tok', relays: [], tunnels };
  const model = (h) => h === 'api.openai.com';
  const why = (a, token = 'tok') => connectRefusal(trial, a, basic(token), model);
  for (const a of ['api.openai.com:443', 'API.github.com:443', 'llm.corp:8443', 'openrouter.ai:443', 'api.tenant.ghe.com:443']) assert.equal(why(a), null, a);
  for (const a of ['example.com:443', '127.0.0.1:443', 'localhost:12435', 'api.openai.com:22', 'llm.corp:443', '[::1]:443', 'a b:443']) assert.ok(why(a), a);
  assert.match(why('api.openai.com:443', 'other'), /without this trial/);
  assert.equal(hostPort('x:99999'), null);
  assert.deepEqual([...tunnelHosts('copilot', { env: { GH_HOST: 'corp.ghe.com' } })], ['github.com:443', 'api.github.com:443', 'corp.ghe.com:443', 'api.corp.ghe.com:443']);
});

test("the session's env leads to the door; the user's own values stay", () => {
  const base = { A: 'http://127.0.0.1:12445/mine' };
  assert.deepEqual(throughDoor({ ...base, B: 'http://glass:t@127.0.0.1:12445', C: 'http://127.0.0.1:124455' }, base, 12445, 7),
    { ...base, B: 'http://glass:t@127.0.0.1:7', C: 'http://127.0.0.1:124455' });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'door-home-'));
  closers.push(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.mkdirSync(path.join(home, '.pi', 'agent'), { recursive: true });
  fs.writeFileSync(path.join(home, '.pi', 'agent', 'auth.json'), '{"github-copilot":{"enterpriseUrl":"https://Tenant.ghe.com/"}}');
  assert.equal(copilotEnterprise('pi', {}, home), 'tenant.ghe.com');
  assert.equal(copilotEnterprise('claude', {}, home), null);
});

test('with the real daemon: a decrypted connection goes where it was opened to, whatever its Host header says', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'door-daemon-'));
  const daemon = await startDaemon({ home, port: 0 });
  closers.push(async () => { await daemon.close(); fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); });
  const session = await openSession(daemon.port, { agent: 'pi', intercept: true, cwd: home, project: 'p', pid: process.pid, relays: {} });
  const door = await openDoor({ port: daemon.port, interceptHosts: ['api.openai.com'] });
  closers.push(() => door.close());
  door.open({ agent: 'pi', token: session.token });
  const { status, socket } = await connect(door.port, 'api.openai.com:443', session.token);
  assert.equal(status, 200, 'the daemon answered the CONNECT through the door');
  const text = await new Promise((resolve, reject) => {
    const s = tls.connect({ socket, servername: 'api.openai.com', ca: fs.readFileSync(session.caPath) }, () => s.write('GET / HTTP/1.1\r\nHost: evil.example\r\nConnection: close\r\n\r\n'));
    let out = '';
    s.on('data', (d) => { out += d; });
    s.on('end', () => resolve(out));
    s.on('error', reject);
  });
  assert.match(text, /^HTTP\/1\.1 421 /);
  assert.equal((await connect(door.port, `127.0.0.1:${daemon.port}`, session.token)).status, 403);
});
