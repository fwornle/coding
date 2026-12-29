// tests/daemon.test.mjs — glass's daemon, wiring and CLI against a fake upstream.
//
// In-process: the daemon with an injected fetch that sends every https://<host>
// upstream call to a local stub, so each agent's wire shape is measured end to
// end — claude via the base URL, copilot / opencode / pi via interception (a real
// CONNECT + TLS handshake verified against glass's CA, the session token as
// Proxy-Authorization). Out of process: the `glass` CLI with a stand-in agent.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(ROOT, 'bin', 'glass.mjs');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'glass-test-'));
const { daemonEnv } = await import('../lib/glass/home.mjs');
Object.assign(process.env, daemonEnv(home));
for (const k of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy']) delete process.env[k];
// Never this machine's coding install: the sources test points it at a DB of its own.
process.env.GLASS_CODING_TOKEN_DB = path.join(home, 'no-coding', 'token-usage.db');
const { startDaemon } = await import('../lib/glass/daemon.mjs');
const { sessionEnv, withHeaders, opencodeRelayContent } = await import('../lib/glass/wiring.mjs');
const { cmdArg, cmdLine, isBatchFile } = await import('../lib/glass/spawn.mjs');

const sse = (events, named) => events.map((e) => (named ? `event: ${e.type}\n` : '') + `data: ${typeof e === 'string' ? e : JSON.stringify(e)}\n\n`).join('');
const ANTHROPIC_SSE = sse([
  { type: 'message_start', message: { id: 'm1', model: 'claude-sonnet-5', usage: { input_tokens: 12, output_tokens: 1, cache_read_input_tokens: 300, cache_creation_input_tokens: 40 } } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'pong' } },
  { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 9 } },
  { type: 'message_stop' },
], true);
const CHAT_USAGE = { prompt_tokens: 120, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 100 } };

// The passive observers, without this machine's gh or VS Code: a fake gh that is
// logged in to one GHE host with a metered Copilot account, and a VS Code User
// directory holding one chat session with one finished Copilot request.
const ghCalls = [];
const stubGh = async (args) => {
  if (args[0] === 'release') return { ok: true, stdout: 'v0.0.1\n' }; // the daemon's update check: nothing newer
  ghCalls.push(args.join(' '));
  if (args[0] === 'auth') return { ok: true, stdout: JSON.stringify({ hosts: { 'acme.ghe.com': [{ state: 'success' }], 'github.com': [{ state: 'success' }] } }) };
  if (args.includes('acme.ghe.com')) {
    return { ok: true, stdout: JSON.stringify({ copilot_plan: 'business', quota_reset_date: '2026-11-01', quota_snapshots: { premium_interactions: { credits_used: 1234, entitlement: 100000, remaining: 98766 } } }) };
  }
  return { ok: true, stdout: JSON.stringify({ copilot_plan: 'individual', quota_snapshots: { premium_interactions: { credits_used: 0, entitlement: 0 } } }) };
};
const vscodeUser = fs.mkdtempSync(path.join(os.tmpdir(), 'glass-vscode-'));
{
  const chat = path.join(vscodeUser, 'workspaceStorage', 'w1', 'chatSessions');
  fs.mkdirSync(chat, { recursive: true });
  const request = { requestId: 'req-1', timestamp: Date.now(), modelId: 'copilot/auto', response: [] };
  fs.writeFileSync(path.join(chat, 's.jsonl'), [
    { kind: 0, v: { requests: [] } },
    { kind: 2, k: ['requests'], v: [request] },
    { kind: 1, k: ['requests', 0, 'result'], v: { usage: { promptTokens: 9000, completionTokens: 40 }, metadata: { resolvedModel: 'gpt-6-luna', toolCallRounds: [{}, {}] } } },
  ].map((o) => JSON.stringify(o)).join('\n'));
}
const observers = { gh: stubGh, vscodeUserDirs: [vscodeUser] };

// Network facts without probing this machine (network.mjs is tested on its own).
const stubNetwork = { facts: () => ({ location: 'vpn', proxy_running: true, proxy_functional: true, proxy_enabled_by_user: false }), tick: () => {}, start: () => {}, stop: () => {} };

let upstream; let upPort; let daemon; const upSeen = []; let reqSeq = 0;

function respond(req, body, res) {
  const host = req.headers['x-test-host'] || 'direct';
  const json = body ? JSON.parse(body) : {};
  reqSeq += 1;
  if (req.url.startsWith('/v1/messages')) {
    if (json.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'request-id': `req_${reqSeq}` });
      return res.end(ANTHROPIC_SSE);
    }
    res.writeHead(200, { 'content-type': 'application/json', 'request-id': `req_${reqSeq}` });
    return res.end(JSON.stringify({ id: 'm2', model: 'claude-sonnet-5.5', content: [{ type: 'text', text: 'pong' }], usage: { input_tokens: 33, output_tokens: 4, cache_read_input_tokens: 16 } }));
  }
  if (req.url.endsWith('/chat/completions')) {
    // glass's own job-class call (job-classes.mjs) on the user's Copilot account
    if (String(req.headers['user-agent'] || '').startsWith('glass/')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ model: json.model, choices: [{ index: 0, message: { role: 'assistant', content: '{"class":"ship"}' } }] }));
    }
    if (json.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'x-request-id': `oa_${reqSeq}` });
      const ev = [{ model: json.model, choices: [{ index: 0, delta: { content: 'pong' } }] }];
      if (json.stream_options?.include_usage) ev.push({ model: json.model, choices: [], usage: CHAT_USAGE });
      return res.end(sse([...ev, '[DONE]']));
    }
    res.writeHead(200, { 'content-type': 'application/json', 'x-request-id': `oa_${reqSeq}` });
    return res.end(JSON.stringify({ model: json.model, choices: [{ index: 0, message: { role: 'assistant', content: 'pong' } }], usage: CHAT_USAGE }));
  }
  if (req.url.endsWith('/responses')) {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'x-request-id': `rs_${reqSeq}` });
    return res.end(sse([{ type: 'response.completed', response: { model: 'gpt-5.1', usage: { input_tokens: 50, output_tokens: 4, input_tokens_details: { cached_tokens: 30 } } } }], true));
  }
  res.writeHead(200, { 'content-type': 'application/json' });
  return res.end(JSON.stringify({ host, path: req.url }));
}

// Upstream fetch for the in-process daemon: https://<host>/… → the stub, host in a header.
let codingProxy;
let codingProxyDown = false;
const stubFetch = (url, init = {}) => {
  const u = new URL(url);
  if (u.protocol === 'http:') return fetch(url, init);
  return fetch(`http://127.0.0.1:${upPort}${u.pathname}${u.search}`, { ...init, headers: { ...init.headers, 'x-test-host': u.hostname } });
};

before(async () => {
  upstream = http.createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    upSeen.push({ method: req.method, url: req.url, headers: req.headers, body });
    // A routing upstream (an LLM proxy as an opencode provider) names the account
    // that answered; an x-test-answered request header asks this fake to be one.
    if (req.headers['x-test-answered']) res.setHeader('x-llm-provider', req.headers['x-test-answered']);
    respond(req, body, res);
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  upPort = upstream.address().port;
  // A fake coding proxy: its offload view carries the standard model glass's
  // dialog shows. Never this machine's real one on 12435.
  codingProxy = http.createServer((req, res) => {
    if (codingProxyDown || req.url !== '/api/llm/offload') { res.writeHead(503); return res.end('{}'); }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ standard: { model: 'claude-opus-5.5', fileDefault: 'claude-opus-5.5', override: '', provider: 'gh-copilot', agents: ['opencode', 'pi', 'copilot'], choices: ['claude-sonnet-5.5', 'claude-opus-5.5'] } }));
  });
  await new Promise((r) => codingProxy.listen(0, '127.0.0.1', r));
  daemon = await startDaemon({ home, port: 0, fetch: stubFetch, log: () => {}, network: stubNetwork, codingProxyPort: codingProxy.address().port, ...observers });
});

after(async () => {
  await daemon?.close();
  await new Promise((r) => upstream.close(r));
  await new Promise((r) => codingProxy.close(r));
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(vscodeUser, { recursive: true, force: true });
});

const api = async (method, route, body) => {
  const res = await fetch(`${daemon.url}${route}`, {
    method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
};
const recent = async () => (await api('GET', '/api/token-usage/recent?limit=50&scope=both')).body.data;
const rowsFor = async (taskId) => (await recent()).filter((r) => r.task_id === taskId);
const settle = () => new Promise((r) => setTimeout(r, 150));
// A write the daemon finishes after the response: poll for it rather than trust one
// fixed sleep, which a slow runner (Windows CI) outlasts.
async function eventually(read, ok, ms = 5000) {
  const end = Date.now() + ms;
  let v = await read();
  while (!ok(v) && Date.now() < end) { await new Promise((r) => setTimeout(r, 50)); v = await read(); }
  return v;
}

// An intercepted HTTPS request: CONNECT with the session token, TLS verified against glass's CA.
function intercepted({ host, token, method = 'POST', route, body }) {
  return new Promise((resolve, reject) => {
    const c = http.request({
      host: '127.0.0.1', port: daemon.port, method: 'CONNECT', path: `${host}:443`,
      headers: { 'proxy-authorization': `Basic ${Buffer.from(`glass:${token}`).toString('base64')}` },
    });
    c.once('connect', (res, socket) => {
      if (res.statusCode !== 200) return reject(new Error(`CONNECT ${res.statusCode}`));
      const s = tls.connect({ socket, servername: host, ca: fs.readFileSync(daemon.caPath) });
      const r = http.request({
        host, method, path: route, createConnection: () => s,
        headers: { host, 'content-type': 'application/json', authorization: 'Bearer agent-own-login' },
      }, (resp) => {
        let text = '';
        resp.on('data', (d) => { text += d; });
        resp.on('end', () => resolve({ status: resp.statusCode, text }));
      });
      r.on('error', reject);
      r.end(body ? JSON.stringify(body) : undefined);
    });
    c.once('error', reject);
    c.end();
  });
}

const open = async (agent, extra = {}) => (await api('POST', '/sessions', { agent, cwd: '/w/glass', project: 'glass', ...extra })).body;
const msgs = [{ role: 'user', content: 'ping' }];

test('health, sessions open with a task id + token + the CA', async () => {
  const h = await api('GET', '/health');
  assert.equal(h.body.ok, true);
  const { homepage } = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(h.body.docs, new URL('overview/', homepage).href, 'the header links the docs presentation');
  const s = await open('claude');
  assert.match(s.taskId, /^glass-claude-\d{8}-\d{6}-[0-9a-f]{6}$/);
  assert.ok(s.token.length >= 20);
  assert.ok(fs.existsSync(s.caPath));
  const list = (await api('GET', '/sessions')).body.sessions;
  assert.ok(list.some((x) => x.taskId === s.taskId && !('token' in x)), 'tokens are never listed');
  assert.equal((await api('POST', '/sessions', { agent: 'codex' })).status, 400);
});

test('a session inside glass tmux starts its task id with the tmux name', async () => {
  assert.match((await open('claude', { tmux: 'glass-claude-0688' })).taskId, /^glass-claude-0688-\d{8}-\d{6}-[0-9a-f]{6}$/);
  // Another agent's or a foreign session name is not adopted.
  assert.match((await open('claude', { tmux: 'glass-pi-a05b' })).taskId, /^glass-claude-\d{8}-\d{6}-[0-9a-f]{6}$/);
  assert.match((await open('pi', { tmux: 'coding-pi-1234' })).taskId, /^glass-pi-\d{8}-\d{6}-[0-9a-f]{6}$/);
});

test('claude via the base URL: forwarded, row + context turn under the session task', async () => {
  const s = await open('claude');
  const res = await fetch(`${daemon.url}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': 'sk-user-own', 'x-task-id': s.taskId, 'x-agent': 'claude', 'x-project': 'glass', 'x-glass-upstream': `http://127.0.0.1:${upPort}` },
    body: JSON.stringify({ model: 'claude-sonnet-5', max_tokens: 8, stream: true, messages: msgs }),
  });
  assert.match(await res.text(), /message_stop/);
  await settle();
  const up = upSeen.at(-1);
  assert.equal(up.headers['x-api-key'], 'sk-user-own', 'the user\'s own key is forwarded');
  assert.equal(up.headers['x-glass-upstream'], undefined, 'the glass header stays local');
  const [row] = await rowsFor(s.taskId);
  assert.equal(row.agent, 'claude');
  assert.equal(row.provider, 'anthropic-api', 'an x-api-key login is a metered key');
  assert.equal(row.input_tokens, 12);
  assert.equal(row.output_tokens, 9);
  assert.equal(row.cache_read_tokens, 300);
  const turns = await eventually(async () => (await api('GET', `/api/context-turns?task_id=${s.taskId}`)).body.contextTurns, (t) => t.length > 0);
  assert.equal(turns.length, 1);
});

test('claude via the base URL with a bearer login: recorded as the Claude subscription', async () => {
  const s = await open('claude');
  const res = await fetch(`${daemon.url}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer oauth-standin', 'x-task-id': s.taskId, 'x-agent': 'claude', 'x-project': 'glass', 'x-glass-upstream': `http://127.0.0.1:${upPort}` },
    body: JSON.stringify({ model: 'claude-sonnet-5', max_tokens: 8, stream: true, messages: msgs }),
  });
  assert.match(await res.text(), /message_stop/);
  await settle();
  assert.equal(upSeen.at(-1).headers.authorization, 'Bearer oauth-standin', 'the login is forwarded unchanged');
  const [row] = await rowsFor(s.taskId);
  assert.equal(row.provider, 'anthropic');
});

test('copilot via interception: Anthropic wire to copilot-api.<tenant>.ghe.com, own login forwarded', async () => {
  const s = await open('copilot');
  const r = await intercepted({ host: 'copilot-api.acme.ghe.com', token: s.token, route: '/v1/messages', body: { model: 'claude-sonnet-5.5', max_tokens: 8, messages: msgs } });
  assert.equal(r.status, 200);
  await settle();
  const up = upSeen.at(-1);
  assert.equal(up.headers['x-test-host'], 'copilot-api.acme.ghe.com');
  assert.equal(up.headers.authorization, 'Bearer agent-own-login');
  const [row] = await rowsFor(s.taskId);
  assert.equal(row.agent, 'copilot');
  assert.equal(row.user_hash, 'copadt');
  assert.equal(row.provider, 'github-copilot');
  assert.equal(row.subscription, '');
  assert.equal(row.input_tokens, 33);
  assert.equal((await api('GET', `/api/context-breakdown?task_id=${s.taskId}`)).status, 200);
  const turns = await eventually(async () => (await api('GET', `/api/context-turns?task_id=${s.taskId}`)).body.contextTurns, (t) => t.length >= 1);
  assert.equal(turns.length, 1);
});

test('opencode via interception: chat SSE (usage requested) and Responses SSE', async () => {
  const s = await open('opencode');
  const a = await intercepted({ host: 'api.githubcopilot.com', token: s.token, route: '/chat/completions', body: { model: 'claude-haiku-4.5', stream: true, messages: msgs } });
  assert.match(a.text, /\[DONE\]/);
  await settle();
  assert.deepEqual(JSON.parse(upSeen.at(-1).body).stream_options, { include_usage: true });
  await intercepted({ host: 'api.githubcopilot.com', token: s.token, route: '/responses', body: { model: 'gpt-5.1', input: [{ role: 'user', content: [{ type: 'input_text', text: 'ping' }] }] } });
  await settle();
  const rows = await eventually(() => rowsFor(s.taskId), (r) => r.length >= 2);
  assert.equal(rows.length, 2);
  assert.ok(rows.every((r) => r.agent === 'opencode' && r.user_hash === 'opcadt'));
  assert.deepEqual(rows.map((r) => r.input_tokens).sort(), [20, 20]);
  const turns = await eventually(async () => (await api('GET', `/api/context-turns?task_id=${s.taskId}`)).body.contextTurns, (t) => t.length >= 2);
  assert.equal(turns.length, 2);
});

test('pi via interception: chat JSON; a non-model path is forwarded but never tapped', async () => {
  const s = await open('pi');
  await intercepted({ host: 'api.openai.com', token: s.token, route: '/v1/chat/completions', body: { model: 'gpt-4o-mini', messages: msgs } });
  const other = await intercepted({ host: 'api.openai.com', token: s.token, method: 'GET', route: '/v1/models' });
  assert.deepEqual(JSON.parse(other.text), { host: 'api.openai.com', path: '/v1/models' });
  await settle();
  const rows = await rowsFor(s.taskId);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].agent, 'pi');
  assert.equal(rows[0].provider, 'openai');
});

test('opencode relay: a plain-HTTP provider is forwarded to its own URL and measured; only with the session token', async () => {
  const base = `http://127.0.0.1:${upPort}/v1`;
  const s = await open('opencode', { relays: { 'rapid-proxy': base, bad: 'https://example.com/v1', 'a/b': base } });
  const relay = (id, route, body, token = s.token) => fetch(`${daemon.url}/relay/${encodeURIComponent(token)}/${id}${route}`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer placeholder' }, body: JSON.stringify(body),
  });
  const chat = await relay('rapid-proxy', '/chat/completions', { model: 'claude-sonnet-5', stream: true, messages: msgs });
  assert.match(await chat.text(), /\[DONE\]/);
  assert.equal(upSeen.at(-1).url, '/v1/chat/completions', 'the provider\'s own path, then the request\'s');
  assert.equal(upSeen.at(-1).headers.authorization, 'Bearer placeholder', 'the agent\'s credential is forwarded');
  // A proxy on loopback learns the session, so its copy of the call is filed under it.
  assert.equal(upSeen.at(-1).headers['x-task-id'], s.taskId);
  assert.equal(upSeen.at(-1).headers['x-agent'], 'opencode');
  const msg = await relay('rapid-proxy', '/messages', { model: 'claude-sonnet-5', max_tokens: 8, messages: msgs });
  assert.equal(msg.status, 200);
  assert.equal(upSeen.at(-1).url, '/v1/messages');
  await settle();
  const rows = await rowsFor(s.taskId);
  assert.equal(rows.length, 2);
  assert.ok(rows.every((r) => r.agent === 'opencode' && r.provider === 'rapid-proxy'));
  assert.equal((await relay('rapid-proxy', '/chat/completions', {}, 'not-a-session')).status, 404);
  assert.equal((await relay('bad', '/chat/completions', {})).status, 404, 'https providers are intercepted, never relayed');
  assert.equal((await api('GET', '/sessions')).body.sessions.find((x) => x.taskId === s.taskId).relays, undefined);
});

test('pi relay: a plain-HTTP provider is measured as pi and named with the session upstream', async () => {
  const s = await open('pi', { relays: { 'rapid-proxy-pi': `http://127.0.0.1:${upPort}/v1` } });
  const r = await fetch(`${daemon.url}/relay/${encodeURIComponent(s.token)}/rapid-proxy-pi/chat/completions`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer placeholder', 'x-project': 'from-models-json' },
    body: JSON.stringify({ model: 'claude-sonnet-5', stream: true, messages: msgs }),
  });
  assert.match(await r.text(), /\[DONE\]/);
  assert.equal(upSeen.at(-1).headers['x-task-id'], s.taskId);
  assert.equal(upSeen.at(-1).headers['x-agent'], 'pi');
  await settle();
  const rows = await rowsFor(s.taskId);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].agent, 'pi');
  assert.equal(rows[0].provider, 'rapid-proxy-pi');
});

test('copilot relay: a BYOK provider on plain HTTP is measured as copilot, named with the session', async () => {
  const s = await open('copilot', { relays: { 'copilot-byok': `http://127.0.0.1:${upPort}/v1` } });
  const r = await fetch(`${daemon.url}/relay/${encodeURIComponent(s.token)}/copilot-byok/chat/completions`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer placeholder' },
    body: JSON.stringify({ model: 'Qwen/Qwen3.5-4B', stream: true, messages: msgs }),
  });
  assert.match(await r.text(), /\[DONE\]/);
  assert.equal(upSeen.at(-1).headers['x-task-id'], s.taskId);
  assert.equal(upSeen.at(-1).headers['x-agent'], 'copilot');
  const rows = await eventually(() => rowsFor(s.taskId), (r) => r.length >= 1);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].agent, 'copilot');
  assert.equal(rows[0].provider, 'copilot-byok');
});

test('leak scan: every route a model call takes is scanned; a leak the model received marks the session, one it wrote itself does not', async () => {
  const { buildLeakSpec } = await import('../lib/glass/ab-leak.mjs');
  const key = path.join(home, 'answer-key.txt');
  fs.writeFileSync(key, 'The comparer projects every reference point onto the nearest candidate segment and counts misses as incorrect.\n');
  const spec = path.join(home, 'leak.json');
  fs.writeFileSync(spec, JSON.stringify(buildLeakSpec({ terms: ['EgoLinesComparer'], files: [key], prompt: 'How does it work?' })));
  const close = async (s) => (await api('DELETE', `/sessions/${encodeURIComponent(s.token)}`)).body.meta.leak;
  const leaked = 'notes: the comparer projects every reference point onto the nearest candidate segment and counts misses as incorrect';

  // relay (pi, opencode, copilot BYOK): a tool result carrying the answer key
  const relayed = await open('pi', { relays: { 'local-llama': `http://127.0.0.1:${upPort}/v1` }, leak: spec });
  const r1 = await fetch(`${daemon.url}/relay/${encodeURIComponent(relayed.token)}/local-llama/chat/completions`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'q', stream: true, messages: [{ role: 'user', content: 'How does it work?' }, { role: 'tool', content: leaked }] }),
  });
  assert.match(await r1.text(), /\[DONE\]/, 'the scanned request is still forwarded');
  assert.match(upSeen.at(-1).body, /candidate segment/, 'forwarded unchanged');
  const v1 = await close(relayed);
  assert.equal(v1.contaminated, true);
  assert.equal(v1.requests, 1);
  assert.deepEqual(v1.hits.map((h) => h.kind), ['file']);

  // intercept (copilot, opencode, pi over HTTPS): the term in a Responses-API tool output
  const icept = await open('copilot', { leak: spec });
  const r2 = await intercepted({ host: 'api.githubcopilot.com', token: icept.token, route: '/responses', body: {
    model: 'gpt-5.1', stream: true, input: [{ role: 'user', content: 'How does it work?' }, { type: 'function_call_output', output: 'see EgoLinesComparer.cpp' }],
  } });
  assert.equal(r2.status, 200);
  const v2 = await close(icept);
  assert.equal(v2.contaminated, true);
  assert.deepEqual(v2.hits, [{ kind: 'term', term: 1 }]);

  // claude's base-URL forward: the model wrote the answer, then read its own file back
  const own = await open('claude', { leak: spec });
  await (await fetch(`${daemon.url}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': 'sk-x', 'x-task-id': own.taskId, 'x-agent': 'claude', 'x-glass-upstream': `http://127.0.0.1:${upPort}` },
    body: JSON.stringify({ model: 'claude-sonnet-5', max_tokens: 10, messages: [
      { role: 'user', content: 'How does it work?' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'write', input: { path: 'ANSWER.md', content: `EgoLinesComparer: ${leaked}` } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: `EgoLinesComparer: ${leaked}` }] },
    ] }),
  })).text();
  const v3 = await close(own);
  assert.equal(v3.contaminated, false, 'what the model produced itself is not a leak');
  assert.equal(v3.requests, 1);

  // a session without a spec is not scanned; an unreadable spec refuses the session
  assert.equal((await close(await open('pi'))), undefined);
  assert.equal((await api('POST', '/sessions', { agent: 'pi', cwd: '/w', leak: path.join(home, 'missing.json') })).status, 400);
});

test('opencode relay for github-copilot: HTTPS to a Copilot API host only, the agent\'s own login forwarded, measured as github-copilot', async () => {
  const s = await open('opencode', { relays: {
    'github-copilot': 'https://copilot-api.ghe.example.com',
    public: 'https://api.githubcopilot.com',
    other: 'https://example.com/v1',
  } });
  const relay = (id, route, body) => fetch(`${daemon.url}/relay/${encodeURIComponent(s.token)}/${id}${route}`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer placeholder' }, body: JSON.stringify(body),
  });
  const chat = await relay('github-copilot', '/chat/completions', { model: 'claude-haiku-4.5', stream: true, messages: msgs });
  assert.match(await chat.text(), /\[DONE\]/);
  assert.equal(upSeen.at(-1).headers['x-test-host'], 'copilot-api.ghe.example.com', 'forwarded to the tenant\'s Copilot API');
  assert.equal(upSeen.at(-1).url, '/chat/completions');
  assert.equal(upSeen.at(-1).headers.authorization, 'Bearer placeholder', 'the agent\'s own login is forwarded unchanged');
  assert.equal((await relay('public', '/chat/completions', { model: 'gpt-5-mini', stream: true, messages: msgs })).status, 200);
  assert.equal(upSeen.at(-1).headers['x-test-host'], 'api.githubcopilot.com');
  assert.equal((await relay('other', '/chat/completions', {})).status, 404, 'any other HTTPS host is intercepted, never relayed');
  await settle();
  const rows = await rowsFor(s.taskId);
  assert.equal(rows.length, 2);
  assert.ok(rows.every((r) => r.agent === 'opencode'));
  assert.deepEqual(rows.map((r) => r.provider).sort(), ['github-copilot', 'public']);
});

test('opencode relay to an LLM proxy: the row names the account that answered, not the proxy', async () => {
  const base = `http://127.0.0.1:${upPort}/v1`;
  const s = await open('opencode', { relays: { 'rapid-proxy': base } });
  const relay = (route, answered, body) => fetch(`${daemon.url}/relay/${encodeURIComponent(s.token)}/rapid-proxy${route}`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer placeholder', 'x-test-answered': answered }, body: JSON.stringify(body),
  });
  await (await relay('/chat/completions', 'gh-copilot', { model: 'claude-sonnet-5', stream: true, messages: msgs })).text();
  await (await relay('/messages', 'claude-code-max', { model: 'claude-sonnet-5', max_tokens: 8, messages: msgs })).text();
  const rows = await eventually(() => rowsFor(s.taskId), (r) => r.length === 2);
  assert.deepEqual(rows.map((r) => r.provider).sort(), ['claude-code-max', 'gh-copilot']);
});

test('call facts: each row names the host its call went to, and a toolless call is a side call', async () => {
  const tools = [{ name: 'Read', input_schema: {} }];
  const fn = [{ type: 'function', function: { name: 'read', parameters: {} } }];
  // claude through its base URL to a gateway; copilot and pi intercepted; opencode relayed.
  const c = await open('claude');
  await (await fetch(`${daemon.url}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-task-id': c.taskId, 'x-agent': 'claude', 'x-glass-upstream': `http://127.0.0.1:${upPort}` },
    body: JSON.stringify({ model: 'claude-sonnet-5', max_tokens: 8, messages: msgs, tools: [{ name: 'Agent', input_schema: {} }, ...tools] }),
  })).text();
  const cp = await open('copilot');
  await intercepted({ host: 'copilot-api.acme.ghe.com', token: cp.token, route: '/v1/messages', body: { model: 'claude-sonnet-5.5', max_tokens: 8, messages: msgs, tools } });
  await intercepted({ host: 'copilot-api.acme.ghe.com', token: cp.token, route: '/v1/messages', body: { model: 'claude-haiku-4.5', max_tokens: 8, messages: msgs } });
  const pi = await open('pi');
  await intercepted({ host: 'api.openai.com', token: pi.token, route: '/v1/chat/completions', body: { model: 'gpt-4o-mini', messages: msgs, tools: fn } });
  const oc = await open('opencode', { relays: { 'rapid-proxy': `http://127.0.0.1:${upPort}/v1` } });
  await (await fetch(`${daemon.url}/relay/${encodeURIComponent(oc.token)}/rapid-proxy/chat/completions`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer placeholder' },
    body: JSON.stringify({ model: 'claude-sonnet-5', messages: msgs }),
  })).text();
  await settle();
  const facts = async (s) => (await rowsFor(s.taskId)).map((r) => `${r.upstream} ${r.call_kind} ${r.model}`).sort();
  const local = `127.0.0.1:${upPort}`;
  assert.deepEqual(await facts(c), [`${local} main claude-sonnet-5`]);
  assert.deepEqual(await facts(cp), ['copilot-api.acme.ghe.com main claude-sonnet-5.5', 'copilot-api.acme.ghe.com side claude-haiku-4.5']);
  assert.deepEqual((await facts(pi)).map((f) => f.split(' ').slice(0, 2).join(' ')), ['api.openai.com main']);
  assert.deepEqual((await facts(oc)).map((f) => f.split(' ').slice(0, 2).join(' ')), [`${local} side`]);
});

test('UI reads: a session\'s model mix (by model, account, host, kind) and the unbound calls', async () => {
  const s = await open('copilot');
  const tools = [{ name: 'Read', input_schema: {} }];
  for (const model of ['claude-sonnet-5.5', 'claude-sonnet-5.5']) {
    await intercepted({ host: 'copilot-api.acme.ghe.com', token: s.token, route: '/v1/messages', body: { model, max_tokens: 8, messages: msgs, tools } });
  }
  await intercepted({ host: 'copilot-api.acme.ghe.com', token: s.token, route: '/v1/messages', body: { model: 'claude-haiku-4.5', max_tokens: 8, messages: msgs } });
  await settle();
  const r = await api('GET', `/api/experiments/runs/${s.taskId}/models`);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.groups.map((g) => [g.model, g.provider, g.upstream, g.call_kind, g.calls]), [
    ['claude-sonnet-5.5', 'github-copilot', 'copilot-api.acme.ghe.com', 'main', 2],
    ['claude-haiku-4.5', 'github-copilot', 'copilot-api.acme.ghe.com', 'side', 1],
  ]);
  assert.equal(r.body.calls.length, 3);
  assert.equal(r.body.calls[0].model, 'claude-haiku-4.5', 'newest first');
  assert.equal((await api('GET', '/api/experiments/runs/..%2Fx/models')).status, 400);
  const mix = await api('GET', '/api/models?hours=1');
  assert.equal(mix.status, 200);
  const mine = mix.body.groups.filter((g) => g.agent === 'copilot' && g.upstream === 'copilot-api.acme.ghe.com' && g.model === 'claude-haiku-4.5');
  assert.equal(mine.length, 1);
  assert.equal(mine[0].call_kind, 'side');
  assert.ok(mine[0].sessions >= 1);
  const u = await api('GET', '/api/calls/unbound');
  assert.equal(u.status, 200);
  assert.equal(typeof u.body.calls, 'number');
});

// A daemon of its own: these depend on exactly which sessions are live.
// ── opt-in offload (G8) ──
const offloadTarget = { seen: [], status: 200 };
let targetSrv;
async function startTarget() {
  targetSrv = http.createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ data: [{ id: 'm-small' }] }));
    }
    const j = JSON.parse(body || '{}');
    offloadTarget.seen.push({ headers: req.headers, body: j });
    res.writeHead(offloadTarget.status, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ model: j.model, choices: [{ index: 0, message: { role: 'assistant', content: 'from target' } }], usage: { prompt_tokens: 9, completion_tokens: 2 } }));
  });
  await new Promise((r) => targetSrv.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${targetSrv.address().port}/v1`;
}
const uiWrite = async (method, route, body, headers = {}) => {
  const res = await fetch(`${daemon.url}${route}`, {
    method, headers: { 'content-type': 'application/json', 'x-glass-ui': '1', ...headers }, body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
};

test('offload settings: the standard model of coding\u2019s proxy is shown and written through the shared file', async () => {
  const v = (await api('GET', '/api/offload')).body;
  assert.equal(v.standard?.model, 'claude-opus-5.5', 'coding\u2019s proxy answers: its standard model is in the view');
  assert.deepEqual(v.standard.choices, ['claude-sonnet-5.5', 'claude-opus-5.5']);
  const bad = await uiWrite('PATCH', '/api/offload', { standardModel: 'gpt-4o' });
  assert.equal(bad.status, 400);
  assert.match(bad.body.error, /not one of claude-sonnet-5\.5, claude-opus-5\.5/);
  const ok = await uiWrite('PATCH', '/api/offload', { standardModel: 'claude-sonnet-5.5' });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.config.standardModel, 'claude-sonnet-5.5', 'stored in the shared offload.json');
  assert.equal((await uiWrite('PATCH', '/api/offload', { standardModel: '' })).body.config.standardModel, '', 'cleared again');
  // No coding proxy: no field, and nothing to set.
  codingProxyDown = true;
  try {
    const off = await uiWrite('PATCH', '/api/offload', { standardModel: 'claude-sonnet-5.5' });
    assert.equal(off.status, 400);
    assert.match(off.body.error, /no coding proxy/);
    assert.equal(off.body.standard, undefined);
  } finally { codingProxyDown = false; }
});

test('offload settings: off by default; writes only from the UI; the key is stored apart and never read back', async () => {
  const v = (await api('GET', '/api/offload')).body;
  assert.equal(v.config.enabled, false);
  assert.equal(v.config.target.url, '');
  assert.deepEqual(v.agents, ['opencode', 'pi', 'copilot']);
  assert.equal((await api('PATCH', '/api/offload', { enabled: true })).status, 403, 'no x-glass-ui header');
  assert.equal((await uiWrite('PATCH', '/api/offload', { enabled: true }, { origin: 'https://evil.example' })).status, 403);
  const url = await startTarget();
  const on = await uiWrite('PATCH', '/api/offload', {
    enabled: true, agents: { copilot: true }, target: { name: 'Team Box', url, models: { small: 'm-small' } },
  });
  assert.equal(on.status, 200);
  assert.equal(on.body.config.agents.copilot, true);
  assert.equal(on.body.health.reachable, true);
  assert.deepEqual(on.body.health.models, ['m-small']);
  // thinking per band: merged per band, null = back to the model's default
  assert.deepEqual(on.body.config.target.thinking, {}, 'absent: every band keeps the model default');
  const th = await uiWrite('PATCH', '/api/offload', { target: { thinking: { small: false, medium: true } } });
  assert.deepEqual(th.body.config.target.thinking, { small: false, medium: true });
  const th2 = await uiWrite('PATCH', '/api/offload', { target: { thinking: { medium: null } } });
  assert.deepEqual(th2.body.config.target.thinking, { small: false });
  assert.equal(th2.body.config.target.models.small, 'm-small', 'a thinking edit keeps the models');
  const k = await uiWrite('PUT', '/api/offload/key', { key: 'target-secret' });
  assert.equal(k.body.keySet, true);
  assert.equal(JSON.stringify((await api('GET', '/api/offload')).body).includes('target-secret'), false);
  if (process.platform !== 'win32') {
    // This machine's shared offload directory — GLASS_HOME/llm-offload for a home
    // other than ~/.glass (home.mjs offloadHome), the same file coding's proxy reads.
    assert.equal(fs.statSync(path.join(home, 'llm-offload', '.env')).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.join(home, 'llm-offload', 'offload.json')).mode & 0o777, 0o600);
    assert.equal(k.body.settings.file, path.join(home, 'llm-offload', 'offload.json'));
  }
});

test('observers: VS Code Copilot Chat lands as an estimated foreground row; GitHub\'s quota from the logged-in GHE host', async () => {
  const q = (await api('GET', '/api/glass/copilot-quota')).body;
  assert.equal(q.host, 'acme.ghe.com', 'the enterprise host first, its metered account kept');
  assert.equal(q.quota.usedUsd, 12.34);
  assert.equal(ghCalls.some((c) => c.includes('github.com')), false, 'github.com not asked once acme answered');
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(path.join(home, 'data', 'llm-proxy', 'token-usage.db'), { readOnly: true });
  try {
    const rows = db.prepare(`SELECT agent, model, input_tokens, cache_read_tokens, output_tokens, tokens_estimated FROM token_usage WHERE user_hash = 'vscadt'`).all();
    assert.deepEqual(rows.map((r) => ({ ...r })), [{ agent: 'vscode', model: 'gpt-6-luna', input_tokens: 9000, cache_read_tokens: 9000, output_tokens: 40, tokens_estimated: 1 }]);
  } finally {
    db.close();
  }
});

test('sources: coding\'s figures join the usage reads where its DB is, switchable only from the UI', async () => {
  const before = (await api('GET', '/api/glass/sources')).body;
  assert.deepEqual(before.coding, { found: false, included: false, path: null });
  const { initTokenDb, resolveTokenDbPath } = await import('../proxy/dist/token-usage.js');
  const dir = path.join(home, 'no-coding-data');
  const c = initTokenDb(dir);
  c.db.prepare(`INSERT INTO token_usage (id, timestamp, provider, model, process, input_tokens, total_tokens, user_hash, task_id)
    VALUES (1, ?, 'gh-copilot', 'm', 'bg-coding-only', 5, 5, 'abc123', '')`).run(new Date().toISOString());
  c.db.close();
  process.env.GLASS_CODING_TOKEN_DB = resolveTokenDbPath(dir);
  try {
    assert.equal((await api('PUT', '/api/glass/sources', { coding: true })).status, 403, 'no x-glass-ui header');
    assert.equal((await api('PUT', '/api/token-usage/accounts', { excluded: [] })).status, 403, 'the account selection has the same gate');
    const on = await uiWrite('PUT', '/api/glass/sources', { coding: true });
    assert.equal(on.status, 200);
    assert.equal(on.body.coding.included, true);
    assert.ok((await recent()).some((r) => r.process === 'bg-coding-only'), 'coding\'s row is read');
    const off = await uiWrite('PUT', '/api/glass/sources', { coding: false });
    assert.equal(off.body.coding.included, false);
    assert.equal(JSON.parse(fs.readFileSync(path.join(home, 'cost.json'), 'utf8')).includeCoding, false);
    assert.ok(!(await recent()).some((r) => r.process === 'bg-coding-only'), 'and left out again');
    assert.equal((await uiWrite('PUT', '/api/glass/sources', { coding: 'yes' })).status, 400);
    await uiWrite('PUT', '/api/glass/sources', { coding: true });
    assert.equal('includeCoding' in JSON.parse(fs.readFileSync(path.join(home, 'cost.json'), 'utf8')), false, 'on is the default: no key');
  } finally {
    process.env.GLASS_CODING_TOKEN_DB = path.join(home, 'no-coding', 'token-usage.db');
    await uiWrite('PUT', '/api/glass/sources', { coding: true }); // forget the test DB
  }
});

test('the page\'s probes for what only coding serves are answered, not 404s', async () => {
  assert.deepEqual((await api('GET', '/api/llm/settings')).body, { settings: null });
  assert.deepEqual((await api('GET', '/api/observations?from=2026-10-01&to=2026-10-02&limit=200')).body, { data: [] });
  assert.deepEqual((await api('GET', '/api/digests?from=2026-10-01&to=2026-10-02')).body, { data: [] });
});

test("trials: a coding machine's model trials, read-only, from beside its token DB", async () => {
  assert.deepEqual((await api('GET', '/api/trials')).body, { trials: [] }, 'no coding install: none');
  const { initTokenDb, resolveTokenDbPath } = await import('../proxy/dist/token-usage.js');
  const { createTrial, appendTrialLine } = await import('../proxy/proxy-bridge/model-trials.mjs');
  const dir = path.join(home, 'trials-coding-data');
  initTokenDb(dir).db.close();
  const db = resolveTokenDbPath(dir);
  const t = createTrial(path.join(path.dirname(db), 'trials'), {
    process: 'consolidator-insight',
    incumbent: { provider: 'gh-copilot', complexity: 'medium', model: 'claude-sonnet-5' },
    candidate: { provider: 'gh-copilot', complexity: 'small', model: 'claude-haiku-5.5' },
  });
  appendTrialLine(path.join(path.dirname(db), 'trials'), t.id, { kind: 'sample', sampleId: 's1', incumbent: { content: 'a' }, candidate: { content: 'b' }, structure: { formatMatch: true } });
  process.env.GLASS_CODING_TOKEN_DB = db;
  try {
    const list = (await api('GET', '/api/trials')).body.trials;
    assert.equal(list.length, 1);
    assert.equal(list[0].process, 'consolidator-insight');
    assert.equal(list[0].summary.samples, 1);
    assert.equal(list[0].summary.verdict, 'pending');
    const one = (await api('GET', `/api/trials/${t.id}`)).body;
    assert.equal(one.samples[0].sampleId, 's1');
    assert.equal((await api('GET', '/api/trials/no-such-trial')).status, 404);
    assert.equal((await api('POST', '/api/trials', { process: 'x' })).status, 405, 'started in coding\'s dashboard, not here');
    assert.equal((await api('POST', `/api/trials/${t.id}/accept`, {})).status, 405);
  } finally {
    process.env.GLASS_CODING_TOKEN_DB = path.join(home, 'no-coding', 'token-usage.db');
  }
});

test("sources: VS Code's Copilot Chat is offered once read, and switching it off leaves its rows out of the usage reads", async () => {
  // The observers test above read one VS Code request into glass's DB.
  assert.deepEqual((await api('GET', '/api/glass/sources')).body.vscode, { found: true, included: true });
  const isVscode = (r) => r.agent === 'vscode';
  assert.ok((await recent()).some(isVscode));
  assert.equal((await api('PUT', '/api/glass/sources', { vscode: false })).status, 403, 'no x-glass-ui header');
  const off = await uiWrite('PUT', '/api/glass/sources', { vscode: false });
  assert.equal(off.status, 200);
  assert.deepEqual(off.body.vscode, { found: true, included: false });
  assert.equal(JSON.parse(fs.readFileSync(path.join(home, 'cost.json'), 'utf8')).includeVscode, false);
  assert.ok(!(await recent()).some(isVscode), 'left out');
  assert.equal((await uiWrite('PUT', '/api/glass/sources', { vscode: 'no' })).status, 400);
  assert.equal((await uiWrite('PUT', '/api/glass/sources', {})).status, 400);
  const on = await uiWrite('PUT', '/api/glass/sources', { vscode: true });
  assert.equal(on.body.vscode.included, true);
  assert.equal('includeVscode' in JSON.parse(fs.readFileSync(path.join(home, 'cost.json'), 'utf8')), false, 'on is the default: no key');
  assert.ok((await recent()).some(isVscode), 'and back');
});

test('offload: an easy intercepted copilot call is answered by the target; pi (left off) and a switch-off go upstream', async () => {
  const s = await open('copilot');
  const easy = { model: 'claude-haiku-4.5', messages: [{ role: 'user', content: 'capital of Portugal?' }] };
  const before = upSeen.length;
  const r = await intercepted({ host: 'copilot-api.acme.ghe.com', token: s.token, route: '/chat/completions', body: easy });
  assert.match(r.text, /from target/);
  assert.equal(upSeen.length, before, 'the Copilot API was not called');
  const t = offloadTarget.seen.at(-1);
  assert.equal(t.headers.authorization, 'Bearer target-secret');
  assert.equal(t.body.model, 'm-small');
  assert.deepEqual(t.body.chat_template_kwargs, { enable_thinking: false }, 'small set to thinking off');
  const [row] = await eventually(() => rowsFor(s.taskId), (rows) => rows.length === 1);
  assert.equal(row.provider, 'team-box');
  assert.equal(row.offloaded_from, 'github-copilot');

  const p = await open('pi');
  await intercepted({ host: 'api.githubcopilot.com', token: p.token, route: '/chat/completions', body: easy });
  assert.equal(upSeen.at(-1).headers.authorization, 'Bearer agent-own-login');

  // A `glass ab` trial measures the model its variant names, whatever offload is set to.
  const ab = { experiment: 'ab-20261224-080000-abcdef', variant: 'haiku', trial: 1 };
  const trial = await open('copilot', { ab });
  const seenBefore = offloadTarget.seen.length;
  await intercepted({ host: 'copilot-api.acme.ghe.com', token: trial.token, route: '/chat/completions', body: easy });
  assert.equal(offloadTarget.seen.length, seenBefore, 'a trial is never offloaded');
  await eventually(() => rowsFor(trial.taskId), (rows) => rows.length === 1);
  const mark = (await api('GET', '/api/routing?hours=1')).body.rows.find((x) => x.taskId === trial.taskId);
  assert.equal(mark?.outcome, 'experiment', 'and is listed as an A/B call');
  const dec = (await api('GET', '/api/token-usage/decisions?hours=1&verdict=experiment')).body;
  const decRow = dec.rows.find((x) => x.taskId === trial.taskId);
  assert.equal(decRow?.detail, 'haiku (trial 1)');
  assert.equal(decRow.trial.id, ab.experiment, 'its details name the experiment');
  assert.equal(decRow.trial.result, 'running');
  assert.deepEqual([decRow.trialCall.n, decRow.trialCall.of], [1, 1]);

  await uiWrite('PATCH', '/api/offload', { enabled: false });
  const n = offloadTarget.seen.length;
  await intercepted({ host: 'copilot-api.acme.ghe.com', token: s.token, route: '/chat/completions', body: easy });
  assert.equal(offloadTarget.seen.length, n, 'off applies to the next call, no restart');
  targetSrv.close();
});

test('routing history: the offloaded call above is a decision on /api/routing, with the provider it replaced', async () => {
  const h = (await api('GET', '/api/routing?hours=1')).body;
  assert.equal(h.available, true);
  const off = h.rows.find((r) => r.outcome === 'offloaded' && r.provider === 'team-box');
  assert.ok(off, 'the offloaded copilot call is listed');
  assert.equal(off.from, 'github-copilot');
  assert.equal(off.model, 'm-small');
  assert.ok(off.upstream, 'names the endpoint it went to');
  assert.ok(h.counts.offloaded >= 1);
  assert.equal(off.target, 'local');
  assert.equal(off.fallback, false);
  assert.equal(off.cacheReported, false, 'the target\'s usage carried no cached_tokens');
  assert.equal(off.cachedTokens, null);
  const s = (await api('GET', '/api/routing/stats?hours=1')).body;
  assert.ok(s.requests.local >= 1);
  assert.equal(s.fallback.events, 0);
});

test('usage views: coding\'s name for the offload target\'s endpoint reads as the target, so one server is one account', async () => {
  // coding's router calls the same endpoint by its own provider id; glass by the
  // target's name. Both the summary (worker) and the row reads must fold them.
  const { initTokenDb, resolveTokenDbPath } = await import('../proxy/dist/token-usage.js');
  const { url } = (await api('GET', '/api/offload')).body.config.target;
  const host = new URL(url).host;
  const dir = path.join(home, 'alias-coding-data');
  const c = initTokenDb(dir);
  c.db.prepare(`INSERT INTO token_usage (id, timestamp, provider, model, process, input_tokens, total_tokens, user_hash, task_id, upstream)
    VALUES (1, ?, 'site-box', 'm-small', 'bg-site-offload', 7, 7, 'abc123', '', ?)`).run(new Date().toISOString(), host);
  c.db.close();
  process.env.GLASS_CODING_TOKEN_DB = resolveTokenDbPath(dir);
  try {
    await uiWrite('PUT', '/api/glass/sources', { coding: true });
    const row = (await recent()).find((r) => r.process === 'bg-site-offload');
    assert.equal(row?.provider, 'team-box', 'Recent Calls: coding\'s row under the target\'s id');
    const s = (await api('GET', '/api/token-usage/summary?hours=1&scope=both')).body;
    const ids = s.by_provider.map((p) => p.provider);
    assert.ok(ids.includes('team-box'), 'summary: the target\'s id');
    assert.ok(!ids.includes('site-box'), 'summary: no second account for the same server');
  } finally {
    process.env.GLASS_CODING_TOKEN_DB = path.join(home, 'no-coding', 'token-usage.db');
    await uiWrite('PUT', '/api/glass/sources', { coding: true }); // forget the test DB
  }
});

test('cluster: hidden without cluster.json; with it, nodes read over HTTP, each key only to its own service and never in the answer', async () => {
  assert.deepEqual((await api('GET', '/api/cluster')).body, { configured: false });
  assert.deepEqual((await api('GET', '/api/cluster?peek=1')).body, { configured: false });
  const seen = [];
  const gw = http.createServer((req, res) => {
    seen.push({ url: req.url, auth: req.headers.authorization || '' });
    res.writeHead(200, { 'content-type': 'application/json' });
    if (req.url === '/health') return res.end(JSON.stringify({ status: 'ok', backends: { 'http://127.0.0.1:1': true } }));
    if (req.url === '/v1/models') return res.end(JSON.stringify({ data: [{ id: 'm-small' }] }));
    return res.end('{}');
  });
  await new Promise((r) => gw.listen(0, '127.0.0.1', r));
  // The node's status service, on its own port with its own key.
  const st = http.createServer((req, res) => {
    seen.push({ url: req.url, auth: req.headers.authorization || '' });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ node: 'node1', gpus: [{ index: 0, util_pct: 40, mem_used_mib: 1, mem_total_mib: 2 }], jobs: [], endpoints: [] }));
  });
  await new Promise((r) => st.listen(0, '127.0.0.1', r));
  const statusPort = st.address().port;
  const envFile = path.join(home, '.env');
  let envBefore = '';
  try { envBefore = fs.readFileSync(envFile, 'utf8'); } catch { /* none yet */ }
  try {
    fs.writeFileSync(path.join(home, 'cluster.json'), JSON.stringify({ nodes: [{ name: 'node1', host: '127.0.0.1' }], gatewayPort: gw.address().port, statusPort }));
    fs.writeFileSync(envFile, `${envBefore}CLUSTER_OPS_KEY=cluster-fixture-token\nCLUSTER_MON_KEY=status-fixture-token\n`, { mode: 0o600 });
    fs.chmodSync(envFile, 0o600);
    assert.deepEqual((await api('GET', '/api/cluster?peek=1')).body, { configured: true });
    assert.equal(seen.length, 0, 'peek polls nothing');
    const { status, body } = await api('GET', '/api/cluster');
    assert.equal(status, 200);
    assert.equal(body.configured, true);
    assert.equal(body.summary.up, 1);
    const [n] = body.nodes;
    assert.equal(n.gateway.healthy, true);
    assert.deepEqual(n.models.ids, ['m-small']);
    assert.equal(n.status.state, 'ok');
    assert.equal(n.status.gpus[0].utilPct, 40);
    assert.equal(seen.find((x) => x.url === '/health').auth, '');
    assert.equal(seen.find((x) => x.url === '/v1/models').auth, 'Bearer cluster-fixture-token');
    assert.equal(seen.find((x) => x.url === '/status').auth, 'Bearer status-fixture-token');
    assert.equal(JSON.stringify(body).includes('cluster-fixture-token'), false);
    assert.equal(JSON.stringify(body).includes('status-fixture-token'), false);
    assert.equal((await api('POST', '/api/cluster', {})).status, 405);
  } finally {
    fs.rmSync(path.join(home, 'cluster.json'), { force: true });
    fs.writeFileSync(envFile, envBefore, { mode: 0o600 });
    await new Promise((r) => gw.close(r));
    await new Promise((r) => st.close(r));
  }
  assert.deepEqual((await api('GET', '/api/cluster')).body, { configured: false }, 'removing the file hides it again');
});

test('offload endpoint on a private address goes direct; a public one takes the egress proxy', async () => {
  const { isPrivateHost } = await import('../lib/glass/daemon.mjs');
  for (const h of ['localhost', '127.0.0.1', '10.1.2.3', '172.20.0.1', '192.168.1.5', 'gpu-box', 'box.local', '[::1]']) assert.equal(isPrivateHost(h), true, h);
  for (const h of ['8.8.8.8', '172.32.0.1', 'api.example.com']) assert.equal(isPrivateHost(h), false, h);
});

async function ownDaemon(dir) {
  return startDaemon({ home: dir, port: 0, fetch: stubFetch, log: () => {}, network: stubNetwork, gh: stubGh, vscodeUserDirs: [] });
}
const deadPid = () => spawnSync(process.execPath, ['-e', '0']).pid;
// A proxy credential no session of this daemon was issued (an earlier daemon's).
const STALE = 'stale';

test('a session credential the daemon does not know is never guessed, even with one live session', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'glass-stale-'));
  const main = daemon;
  daemon = await ownDaemon(dir);
  try {
    const s = await open('copilot', { pid: process.pid });
    await intercepted({ host: 'api.githubcopilot.com', token: STALE, route: '/chat/completions', body: { model: 'gpt-5.6-sol', messages: msgs } });
    await intercepted({ host: 'api.githubcopilot.com', token: s.token, route: '/chat/completions', body: { model: 'gpt-5.6-sol', messages: msgs } });
    await settle();
    const rows = await recent();
    assert.equal(rows.filter((r) => r.task_id === s.taskId).length, 1, 'only its own call');
    assert.equal(rows.filter((r) => r.agent === 'unknown' && !r.task_id).length, 1, 'the stale credential\'s call stays unbound');
  } finally {
    await daemon.close();
    daemon = main;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a newer release is named on /health and installed only from the UI', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'glass-update-'));
  const main = daemon;
  const launched = [];
  const gh = async (args) => (args[0] === 'release' ? { ok: true, stdout: 'v99.0.0\n' } : stubGh(args));
  const launchUpdate = ({ logFile, env, onExit }) => { launched.push(env); fs.writeFileSync(logFile, 'installed glass 99.0.0\n'); onExit(0); };
  try {
    daemon = await startDaemon({ home: dir, port: 0, fetch: stubFetch, log: () => {}, network: stubNetwork, gh, launchUpdate, vscodeUserDirs: [] });
    const v = await eventually(() => api('GET', '/api/glass/update'), (r) => r.body.available);
    assert.equal(v.body.available, '99.0.0');
    assert.equal((await api('GET', '/health')).body.update, '99.0.0');
    assert.equal((await api('POST', '/api/glass/update', {})).status, 403, 'no x-glass-ui header');
    assert.equal((await uiWrite('POST', '/api/glass/update', {}, { origin: 'https://evil.example' })).status, 403);
    assert.equal(launched.length, 0);
    const r = await uiWrite('POST', '/api/glass/update', {});
    assert.equal(r.status, 202);
    assert.equal(launched.length, 1);
    assert.equal(launched[0].GLASS_PORT, new URL(daemon.url).port, 'the update replaces this daemon, not the default port');
    assert.equal(launched[0].GLASS_HOME, dir);
    assert.equal(r.body.install.exit, 0);
    assert.match(r.body.install.output, /installed glass 99\.0\.0/);
  } finally {
    await daemon.close();
    daemon = main;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a daemon restart re-adopts sessions whose agent still runs, and closes the ended ones', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'glass-adopt-'));
  const main = daemon;
  try {
    daemon = await ownDaemon(dir);
    const live = await open('opencode', { pid: process.pid });
    const gone = await open('pi', { pid: deadPid() });
    const file = path.join(dir, 'run', 'sessions.json');
    if (process.platform !== 'win32') assert.equal((fs.statSync(file).mode & 0o777).toString(8), '600', 'the session credentials are owner-only');
    await daemon.close();
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).map((x) => x.taskId), [live.taskId], 'a stopping daemon keeps the running session');
    assert.ok(fs.existsSync(path.join(dir, 'data', 'measurements', `${gone.taskId}.json`)), 'the ended one is archived');
    // A stored task id names the span file: one that is not a sanitized id is not re-adopted (CWE-22).
    const kept = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(file, JSON.stringify([...kept, { ...kept[0], token: `${kept[0].token}x`, taskId: '../../escape' }]));

    daemon = await ownDaemon(dir);
    assert.deepEqual((await api('GET', '/sessions')).body.sessions.map((x) => x.taskId), [live.taskId], 'the tampered entry is skipped');
    await intercepted({ host: 'api.githubcopilot.com', token: live.token, route: '/chat/completions', body: { model: 'gpt-5.6-sol', messages: msgs } });
    await settle();
    assert.equal((await rowsFor(live.taskId)).length, 1, 'the same credential is still its session');
    assert.equal((await api('GET', `/api/statusline?task_id=${live.taskId}`)).status, 200, 'its status line keeps working');
  } finally {
    await daemon.close();
    daemon = main;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('closing a session archives its span', async () => {
  const s = await open('copilot');
  const closed = await api('DELETE', `/sessions/${encodeURIComponent(s.token)}`);
  assert.equal(closed.status, 200);
  assert.equal(closed.body.task_id, s.taskId);
  assert.equal(closed.body.adapters, 'skipped (intercepted)', 'intercepted calls are all on the wire');
  const file = path.join(home, 'data', 'measurements', `${s.taskId}.json`);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).meta.source, 'glass');
  assert.equal((await api('DELETE', `/sessions/${encodeURIComponent(s.token)}`)).status, 404);
  // --no-intercept opencode with github-copilot relayed: its adapter would re-add the relayed calls.
  const oc = await open('opencode', { intercept: false, relays: { 'github-copilot': 'https://copilot-api.ghe.example.com' } });
  assert.equal((await api('DELETE', `/sessions/${encodeURIComponent(oc.token)}`)).body.adapters, 'skipped (github-copilot relayed)');
});

test('UI reads: sessions as runs (live + closed), a session\'s timeline and context turns', async () => {
  const s = await open('copilot');
  await intercepted({ host: 'copilot-api.acme.ghe.com', token: s.token, route: '/v1/messages', body: { model: 'claude-sonnet-5.5', max_tokens: 8, messages: msgs } });
  await settle();
  let run = (await api('GET', '/api/experiments/runs')).body.rows.find((r) => r.task_id === s.taskId);
  assert.equal(run.ended_at, null, 'a live session is a run without an end');
  assert.equal(run.canonical_agent, 'copilot');
  assert.equal(run.project, 'glass');
  assert.equal(run.outcome.calls, 1);
  assert.equal(run.outcome.inputTokens, 33);
  assert.ok(run.canonical_model, 'dominant model of the session');
  await api('DELETE', `/sessions/${encodeURIComponent(s.token)}`);
  run = (await api('GET', '/api/experiments/runs')).body.rows.find((r) => r.task_id === s.taskId);
  assert.ok(run.ended_at, 'closed: read back from the archived span');
  assert.equal(run.outcome.calls, 1);
  const tl = (await api('GET', `/api/experiments/runs/${s.taskId}/timeline`)).body;
  assert.equal(tl.timeline.length, 1);
  assert.equal(tl.timeline[0].input_tokens, 33);
  const runTurns = await eventually(async () => (await api('GET', `/api/experiments/runs/${s.taskId}/context-turns`)).body.contextTurns, (t) => t.length >= 1);
  assert.equal(runTurns.length, 1);
  assert.deepEqual((await api('GET', '/api/experiments/runs/no-such-task/context-turns')).body, { contextTurns: [] });
  assert.equal((await api('GET', '/api/experiments/runs/..%2F..%2Fetc/timeline')).status, 400);
});

test('status line: facts of a live session — tokens, the last turn against the model window', async () => {
  const s = await open('copilot');
  assert.equal((await api('GET', `/api/statusline?task_id=${s.taskId}`)).body.ctx, null, 'no turn yet');
  await intercepted({ host: 'copilot-api.acme.ghe.com', token: s.token, route: '/v1/messages', body: { model: 'claude-sonnet-5.5', max_tokens: 8, messages: msgs } });
  // The turn's context record is written after the response: poll for it.
  const d = await eventually(async () => (await api('GET', `/api/statusline?task_id=${s.taskId}`)).body, (b) => b.ctx != null);
  assert.equal(d.agent, 'copilot');
  assert.equal(d.tokens.calls, 1);
  assert.equal(d.tokens.prompt, d.tokens.input + d.tokens.cache_read + d.tokens.cache_write);
  assert.equal(d.ctx.turns, 1);
  assert.equal(d.ctx.used, d.tokens.prompt, 'one turn: the gauge is that turn\'s prompt');
  assert.ok(d.ctx.window > 0 && d.ctx.pct > 0);
  assert.equal(d.egress, 'direct');
  assert.equal(d.network.location, 'vpn', 'the network monitor\'s facts');
  assert.ok(d.ca_path.endsWith('.pem'));
  assert.equal((await api('GET', '/api/statusline')).body.task_id, s.taskId, 'no task: the newest live session');
  const page = await fetch(`${daemon.url}/report/net?task=${encodeURIComponent(s.taskId)}`);
  assert.match(page.headers.get('content-type'), /text\/html/);
  assert.match(await page.text(), new RegExp(`<pre>[^]*session ${s.taskId}[^]*egress \\(glass daemon\\)`), 'the network report, as a page');
  await api('DELETE', `/sessions/${encodeURIComponent(s.token)}`);
  assert.equal((await api('GET', `/api/statusline?task_id=${s.taskId}`)).status, 404, 'closed sessions have no status line');
});

test('egress proxy follows the newest session\'s shell, not the shell that started the daemon', async () => {
  const egressOf = async (s) => (await api('GET', `/api/statusline?task_id=${s.taskId}`)).body.egress;
  const home = await open('claude', { proxyEnv: {} });
  assert.equal(await egressOf(home), 'direct', 'started at home: direct');
  const vpn = await open('claude', { proxyEnv: { HTTPS_PROXY: 'http://127.0.0.1:3999', NO_PROXY: 'localhost' } });
  assert.equal(await egressOf(vpn), 'proxy', 'a session from a VPN shell moves the daemon onto its proxy');
  const old = await open('claude');
  assert.equal(await egressOf(old), 'proxy', 'a client that sends no proxy settings changes nothing');
  const own = await open('claude', { proxyEnv: { HTTPS_PROXY: `http://127.0.0.1:${daemon.port}` } });
  assert.equal(await egressOf(own), 'direct', 'a proxy pointing back at glass is never adopted as egress');
  for (const s of [home, vpn, old, own]) await api('DELETE', `/sessions/${encodeURIComponent(s.token)}`);
});

test('egress follows a network change after the session\'s shell was opened (2026-10-24)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'glass-netchange-'));
  const main = daemon;
  const listeners = [];
  let facts = { location: 'unknown' };
  const network = { ...stubNetwork, facts: () => facts, subscribe: (fn) => listeners.push(fn) };
  const lines = [];
  const probed = (f) => { facts = { ...f, last_probe_end: new Date().toISOString() }; for (const fn of listeners) fn(facts); };
  try {
    daemon = await startDaemon({ home: dir, port: 0, fetch: stubFetch, log: (l) => lines.push(l), network, gh: stubGh, vscodeUserDirs: [] });
    const egressOf = async (s) => (await api('GET', `/api/statusline?task_id=${s.taskId}`)).body.egress_url || 'direct';
    const vpnShell = await open('opencode', { pid: process.pid, proxyEnv: { HTTPS_PROXY: 'http://127.0.0.1:3128' } });
    assert.equal(await egressOf(vpnShell), 'http://127.0.0.1:3128', 'no probe yet: the shell\'s proxy');
    probed({ location: 'open', proxy_running: true, proxy_functional: false });
    assert.equal(await egressOf(vpnShell), 'direct', 'home, :3128 refuses: direct');
    assert.ok(lines.some((l) => /egress proxy http:\/\/127\.0\.0\.1:3128 → direct \(open internet/.test(l)), 'the switch is logged with its reason');
    probed({ location: 'vpn', proxy_running: true, proxy_functional: true });
    assert.equal(await egressOf(vpnShell), 'http://127.0.0.1:3128', 'back on VPN: the shell\'s proxy again');
    const homeShell = await open('claude', { pid: process.pid, proxyEnv: {} });
    assert.equal(await egressOf(homeShell), 'http://127.0.0.1:3128', 'a home shell on VPN: the local proxy, not blocked direct egress');
    probed({ location: 'open', proxy_running: true, proxy_functional: true });
    assert.equal(await egressOf(homeShell), 'direct', 'home again: the home shell\'s direct');
    const other = await open('claude', { pid: process.pid, proxyEnv: { HTTPS_PROXY: 'http://proxy.example:8080' } });
    probed({ location: 'open', proxy_running: false, proxy_functional: false });
    assert.equal(await egressOf(other), 'http://proxy.example:8080', 'a proxy that is not the local one is the shell\'s business');
  } finally {
    await daemon.close();
    daemon = main;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('UI static: page, assets, client routes; no escape from the UI dir', async () => {
  const { createUiApi } = await import('../lib/glass/ui-api.mjs');
  const uiDir = fs.mkdtempSync(path.join(os.tmpdir(), 'glass-ui-'));
  fs.mkdirSync(path.join(uiDir, 'assets'));
  fs.writeFileSync(path.join(uiDir, 'index.html'), '<div id="root"></div>');
  fs.writeFileSync(path.join(uiDir, 'assets', 'a.js'), 'x');
  const handle = createUiApi({ uiDir, dataDir: uiDir, tokenDb: () => null, dbPath: '', measurement: {}, liveSessions: () => [] });
  const srv = http.createServer(async (req, res) => { if (!(await handle(req, res))) { res.writeHead(404); res.end(); } });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    const page = await fetch(`${base}/`);
    assert.equal(page.headers.get('content-type'), 'text/html; charset=utf-8');
    assert.match(await page.text(), /root/);
    const js = await fetch(`${base}/assets/a.js`);
    assert.match(js.headers.get('content-type'), /javascript/);
    assert.match(js.headers.get('cache-control'), /immutable/);
    assert.match(await (await fetch(`${base}/sessions`)).text(), /root/, 'a client route gets the page');
    assert.equal((await fetch(`${base}/assets/missing.js`)).status, 404);
    // Raw paths: fetch() would normalise the dots away before they reach the server.
    const raw = (p) => new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port: srv.address().port, path: p }, (r) => {
        let body = '';
        r.on('data', (d) => { body += d; });
        r.on('end', () => resolve({ status: r.statusCode, body }));
      }).on('error', reject);
    });
    fs.writeFileSync(path.join(path.dirname(uiDir), 'glass-ui-secret.txt'), 'SECRET');
    for (const p of ['/../glass-ui-secret.txt', '/%2e%2e/glass-ui-secret.txt', '/assets/..%2f..%2fglass-ui-secret.txt']) {
      const r = await raw(p);
      assert.ok(!r.body.includes('SECRET'), `${p} escaped the UI dir`);
    }
    fs.rmSync(path.join(path.dirname(uiDir), 'glass-ui-secret.txt'), { force: true });
    assert.deepEqual(await (await fetch(`${base}/api/experiments/runs`)).json(), { rows: [] });
  } finally {
    await new Promise((r) => srv.close(r));
    fs.rmSync(uiDir, { recursive: true, force: true });
  }
});

test('glass ui: one opener chain per platform, no shell', async () => {
  const { openers } = await import('../lib/glass/open-url.mjs');
  const u = 'http://127.0.0.1:12445/?a=1&b=2';
  assert.deepEqual(openers(u, 'darwin', false), [['open', [u]]]);
  assert.deepEqual(openers(u, 'win32', false)[0], ['cmd', ['/c', 'start', '""', 'http://127.0.0.1:12445/?a=1^&b=2']]);
  assert.equal(openers(u, 'linux', true, {})[0][0], 'wslview');
  // WSL: $BROWSER first (shell-escaped spaces undone), cmd.exe also by absolute path.
  const chrome = '/mnt/c/Program Files/Google/Chrome/Application/chrome.exe';
  const wsl = openers(u, 'linux', true, { BROWSER: '/mnt/c/Program\\ Files/Google/Chrome/Application/chrome.exe' });
  assert.deepEqual(wsl[0], [chrome, [u]]);
  assert.deepEqual(wsl.map(([c]) => c).slice(1), ['wslview', 'cmd.exe', '/mnt/c/Windows/System32/cmd.exe']);
  assert.equal(openers(u, 'linux', false, {})[0][0], 'xdg-open');
  // BROWSER=edge names the browser everywhere: Windows `start msedge`, WSL the same
  // through cmd.exe (a path in BROWSER is still run as given), Linux its launcher.
  assert.deepEqual(openers(u, 'win32', false, { BROWSER: 'edge' }).map(([, a]) => a[3]), ['msedge', 'http://127.0.0.1:12445/?a=1^&b=2']);
  assert.deepEqual(openers(u, 'linux', true, { BROWSER: 'Edge' }).slice(0, 2),
    [['cmd.exe', ['/c', 'start', '""', 'msedge', 'http://127.0.0.1:12445/?a=1^&b=2']], ['/mnt/c/Windows/System32/cmd.exe', ['/c', 'start', '""', 'msedge', 'http://127.0.0.1:12445/?a=1^&b=2']]]);
  assert.deepEqual(openers(u, 'linux', true, { BROWSER: '/mnt/c/x/msedge.exe' })[0], ['/mnt/c/x/msedge.exe', [u]]);
  assert.deepEqual(openers(u, 'linux', false, { BROWSER: 'edge' }).map(([c]) => c).slice(0, 3), ['microsoft-edge', 'microsoft-edge-stable', 'xdg-open']);
  assert.equal(openers(u, 'win32', false, { BROWSER: 'firefox' }).length, 1, 'an unknown name leaves the system default');
  // macOS: coding's tab reuse (lib/statusline/browser-tab.mjs), keyed on the given prefix.
  const { openUrl } = await import('../lib/glass/open-url.mjs');
  const seen = [];
  assert.equal(await openUrl('http://127.0.0.1:12445/#/sessions?task=t', 'http://127.0.0.1:12445/', {
    platform: 'darwin', focusTab: (url, prefix) => { seen.push([url, prefix]); return 'reused idx=1 active=1 wins=1'; },
  }), true);
  assert.deepEqual(seen, [['http://127.0.0.1:12445/#/sessions?task=t', 'http://127.0.0.1:12445/']]);
});

test('glass ui: config.json\'s browser wins over BROWSER, and reaches the tab reuse', async () => {
  const { browserEnv, configuredBrowser, openUrl } = await import('../lib/glass/open-url.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'glass-browser-'));
  const file = path.join(dir, 'config.json');
  assert.equal(configuredBrowser(file), undefined, 'no file');
  fs.writeFileSync(file, '{"updateCheck":false}');
  assert.equal(configuredBrowser(file), undefined);
  fs.writeFileSync(file, '{"browser":"edge"}');
  assert.equal(configuredBrowser(file), 'edge');
  assert.equal(browserEnv({ BROWSER: 'chrome', X: '1' }, configuredBrowser(file)).BROWSER, 'edge');
  assert.equal(browserEnv({ BROWSER: 'chrome' }, null).BROWSER, 'chrome', 'no choice (null; undefined would read the real ~/.glass/config.json)');
  const seen = [];
  await openUrl('http://127.0.0.1:12445/', 'http://127.0.0.1:12445/', {
    platform: 'darwin', env: { BROWSER: 'edge' }, focusTab: (url, prefix, o) => { seen.push(o.env.BROWSER); return 'reused'; },
  });
  assert.deepEqual(seen, ['edge']);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('CLI: glass browser shows, sets and clears the choice, keeping the other keys', async () => {
  const cliHome = fs.mkdtempSync(path.join(os.tmpdir(), 'glass-cli-browser-'));
  const file = path.join(cliHome, 'config.json');
  const env = { GLASS_HOME: cliHome, BROWSER: '' };
  assert.match((await runCli(['browser'], env)).stdout, /browser: default/);
  fs.writeFileSync(file, '{"updateCheck":false}');
  const set = await runCli(['browser', 'Edge'], env);
  assert.equal(set.code, 0, set.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { updateCheck: false, browser: 'edge' });
  assert.match((await runCli(['browser'], { ...env, BROWSER: 'chrome' })).stdout, /browser: edge \(glass browser\)/);
  const bad = await runCli(['browser', 'firefox'], env);
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /edge, chrome or default/);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).browser, 'edge', 'a refused value changes nothing');
  await runCli(['browser', 'default'], env);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { updateCheck: false });
  fs.writeFileSync(file, '{oops');
  const broken = await runCli(['browser', 'edge'], env);
  assert.equal(broken.code, 1);
  assert.equal(fs.readFileSync(file, 'utf8'), '{oops', 'a broken config is not overwritten');
  fs.rmSync(cliHome, { recursive: true, force: true });
});

test('an idle daemon exits by itself', async () => {
  const idleHome = fs.mkdtempSync(path.join(os.tmpdir(), 'glass-idle-'));
  const d = await startDaemon({ home: idleHome, port: 0, fetch: stubFetch, idleMs: 100, tickMs: 25, log: () => {}, network: stubNetwork, gh: stubGh, vscodeUserDirs: [] });
  assert.ok(fs.existsSync(path.join(idleHome, 'daemon.json')));
  await d.closed;
  assert.equal(fs.existsSync(path.join(idleHome, 'daemon.json')), false, 'lock removed on exit');
  fs.rmSync(idleHome, { recursive: true, force: true });
});

test('pi settings: proxy-auto gets its compaction reserve once; a reserve the user set, and the rest of the file, stay', async () => {
  const { ensurePiCompaction, PI_PROXY_AUTO_KEY, PI_PROXY_AUTO_RESERVE_TOKENS } = await import('../lib/glass/pi-settings.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'glass-pi-'));
  const env = { PI_CODING_AGENT_DIR: dir };
  const file = path.join(dir, 'settings.json');
  const read = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  // no file yet: created with just the reserve
  assert.equal(ensurePiCompaction({ env }).written, true);
  assert.deepEqual(read(), { compaction: { modelOverrides: { [PI_PROXY_AUTO_KEY]: { reserveTokens: PI_PROXY_AUTO_RESERVE_TOKENS } } } });
  assert.equal(ensurePiCompaction({ env }).reason, 'already set', 'a second run writes nothing');
  // the user's own settings: kept, other models' overrides untouched
  fs.writeFileSync(file, JSON.stringify({ theme: 'dark', compaction: { enabled: true, modelOverrides: { 'x/y': { reserveTokens: 1 } } } }));
  assert.equal(ensurePiCompaction({ env }).written, true);
  assert.deepEqual(read(), { theme: 'dark', compaction: { enabled: true, modelOverrides: { 'x/y': { reserveTokens: 1 }, [PI_PROXY_AUTO_KEY]: { reserveTokens: PI_PROXY_AUTO_RESERVE_TOKENS } } } });
  // a reserve the user set for proxy-auto is theirs
  fs.writeFileSync(file, JSON.stringify({ compaction: { modelOverrides: { [PI_PROXY_AUTO_KEY]: { reserveTokens: 50000 } } } }));
  assert.equal(ensurePiCompaction({ env }).written, false);
  assert.equal(read().compaction.modelOverrides[PI_PROXY_AUTO_KEY].reserveTokens, 50000);
  // a file pi could not read either: left byte for byte
  fs.writeFileSync(file, '{ not json');
  assert.equal(ensurePiCompaction({ env }).written, false);
  assert.equal(fs.readFileSync(file, 'utf8'), '{ not json');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('pi settings: uninstall takes out exactly what glass wrote, and nothing the user changed', async () => {
  const { ensurePiCompaction, removePiCompaction, PI_PROXY_AUTO_KEY } = await import('../lib/glass/pi-settings.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'glass-pi-undo-'));
  const glassHome = path.join(root, '.glass');
  // a machine without pi config: file and directories created, then all removed
  const fresh = { PI_CODING_AGENT_DIR: path.join(root, 'fresh', '.pi', 'agent') };
  assert.equal(ensurePiCompaction({ env: fresh, glassHome }).written, true);
  assert.deepEqual(removePiCompaction({ glassHome }).map((r) => r.result), ['removed']);
  assert.deepEqual(fs.readdirSync(root), ['.glass'], 'every directory glass created is gone');
  // the user's own file: only the entry comes out, the rest stays byte-identical in content
  const userDir = path.join(root, 'user');
  fs.mkdirSync(userDir);
  const file = path.join(userDir, 'settings.json');
  fs.writeFileSync(file, JSON.stringify({ theme: 'dark', compaction: { enabled: true } }));
  fs.rmSync(glassHome, { recursive: true, force: true });
  assert.equal(ensurePiCompaction({ env: { PI_CODING_AGENT_DIR: userDir }, glassHome }).written, true);
  assert.deepEqual(removePiCompaction({ glassHome }).map((r) => r.result), ['entry removed']);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { theme: 'dark', compaction: { enabled: true } });
  // a reserve the user changed after glass wrote it is theirs
  fs.rmSync(glassHome, { recursive: true, force: true });
  ensurePiCompaction({ env: { PI_CODING_AGENT_DIR: userDir }, glassHome });
  const s = JSON.parse(fs.readFileSync(file, 'utf8'));
  s.compaction.modelOverrides[PI_PROXY_AUTO_KEY].reserveTokens = 64000;
  fs.writeFileSync(file, JSON.stringify(s));
  assert.deepEqual(removePiCompaction({ glassHome }).map((r) => r.result), ['changed since, left alone']);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).compaction.modelOverrides[PI_PROXY_AUTO_KEY].reserveTokens, 64000);
  // no receipt: nothing to undo
  assert.deepEqual(removePiCompaction({ glassHome: path.join(root, 'none') }), []);
  fs.rmSync(root, { recursive: true, force: true });
});

test('wiring: opencode relays plain-HTTP providers through OPENCODE_CONFIG_CONTENT, keeping what was there', () => {
  const prior = JSON.stringify({ model: 'rapid-proxy/x', provider: { 'rapid-proxy': { options: { headers: { 'x-project': 'p' } } } } });
  const cfg = JSON.parse(opencodeRelayContent(prior, ['rapid-proxy'], { port: 12445, token: 't/k' }));
  assert.equal(cfg.model, 'rapid-proxy/x');
  assert.deepEqual(cfg.provider['rapid-proxy'].options, { headers: { 'x-project': 'p' }, baseURL: 'http://127.0.0.1:12445/relay/t%2Fk/rapid-proxy' });
  const ca = path.join(home, 'ca', 'ca.pem');
  const { env, note } = sessionEnv('opencode', {}, { port: 12445, taskId: 'T', token: 'tok', caPath: ca, project: 'p', relays: { local: 'http://127.0.0.1:8081/v1' } });
  assert.equal(JSON.parse(env.OPENCODE_CONFIG_CONTENT).provider.local.options.baseURL, 'http://127.0.0.1:12445/relay/tok/local');
  assert.match(note, /relaying local/);
  assert.equal(sessionEnv('opencode', {}, { port: 12445, taskId: 'T', token: 'tok', caPath: ca, project: 'p' }).env.OPENCODE_CONFIG_CONTENT, undefined);
  const pi = sessionEnv('pi', {}, { port: 12445, taskId: 'T', token: 'tok', caPath: ca, project: 'p', relays: { local: 'http://x' } });
  assert.equal(pi.env.OPENCODE_CONFIG_CONTENT, undefined);
  assert.deepEqual(JSON.parse(pi.env.GLASS_PI_RELAYS), { local: 'http://127.0.0.1:12445/relay/tok/local' }, 'pi\'s relays reach its extension');
  assert.match(pi.note, /relaying local/);
  assert.equal(sessionEnv('pi', {}, { port: 12445, taskId: 'T', token: 'tok', caPath: ca, project: 'p' }).env.GLASS_PI_RELAYS, undefined);
  const byok = { COPILOT_PROVIDER_BASE_URL: 'http://127.0.0.1:1063/v1', COPILOT_PROVIDER_TYPE: 'openai' };
  const cp = sessionEnv('copilot', byok, { port: 12445, taskId: 'T', token: 'tok', caPath: ca, project: 'p', relays: { 'copilot-byok': byok.COPILOT_PROVIDER_BASE_URL } });
  assert.equal(cp.env.COPILOT_PROVIDER_BASE_URL, 'http://127.0.0.1:12445/relay/tok/copilot-byok', 'copilot\'s BYOK provider points at the relay');
  assert.equal(cp.env.COPILOT_PROVIDER_TYPE, 'openai', 'the rest of the provider is the user\'s');
  assert.match(cp.note, /relaying copilot-byok/);
  assert.equal(sessionEnv('copilot', byok, { port: 12445, taskId: 'T', token: 'tok', caPath: ca, project: 'p' }).env.COPILOT_PROVIDER_BASE_URL, 'http://127.0.0.1:1063/v1', 'not relayed: left alone');
});

test('pi extension: each relay becomes the provider\'s base URL for the run; nothing outside glass pi', async () => {
  const { default: glassPiRelays } = await import('../lib/glass/pi-relay-extension.mjs');
  const seen = [];
  const pi = { registerProvider: (id, cfg) => seen.push([id, cfg]) };
  glassPiRelays(pi, { GLASS_PI_RELAYS: JSON.stringify({ 'rapid-proxy-pi': 'http://127.0.0.1:12445/relay/tok/rapid-proxy-pi' }) });
  assert.deepEqual(seen, [['rapid-proxy-pi', { baseUrl: 'http://127.0.0.1:12445/relay/tok/rapid-proxy-pi' }]]);
  glassPiRelays(pi, {});
  glassPiRelays(pi, { GLASS_PI_RELAYS: 'not json' });
  assert.equal(seen.length, 1);
});

test('wiring: claude keeps the user\'s keys and gateway; intercepted agents get the proxy + CA', () => {
  const ca = path.join(home, 'ca', 'ca.pem');
  const base = { ANTHROPIC_API_KEY: 'sk-x', ANTHROPIC_BASE_URL: 'https://gateway.corp/anthropic/', ANTHROPIC_CUSTOM_HEADERS: 'x-team: a\nx-task-id: old' };
  const c = sessionEnv('claude', base, { port: 12445, taskId: 'T1', token: 'tok', caPath: ca, project: 'glass' });
  assert.equal(c.env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:12445');
  assert.equal(c.env.ANTHROPIC_API_KEY, 'sk-x');
  assert.equal(c.env.ANTHROPIC_CUSTOM_HEADERS, 'x-team: a\nx-task-id: T1\nx-agent: claude\nx-project: glass\nx-glass-upstream: https://gateway.corp/anthropic');
  const nested = sessionEnv('claude', { ANTHROPIC_BASE_URL: 'http://127.0.0.1:12445' }, { port: 12445, taskId: 'T2', token: 't', caPath: ca, project: 'p' });
  assert.doesNotMatch(nested.env.ANTHROPIC_CUSTOM_HEADERS, /x-glass-upstream/);

  const userCa = path.join(home, 'user-ca.pem');
  fs.writeFileSync(userCa, '-----BEGIN CERTIFICATE-----\nUSER\n-----END CERTIFICATE-----\n');
  const p = sessionEnv('copilot', { NODE_EXTRA_CA_CERTS: userCa, NO_PROXY: '.corp' }, { port: 12445, taskId: 'T3', token: 'a/b', caPath: ca, project: 'p' });
  assert.equal(p.env.HTTPS_PROXY, 'http://glass:a%2Fb@127.0.0.1:12445');
  assert.equal(p.env.HTTP_PROXY, undefined, 'plain HTTP is left alone');
  assert.equal(p.env.NO_PROXY, '.corp');
  assert.match(fs.readFileSync(p.env.NODE_EXTRA_CA_CERTS, 'utf8'), /USER[\s\S]*BEGIN CERTIFICATE/);
  const off = sessionEnv('pi', {}, { port: 12445, taskId: 'T4', token: 't', caPath: ca, project: 'p', intercept: false });
  assert.equal(off.wired, false);
  assert.equal(off.env.HTTPS_PROXY, undefined);
  // --no-intercept: opencode's github-copilot relay needs no interception and stays on.
  const ocOff = sessionEnv('opencode', {}, { port: 12445, taskId: 'T5', token: 't', caPath: ca, project: 'p', intercept: false,
    relays: { 'github-copilot': 'https://copilot-api.ghe.example.com' } });
  assert.equal(ocOff.wired, true);
  assert.equal(ocOff.env.HTTPS_PROXY, undefined, 'nothing is intercepted');
  assert.equal(ocOff.env.NODE_EXTRA_CA_CERTS, undefined);
  assert.equal(JSON.parse(ocOff.env.OPENCODE_CONFIG_CONTENT).provider['github-copilot'].options.baseURL, 'http://127.0.0.1:12445/relay/t/github-copilot');
  assert.equal(sessionEnv('opencode', {}, { port: 12445, taskId: 'T6', token: 't', caPath: ca, project: 'p', intercept: false }).wired, false);
  assert.equal(withHeaders('', { a: '1', b: '' }), 'a: 1');
});

// A model of how Windows reads a command line built by cmdLine (https://qntm.org/cmd), so
// the escaping is checked on every platform. It does not replace a run on Windows.
// cmd.exe: %NAME% expands when NAME is set (on the command line, not in a batch file's
// re-read of %*); outside quotes ^ escapes the next character and & | < > end the
// command; every unescaped " toggles quoting. The program then splits its command line
// with the C runtime's rules: 2n backslashes + " → n backslashes and a toggle,
// 2n+1 → n backslashes and a literal ".
const WIN_ENV = { PATH: 'C:\\Windows' };
function cmdExe(line, { expand = true } = {}) {
  if (expand) line = line.replace(/%([^%]+)%/g, (m, name) => (name in WIN_ENV ? WIN_ENV[name] : m));
  let out = '';
  let quoted = false;
  const operators = [];
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"') { quoted = !quoted; out += c; continue; }
    if (!quoted && c === '^') { i++; if (i < line.length) out += line[i]; continue; }
    if (!quoted && '&|<>'.includes(c)) operators.push(c);
    out += c;
  }
  return { out, operators };
}
function crtArgv(line) {
  const argv = [];
  let cur = '';
  let inArg = false;
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '\\') {
      let n = 0;
      while (line[i] === '\\') { n++; i++; }
      if (line[i] === '"') { cur += '\\'.repeat(n >> 1); if (n % 2) cur += '"'; else quoted = !quoted; }
      else { cur += '\\'.repeat(n); i--; }
      inArg = true;
    } else if (line[i] === '"') { quoted = !quoted; inArg = true; }
    else if (!quoted && (line[i] === ' ' || line[i] === '\t')) { if (inArg) argv.push(cur); cur = ''; inArg = false; }
    else { cur += line[i]; inArg = true; }
  }
  if (inArg) argv.push(cur);
  return argv;
}
function windowsArgv(line, { batch }) {
  const first = cmdExe(line); // cmd.exe /d /s /c "<line>"
  const second = batch ? cmdExe(first.out, { expand: false }) : { out: first.out, operators: [] }; // the .cmd re-reads %*
  return { argv: crtArgv(second.out).slice(1), operators: [...first.operators, ...second.operators] };
}

const AWKWARD = ['plain', '', 'two words', 'a&b', 'a|b', 'a<b>c', '(x)', '50%', '%PATH%', 'say "hi"',
  'a "&calc&" b', 'C:\\dir\\', 'C:\\Users\\Jane Doe\\x', 'a\\"b', '^', '!x!', 'a;b,c', 'ü ä', '"', '\\\\server\\share'];

test('cmdLine: each argument reaches the Windows program unchanged and cmd.exe runs nothing else', () => {
  for (const [bin, batch] of [['agent.exe', false], ['agent.cmd', true]]) {
    for (const arg of AWKWARD) {
      const { argv, operators } = windowsArgv(cmdLine(bin, [arg]), { batch });
      assert.deepEqual(operators, [], `${bin} ${JSON.stringify(arg)}: cmd.exe saw an operator`);
      assert.deepEqual(argv, [arg], `${bin} ${JSON.stringify(arg)}`);
    }
    assert.deepEqual(windowsArgv(cmdLine(bin, AWKWARD), { batch }).argv, AWKWARD, `${bin}: argument boundaries`);
  }
  // a .cmd target gets a second level of ^, an .exe does not
  assert.equal(cmdArg('a&b'), '^"a^&b^"');
  assert.equal(cmdArg('a&b', { batch: true }), '^^^"a^^^&b^^^"');
  // the program path is escaped too: a space must not split it, & must not end it
  assert.equal(cmdLine('C:\\Program Files\\x&y\\agent.exe', []), 'C:\\Program^ Files\\x^&y\\agent.exe');
});

test('cmdLine on the real cmd.exe: node gets every argument unchanged, directly and through a .cmd shim', {
  skip: process.platform !== 'win32' && 'needs cmd.exe (runs in the Windows CI job)',
}, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'glass-cmdline-'));
  const echo = path.join(dir, 'echo-args.js');
  fs.writeFileSync(echo, 'process.stdout.write(JSON.stringify(process.argv.slice(2)))');
  const shim = path.join(dir, 'echo-args.cmd'); // the shape of an npm shim: node <script> %*
  fs.writeFileSync(shim, `@"${process.execPath}" "${echo}" %*\r\n`);
  for (const [bin, args] of [[process.execPath, [echo, ...AWKWARD]], [shim, AWKWARD]]) {
    const r = spawnSync(cmdLine(bin, args), { encoding: 'utf8', shell: true });
    assert.equal(r.status, 0, `${bin}: ${r.stderr}`);
    assert.deepEqual(JSON.parse(r.stdout), AWKWARD, bin);
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

test('isBatchFile resolves the program through PATH and PATHEXT like cmd.exe', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'glass-pathext-'));
  fs.writeFileSync(path.join(dir, 'shim.cmd'), '');
  fs.writeFileSync(path.join(dir, 'native.exe'), '');
  // lower case: Windows matches PATHEXT case-insensitively, Linux's file system does not
  const env = { PATH: dir, PATHEXT: '.exe;.cmd' };
  assert.equal(isBatchFile('shim', env), true);
  assert.equal(isBatchFile('native', env), false);
  assert.equal(isBatchFile('npm.cmd', env), true, 'an explicit extension decides');
  assert.equal(isBatchFile('C:\\tools\\claude.exe', env), false);
  assert.equal(isBatchFile('missing', env), true, 'not found: treated as an npm shim');
  fs.rmSync(dir, { recursive: true, force: true });
});

// ── the CLI, out of process ──────────────────────────────────────────────────

// A daemon left over from another glass version: /health and /stop only.
async function oldDaemon(sessions, glass = '0.0.1', { slowMs = 0 } = {}) {
  const seen = [];
  const srv = http.createServer(async (req, res) => {
    seen.push(req.url);
    if (slowMs) await new Promise((r) => setTimeout(r, slowMs));
    res.writeHead(200, { 'content-type': 'application/json' });
    if (req.url === '/stop') { res.end('{"stopping":true}'); setImmediate(() => { srv.close(); srv.closeAllConnections(); }); return; }
    res.end(JSON.stringify({ ok: true, glass, pid: 2 ** 22 + 7, port: srv.address().port, sessions }));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return { port: srv.address().port, seen, close: () => new Promise((r) => { srv.close(() => r()); srv.closeAllConnections(); }) };
}

test('version check: an older daemon with live sessions is joined, with one warning', async () => {
  const { daemonFor } = await import('../lib/glass/cli.mjs');
  const old = await oldDaemon(2);
  const warnings = [];
  const h = await daemonFor({ home, port: old.port, env: {}, version: '9.9.9', warn: (l) => warnings.push(l) });
  assert.equal(h.glass, '0.0.1');
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /running daemon is glass 0\.0\.1, this is 9\.9\.9 — it keeps serving its 2 live session/);
  assert.ok(!old.seen.includes('/stop'), 'a daemon with sessions is never stopped');
  await old.close();
});

test('version check: an older daemon without sessions is replaced by this version', { skip: process.platform === 'win32' && 'spawns a detached daemon' }, async () => {
  const { daemonFor } = await import('../lib/glass/cli.mjs');
  const { stopDaemon } = await import('../lib/glass/client.mjs');
  const cliHome = fs.mkdtempSync(path.join(os.tmpdir(), 'glass-ver-'));
  const old = await oldDaemon(0);
  const version = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
  const h = await daemonFor({ home: cliHome, port: old.port, env: { PATH: process.env.PATH, HOME: home }, version, warn: () => assert.fail('no warning') });
  assert.ok(old.seen.includes('/stop'));
  assert.equal(h?.glass, version);
  await stopDaemon(old.port, { waitMs: 10_000 });
  fs.rmSync(cliHome, { recursive: true, force: true });
});

test('version check: a daemon that keeps its sessions (0.1.6+) is replaced even with live ones', { skip: process.platform === 'win32' && 'spawns a detached daemon' }, async () => {
  const { daemonFor } = await import('../lib/glass/cli.mjs');
  const { stopDaemon } = await import('../lib/glass/client.mjs');
  const cliHome = fs.mkdtempSync(path.join(os.tmpdir(), 'glass-ver-'));
  const old = await oldDaemon(3, '0.1.6');
  const version = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
  const h = await daemonFor({ home: cliHome, port: old.port, env: { PATH: process.env.PATH, HOME: home }, version: '9.9.9', warn: () => assert.fail('no warning') });
  assert.ok(old.seen.includes('/stop'), 'its sessions survive the restart, so it is replaced');
  assert.equal(h?.glass, version);
  await stopDaemon(old.port, { waitMs: 10_000 });
  fs.rmSync(cliHome, { recursive: true, force: true });
});

test('glass update: an old daemon with live sessions is replaced and the new one started at once', { skip: process.platform === 'win32' && 'spawns a detached daemon' }, async () => {
  // Running agents send through the daemon; waiting for the next glass <agent>
  // left them without one after an update.
  const { replaceAfterUpdate } = await import('../lib/glass/cli.mjs');
  const { health, stopDaemon } = await import('../lib/glass/client.mjs');
  const cliHome = fs.mkdtempSync(path.join(os.tmpdir(), 'glass-upd-'));
  const old = await oldDaemon(3, '0.1.8');
  const version = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
  const said = [];
  const n = await replaceAfterUpdate({ latest: version, home: cliHome, port: old.port, env: { PATH: process.env.PATH, HOME: home }, say: (l) => said.push(l) });
  assert.ok(old.seen.includes('/stop'));
  assert.equal(n?.glass, version);
  assert.equal((await health(old.port))?.glass, version, 'the new daemon is up before glass update returns');
  assert.match(said[0], /replaced the glass 0\.1\.8 daemon .* its 3 live session/);
  await stopDaemon(old.port, { waitMs: 10_000 });
  fs.rmSync(cliHome, { recursive: true, force: true });
});

test('glass update: a daemon too busy to answer at once is still replaced; one of this version is left alone', { skip: process.platform === 'win32' && 'spawns a detached daemon' }, async () => {
  const { replaceStale } = await import('../lib/glass/cli.mjs');
  const { stopDaemon } = await import('../lib/glass/client.mjs');
  const cliHome = fs.mkdtempSync(path.join(os.tmpdir(), 'glass-busy-'));
  const version = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
  const old = await oldDaemon(3, '0.1.8', { slowMs: 3500 }); // longer than health's and stop's own patience
  const said = [];
  const o = { home: cliHome, port: old.port, env: { PATH: process.env.PATH, HOME: home }, say: (l) => said.push(l) };
  const n = await replaceStale(o);
  assert.ok(old.seen.includes('/stop'));
  assert.equal(n?.glass, version);
  assert.match(said[0], /replaced the glass 0\.1\.8 daemon .* its 3 live session/);
  assert.equal((await replaceStale(o)).pid, n.pid);
  assert.equal(said.length, 1);
  await stopDaemon(old.port, { waitMs: 10_000 });
  fs.rmSync(cliHome, { recursive: true, force: true });
});

test('ensureDaemon: its daemon losing the port to a session\'s is not "did not start"', async () => {
  // glass update --restart stops the old daemon; each live glass <agent> starts
  // one too (keepDaemon). The loser exits at once, before the winner answers.
  const { EventEmitter } = await import('node:events');
  const { ensureDaemon } = await import('../lib/glass/client.mjs');
  const winner = { ok: true, glass: '9.9.9', pid: 1, sessions: 3 };
  let polls = 0;
  const check = async () => (++polls > 3 ? winner : null);
  const start = () => { const c = new EventEmitter(); setImmediate(() => c.emit('exit', 1)); return c; };
  assert.deepEqual(await ensureDaemon({ port: 0, waitMs: 5000, check, start }), winner);

  // A child that exits with nothing answering costs the grace, not the whole wait.
  const t0 = Date.now();
  assert.equal(await ensureDaemon({ port: 0, waitMs: 5000, graceMs: 300, check: async () => null, start }), null);
  assert.ok(Date.now() - t0 < 2000, `gave up after ${Date.now() - t0} ms`);
});

test('glass update: an old daemon without sessions is only stopped', async () => {
  const { replaceAfterUpdate } = await import('../lib/glass/cli.mjs');
  const { health } = await import('../lib/glass/client.mjs');
  const old = await oldDaemon(0, '0.1.8');
  const said = [];
  assert.equal(await replaceAfterUpdate({ latest: '9.9.9', home, port: old.port, env: {}, say: (l) => said.push(l) }), null);
  assert.ok(old.seen.includes('/stop'));
  assert.equal(await health(old.port), null);
  assert.match(said[0], /next glass <agent> starts 9\.9\.9/);
});

test('CLI: a reader that goes away (glass status | head) ends glass quietly', async () => {
  const child = spawn(process.execPath, [BIN, 'status'], { env: { PATH: process.env.PATH, HOME: home, GLASS_PORT: String(await freePort()) } });
  child.stdout.destroy();
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d; });
  const code = await new Promise((r) => child.on('exit', r));
  assert.equal(code, 0, stderr);
  assert.doesNotMatch(stderr, /EPIPE/);
});

// No coding health coordinator, as on CI: on a machine that runs coding one
// answers on its default port and would hide output the CLI prints without it.
function runCli(args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, ...args], { env: { PATH: process.env.PATH, HOME: home, HEALTH_COORDINATOR_URL: 'http://127.0.0.1:9', ...env } });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('exit', (code) => resolve({ code, stdout, stderr }));
  });
}

// A stand-in agent: reports what it was given, and (as claude) makes one call.
function fakeAgent(dir) {
  const file = path.join(dir, 'fake-agent.mjs');
  fs.writeFileSync(file, `#!/usr/bin/env node
const base = process.env.ANTHROPIC_BASE_URL;
if (base && process.argv.includes('--call')) {
  const headers = { 'content-type': 'application/json', 'x-api-key': 'sk-user' };
  for (const l of (process.env.ANTHROPIC_CUSTOM_HEADERS || '').split('\\n')) { const i = l.indexOf(':'); if (i > 0) headers[l.slice(0, i).trim()] = l.slice(i + 1).trim(); }
  const r = await fetch(base + '/v1/messages', { method: 'POST', headers, body: JSON.stringify({ model: 'claude-sonnet-5', max_tokens: 8, messages: [{ role: 'user', content: 'ping' }] }) });
  await r.text();
}
process.stdout.write(JSON.stringify({ base: base || null, task: process.env.GLASS_TASK_ID || null, args: process.argv.slice(2), pid: process.pid }) + '\\n');
`);
  fs.chmodSync(file, 0o755);
  return file;
}

const freePort = () => new Promise((r) => { const s = http.createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => r(port)); }); });

test('CLI: a measured claude run through a lazily started daemon, then status and stop', { skip: process.platform === 'win32' && 'POSIX stand-in agent' }, async () => {
  const cliHome = fs.mkdtempSync(path.join(os.tmpdir(), 'glass-cli-'));
  const port = await freePort();
  const env = { GLASS_HOME: cliHome, GLASS_PORT: String(port), GLASS_CLAUDE_BIN: fakeAgent(cliHome), ANTHROPIC_BASE_URL: `http://127.0.0.1:${upPort}` };
  const run = await runCli(['claude', '--call', 'two words'], env);
  assert.equal(run.code, 0, run.stderr);
  const seen = JSON.parse(run.stdout.trim().split('\n').pop());
  assert.equal(seen.base, `http://127.0.0.1:${port}`);
  assert.match(seen.task, /^glass-claude-/);
  // No terminal → no tmux: claude gets glass as its own statusLine, for this run only.
  assert.equal(seen.args[0], '--settings');
  assert.deepEqual(seen.args.slice(2), ['--call', 'two words']);
  assert.equal(fs.existsSync(seen.args[1]), false, 'the settings file is removed after the run');
  const plain = await runCli(['claude', '--call', 'x'], { ...env, GLASS_NO_STATUSLINE: '1' });
  assert.deepEqual(JSON.parse(plain.stdout.trim().split('\n').pop()).args, ['--call', 'x']);
  const status = await runCli(['status'], env);
  assert.match(status.stdout, /glass daemon: running/);
  assert.match(status.stdout, new RegExp(seen.task));
  const stop = await runCli(['stop'], env);
  assert.match(stop.stdout, /stopping/);
  await new Promise((r) => setTimeout(r, 500));
  const after = await runCli(['status'], env);
  assert.match(after.stdout, /not running/);
  fs.rmSync(cliHome, { recursive: true, force: true });
});

test('CLI: uninstall returns only after the daemon process has exited, then removes the home', { skip: process.platform === 'win32' && 'POSIX stand-in agent' }, async () => {
  // Windows refuses to delete the token DB and the daemon log while the daemon
  // still holds them — answering /stop is not enough (G5, windows CI).
  const cliHome = fs.mkdtempSync(path.join(os.tmpdir(), 'glass-cli-'));
  const port = await freePort();
  const env = { GLASS_HOME: cliHome, GLASS_PORT: String(port), GLASS_CLAUDE_BIN: fakeAgent(cliHome), ANTHROPIC_BASE_URL: `http://127.0.0.1:${upPort}` };
  assert.equal((await runCli(['claude', '--call', 'x'], env)).code, 0);
  const { pid } = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
  const un = await runCli(['uninstall', '--yes'], env);
  assert.equal(un.code, 0, un.stderr);
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, 'daemon still running when uninstall returned');
  assert.equal(fs.existsSync(cliHome), false);
});

test('CLI: daemon unreachable → one warning, the agent runs unwired', { skip: process.platform === 'win32' && 'POSIX stand-in agent' }, async () => {
  const cliHome = fs.mkdtempSync(path.join(os.tmpdir(), 'glass-cli-'));
  const squatter = http.createServer((req, res) => { res.writeHead(404); res.end(); });
  await new Promise((r) => squatter.listen(0, '127.0.0.1', r));
  const env = { GLASS_HOME: cliHome, GLASS_PORT: String(squatter.address().port), GLASS_CLAUDE_BIN: fakeAgent(cliHome) };
  const run = await runCli(['claude', 'hi'], env);
  await new Promise((r) => squatter.close(r));
  assert.equal(run.code, 0);
  const lines = run.stderr.trim().split('\n').filter(Boolean);
  assert.equal(lines.length, 1, run.stderr);
  assert.match(lines[0], /daemon not reachable .* running claude unmeasured/);
  assert.equal(JSON.parse(run.stdout.trim()).base, null);
  fs.rmSync(cliHome, { recursive: true, force: true });
});

test('CLI: doctor marks an opencode below 1.17.0 and a copilot below 1.0.93 with ✗, and exits 1', { skip: process.platform === 'win32' && 'POSIX stand-in agent' }, async () => {
  const cliHome = fs.mkdtempSync(path.join(os.tmpdir(), 'glass-cli-'));
  try {
    const stub = (name, version) => {
      const file = path.join(cliHome, name);
      fs.writeFileSync(file, `#!/bin/sh\necho ${version}\n`);
      fs.chmodSync(file, 0o755);
      return file;
    };
    const env = {
      PATH: '/usr/bin:/bin', GLASS_HOME: cliHome, GLASS_PORT: String(await freePort()),
      GLASS_OPENCODE_BIN: stub('opencode', '1.15.13'), GLASS_COPILOT_BIN: stub('copilot', '1.0.81'),
    };
    const old = await runCli(['doctor'], env);
    assert.equal(old.code, 1, old.stdout + old.stderr);
    assert.match(old.stdout, /✗ opencode 1\.15\.13 \(.*\) is below 1\.17\.0: `opencode run` exits before printing the answer/);
    assert.match(old.stdout, /✗ copilot 1\.0\.81 \(.*\) is below 1\.0\.93/);
    const current = await runCli(['doctor'], { ...env, GLASS_OPENCODE_BIN: stub('opencode-new', '1.19.6'), GLASS_COPILOT_BIN: stub('copilot-new', '1.0.93') });
    assert.match(current.stdout, /✓ opencode: .*opencode-new \(1\.19\.6\)/);
    assert.match(current.stdout, /✓ copilot: .*copilot-new \(1\.0\.93\)/);
  } finally {
    fs.rmSync(cliHome, { recursive: true, force: true });
  }
});

const EXEC = path.join(ROOT, 'bin', 'glass-exec');
function runExec(args, env) {
  return new Promise((resolve) => {
    const child = spawn(EXEC, args, { env: { PATH: process.env.PATH, HOME: home, HEALTH_COORDINATOR_URL: 'http://127.0.0.1:9', ...env } });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('exit', (code) => resolve({ code, stdout, stderr, pid: child.pid }));
  });
}

test('glass-exec: the agent from GC_PROVIDER replaces the script, measured, in a session bound to its pid', { skip: process.platform === 'win32' && 'POSIX script' }, async () => {
  const cliHome = fs.mkdtempSync(path.join(os.tmpdir(), 'glass-cli-'));
  const port = await freePort();
  const env = { GLASS_HOME: cliHome, GLASS_PORT: String(port), GLASS_CLAUDE_BIN: fakeAgent(cliHome), GC_PROVIDER: 'claude', GC_CITY: '/x/my-city', ANTHROPIC_BASE_URL: `http://127.0.0.1:${upPort}` };
  try {
    const run = await runExec(['--call', "it's two words"], env);
    assert.equal(run.code, 0, run.stderr);
    const seen = JSON.parse(run.stdout.trim().split('\n').pop());
    assert.equal(seen.base, `http://127.0.0.1:${port}`);
    assert.match(seen.task, /^glass-claude-/);
    // No status line of glass's: the launcher's own arguments, untouched.
    assert.deepEqual(seen.args, ['--call', "it's two words"]);
    // exec, not a child: the agent is the process the launcher started.
    assert.equal(seen.pid, run.pid);
    const { recentRows } = await import('../lib/glass/client.mjs');
    const rows = await recentRows(port, 5);
    assert.ok(rows.some((r) => r.task_id === seen.task && r.project === 'my-city'), JSON.stringify(rows));
  } finally {
    await runCli(['stop'], env);
    fs.rmSync(cliHome, { recursive: true, force: true });
  }
});

test('glass env: shell lines that wire the session, bound to the --pid process (the daemon reaps it when that exits)', { skip: process.platform === 'win32' && 'POSIX stand-in agent' }, async () => {
  const cliHome = fs.mkdtempSync(path.join(os.tmpdir(), 'glass-cli-'));
  const port = await freePort();
  const env = { GLASS_HOME: cliHome, GLASS_PORT: String(port), GLASS_PROJECT: 'gc-town' };
  const holder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)']);
  try {
    const run = await runCli(['env', 'claude', '--pid', String(holder.pid)], env);
    assert.equal(run.code, 0, run.stderr);
    assert.match(run.stdout, new RegExp(`^export ANTHROPIC_BASE_URL='http://127\\.0\\.0\\.1:${port}'$`, 'm'));
    assert.match(run.stdout, /^export ANTHROPIC_CUSTOM_HEADERS='[^']*x-project: gc-town'$/m);
    const task = /^export GLASS_TASK_ID='([^']+)'$/m.exec(run.stdout)[1];
    const { listSessions } = await import('../lib/glass/client.mjs');
    const live = await listSessions(port);
    assert.ok(live.some((x) => x.taskId === task && x.project === 'gc-town' && x.pid === holder.pid), JSON.stringify(live));
    assert.equal((await runCli(['env', 'nope'], env)).code, 2);
  } finally {
    holder.kill();
    await runCli(['stop'], env);
    fs.rmSync(cliHome, { recursive: true, force: true });
  }
});

test('glass-exec: no agent or an unknown one → exit 2, nothing started', { skip: process.platform === 'win32' && 'POSIX script' }, async () => {
  assert.equal((await runExec([], {})).code, 2);
  const bad = await runExec([], { GLASS_AGENT: 'gemini' });
  assert.equal(bad.code, 2);
  assert.match(bad.stderr, /unknown agent 'gemini'/);
});

test('shellExports: changed and new exported, removed unset, values quoted for sh', async () => {
  const { shellExports, shQuote } = await import('../lib/glass/cli.mjs');
  assert.equal(shQuote("a'b c"), `'a'\\''b c'`);
  assert.deepEqual(shellExports({ A: '1', B: '2', C: '3' }, { A: '1', B: "x'y", D: '4' }), [`export B='x'\\''y'`, "export D='4'", 'unset C']);
});

test("job classes: off by default, no model call of glass's own; switched on from the UI, a turn is labelled (by the teacher model) on the user's Copilot account", async () => {
  const v = (await api('GET', '/api/job-classes/settings')).body;
  assert.equal(v.config.enabled, false);
  assert.equal(v.host, 'acme.ghe.com');
  assert.equal(v.copilotApi, 'https://copilot-api.acme.ghe.com');
  assert.match(v.taxonomy, /config[\\/]job-classes\.yaml$/);
  const tools = [{ type: 'function', function: { name: 'shell', parameters: { type: 'object' } } }];
  const turn = (text) => ({ model: 'gpt-5.1', tools, messages: [{ role: 'system', content: 'You are an agent.' }, { role: 'user', content: text }] });
  const ownCalls = () => upSeen.filter((r) => String(r.headers['user-agent'] || '').startsWith('glass/'));

  const s = await open('copilot');
  await intercepted({ host: 'copilot-api.acme.ghe.com', token: s.token, route: '/chat/completions', body: turn('Commit this and push the release branch.') });
  await settle();
  assert.equal(ownCalls().length, 0, 'labelling off: glass calls no model of its own');

  assert.equal((await api('PATCH', '/api/job-classes/settings', { enabled: true })).status, 403, 'no x-glass-ui header');
  const on = await uiWrite('PATCH', '/api/job-classes/settings', { enabled: true, teacherSamplePct: 1 });
  assert.equal(on.status, 200);
  assert.equal(on.body.config.enabled, true);
  await intercepted({ host: 'copilot-api.acme.ghe.com', token: s.token, route: '/chat/completions', body: turn('Tag 1.4.0 and publish the release notes.') });
  const sum = await eventually(() => api('GET', '/api/job-classes/summary?days=1'), (r) => r.body.byClass?.length === 1);
  assert.deepEqual(sum.body.byClass.map((r) => [r.jobClass, r.turns, r.teacherSampled, r.teacherAgree]), [['ship', 1, 1, 1]]);
  const calls = ownCalls();
  assert.deepEqual(calls.map((c) => [c.headers['x-test-host'], JSON.parse(c.body).model]),
    // The teacher labels (P6e) and, the class still collecting, checks itself.
    [['copilot-api.acme.ghe.com', 'claude-sonnet-5'], ['copilot-api.acme.ghe.com', 'claude-sonnet-5']]);
  assert.notEqual(calls[0].headers.authorization, 'Bearer agent-own-login', "gh's login, not the agent's");
  assert.ok(ghCalls.some((c) => c === 'auth token --hostname acme.ghe.com'));
  const counters = (await api('GET', '/api/job-classes')).body;
  assert.equal(counters.enabled, true);
  assert.equal(counters.labelled, 1);
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(home, 'job-classes.json')).mode & 0o777, 0o600);
  await uiWrite('PATCH', '/api/job-classes/settings', { enabled: false });
});

// A client that gives up mid-request (Claude Code cancels the call in flight when
// the user sends a new message) used to take the whole daemon down: the route
// returned the forwarder's promise from inside the handler's try without
// awaiting it, so the 'aborted' rejection skipped the catch, went unhandled and
// Node exited — every glass session then got ECONNREFUSED.
test('a client that hangs up mid-request does not take the daemon down', async () => {
  const s = await open('claude');
  const body = JSON.stringify({ model: 'claude-sonnet-5', max_tokens: 8, stream: true, messages: msgs });
  const unhandled = [];
  const onUnhandled = (err) => unhandled.push(err);
  process.on('unhandledRejection', onUnhandled);
  try {
    for (const route of ['/v1/messages', `/relay/${encodeURIComponent(s.token)}/none/v1/messages`]) {
      await new Promise((resolve) => {
        const sock = net.connect(daemon.port, '127.0.0.1', () => {
          sock.write(`POST ${route} HTTP/1.1\r\nhost: 127.0.0.1\r\ncontent-type: application/json\r\n`
            + `content-length: ${Buffer.byteLength(body)}\r\nx-task-id: ${s.taskId}\r\n`
            + `x-glass-upstream: http://127.0.0.1:${upPort}\r\n\r\n${body.slice(0, 20)}`);
          setTimeout(() => { sock.destroy(); resolve(); }, 50);
        });
        sock.on('error', resolve);
      });
    }
    await settle();
    assert.deepEqual(unhandled.map(String), [], 'no request rejection escapes the handler');
    assert.equal((await api('GET', '/health')).body.ok, true, 'the daemon still answers');
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('guardRejections: an unhandled rejection is logged and the daemon process keeps running', () => {
  const daemonUrl = new URL('../lib/glass/daemon.mjs', import.meta.url).href;
  const script = `
    const { guardRejections } = await import(${JSON.stringify(daemonUrl)});
    guardRejections((l) => process.stdout.write('ERROR ' + l + '\\n'));
    Promise.reject(new Error('no answer within 20000 ms'));
    await new Promise((r) => setTimeout(r, 50));
    process.stdout.write('alive\\n');
  `;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 30_000 });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /ERROR unhandled rejection \(daemon kept running\): Error: no answer within 20000 ms/);
  assert.match(r.stdout, /alive/);
});
