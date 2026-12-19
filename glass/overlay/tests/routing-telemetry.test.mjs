// tests/routing-telemetry.test.mjs — routing telemetry (session_id, target, fallback_reason as a
// failure class, cached tokens via cache_reported) against mock Local and Cloud backends. The real passthrough, offloader and
// token DB run; only the two model endpoints are fakes, so no gateway or cloud is needed.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'glass-telemetry-'));
process.env.LLM_PROXY_DATA_DIR = dataDir;

const { initTokenDb } = await import('../proxy/dist/token-usage.js');
const { createMeasurement } = await import('../proxy/proxy-bridge/measurement.mjs');
const { handleOpenAIPassthrough } = await import('../proxy/proxy-bridge/openai-passthrough.mjs');
const { createOffloader, createTargetHealth, classifyLocalFailure, normalizeOffloadConfig } = await import('../proxy/proxy-bridge/offload.mjs');
const trailMod = await import('../proxy/proxy-bridge/routing-trail.mjs');
const { stampTrail, FALLBACK_REASONS } = trailMod;
/** Every failure class at 0 — the shape of routingStats().reasons. */
const ZERO = Object.fromEntries(FALLBACK_REASONS.map((c) => [c, 0]));
const { routingHistory, routingStats, telemetryProblems, routingRowOf } = await import('../lib/glass/routing.mjs');

const tokenDb = initTokenDb(dataDir);
const measurement = createMeasurement({
  dataDir, tokenDb: () => tokenDb, redactRawBody: (t) => t, canonicalModel: (m) => m, log() {}, logErr() {},
});

// ── mock backends ────────────────────────────────────────────────────────────
const usage = (cached) => ({
  prompt_tokens: 1000, completion_tokens: 20, ...(cached === undefined ? {} : { prompt_tokens_details: { cached_tokens: cached } }),
});

function mockBackend(name) {
  const b = { name, mode: 'ok', cached: 600, delayMs: 0, calls: 0 };
  b.server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    b.calls += 1;
    const j = JSON.parse(raw || '{}');
    if (b.delayMs) await new Promise((r) => setTimeout(r, b.delayMs));
    if (b.mode === 'busy') { res.writeHead(503, { 'content-type': 'application/json', 'retry-after': '2' }); return res.end('{"error":"server overloaded"}'); }
    if (b.mode === 'rate') { res.writeHead(429, { 'content-type': 'application/json' }); return res.end('{"error":"too many requests"}'); }
    if (b.mode === 'dead-gateway') { res.writeHead(503, { 'content-type': 'application/json' }); return res.end('{"error":"backend unavailable: Connection refused"}'); }
    if (b.mode === 'broken') { res.writeHead(500, { 'content-type': 'application/json' }); return res.end('{"error":"boom"}'); }
    if (j.stream === true) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ model: j.model, choices: [{ index: 0, delta: { content: `from ${name}` } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ model: j.model, choices: [], usage: usage(b.cached) })}\n\n`);
      return res.end('data: [DONE]\n\n');
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ model: j.model, choices: [{ index: 0, message: { role: 'assistant', content: `from ${name}` } }], usage: usage(b.cached) }));
  });
  return b;
}
const listen = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));

const local = mockBackend('local');
const cloud = mockBackend('cloud');
const localPort = await listen(local.server);
const cloudPort = await listen(cloud.server);
// A port nothing listens on, for the whole file. A port bound and closed again is free for any parallel test file to take,
// and then the "dead" endpoint answers. No OS hands out port 1 as an ephemeral port, and no test binds it.
const deadPort = 1;

// ── the daemon's path, minus TLS interception ────────────────────────────────
const ctx = { offload: null, cloudBase: '' };
const front = http.createServer((req, res) => {
  handleOpenAIPassthrough(req, res, {
    measurement, fetch: globalThis.fetch, upstreamBase: ctx.cloudBase, provider: 'github-copilot', agent: 'copilot',
    taskId: String(req.headers['x-task-id'] || ''), project: 'p', attempts: 1, backoffMs: [0], logErr() {}, offload: ctx.offload,
  }).catch((e) => { res.statusCode = 500; res.end(String(e)); });
});
const frontPort = await listen(front);
after(async () => {
  for (const s of [local.server, cloud.server, front]) await new Promise((r) => { s.close(r); s.closeAllConnections?.(); });
  // Close the token DB first: Windows refuses to delete an open file (EBUSY).
  try { tokenDb.db.close(); } catch { /* already closed */ }
  try { fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* a temp dir; the OS cleans it */ }
});

function setup({ localPort: lp = localPort, cloudPort: cp = cloudPort, usable = true, timeoutMs = 8000, maxInFlight = 1 } = {}) {
  const config = {
    enabled: true, agents: { copilot: true }, target: { name: 'local', url: `http://127.0.0.1:${lp}/v1`, models: { small: 'm-small' } },
    bands: ['small'], timeoutMs, maxInFlight,
  };
  const getConfig = () => normalizeOffloadConfig(config);
  const health = { usable: () => usable };
  ctx.offload = { offloader: createOffloader({ fetch: globalThis.fetch, getConfig, health }), getConfig };
  ctx.cloudBase = `http://127.0.0.1:${cp}`;
  local.mode = 'ok'; cloud.mode = 'ok'; local.cached = 600; cloud.cached = 100; local.delayMs = 0;
  local.calls = 0; cloud.calls = 0;
}

let n = 0;
const post = (session, { model = 'claude-haiku-4.5', stream = false, text } = {}) => fetch(`http://127.0.0.1:${frontPort}/chat/completions`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-task-id': session },
  body: JSON.stringify({ model, stream, messages: [{ role: 'user', content: text ?? `question ${n += 1} about ${session}` }] }),
});

const rowsOf = (session) => routingHistory(tokenDb.db, { hours: 1, trail: trailMod }).rows.filter((r) => r.sessionId === session);
async function oneRow(session, count = 1) {
  for (let i = 0; i < 100; i += 1) {
    const rows = rowsOf(session);
    if (rows.length >= count) return rows[0];
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.fail(`no routing row for ${session}`);
}
async function call(session, opts, o) {
  const res = await post(session, opts);
  const text = await res.text();
  return { res, text, row: await oneRow(session, o?.count) };
}

// ── pure pieces ──────────────────────────────────────────────────────────────
test('classifyLocalFailure: the chain\'s failure classes — busy (overloaded) vs down vs other', () => {
  assert.equal(classifyLocalFailure({ status: 429 }), 'overloaded', 'a self-hosted endpoint has no quota: 429 is load');
  assert.equal(classifyLocalFailure({ status: 503, retryAfter: '2' }), 'overloaded');
  assert.equal(classifyLocalFailure({ status: 503, body: 'Server overloaded' }), 'overloaded');
  assert.equal(classifyLocalFailure({ status: 503, body: 'backend unavailable: Connection refused' }), 'gateway_5xx');
  assert.equal(classifyLocalFailure({ status: 502 }), 'gateway_5xx');
  assert.equal(classifyLocalFailure({ status: 504 }), 'gateway_5xx');
  assert.equal(classifyLocalFailure({ status: 500 }), 'gateway_5xx');
  assert.equal(classifyLocalFailure({ status: 400, body: 'bad request' }), 'error');
  assert.equal(classifyLocalFailure({ message: 'fetch failed' }), 'network_error');
  assert.equal(classifyLocalFailure({ timedOut: true }), 'timeout');
});

test('stampTrail keeps what the trail had, ignores unknown codes, and replaces an unreadable trail', () => {
  const t = JSON.parse(stampTrail(JSON.stringify({ attempts: [{ provider: 'x', error: 'gateway_5xx' }], target: 'cloud' }), { target: 'none', finalStatus: 'cloud_unreachable' }));
  assert.equal(t.attempts[0].provider, 'x');
  assert.equal(t.target, 'none');
  assert.equal(t.finalStatus, 'cloud_unreachable');
  assert.equal(JSON.parse(stampTrail('{oops', { target: 'none', fallbackReason: 'made_up' })).fallbackReason, undefined);
});

test('rows written before the telemetry: the same facts, derived from what they recorded', () => {
  const base = { timestamp: '2026-12-01T10:00:00Z', provider: 'github-copilot', model: 'm', route_key: 'fg-chat/pi', input_tokens: 10, output_tokens: 2, routing_source: 'live' };
  const row = (r) => routingRowOf({ ...base, ...r }, trailMod);
  // coding's chain: the route's provider failed with a class, a hosted fallback answered
  const chainFallback = row({ attempt_trail: JSON.stringify({ attempts: [{ provider: 'self-hosted-model', error: 'gateway_5xx' }] }) });
  assert.deepEqual([chainFallback.derived, chainFallback.target, chainFallback.fallbackReason], [true, 'cloud', 'gateway_5xx']);
  // an offloaded call (the endpoint answered)
  const offloaded = row({ provider: 'self-hosted-model', offloaded_from: 'github-copilot', attempt_trail: '' });
  assert.deepEqual([offloaded.target, offloaded.fallback], ['local', false]);
  // glass's router before classes: a free-text attempt, classified the chain's way
  const oldText = row({ attempt_trail: JSON.stringify({ attempts: [{ provider: 'local', error: 'HTTP 502: bad gateway' }] }) });
  assert.equal(oldText.fallbackReason, 'gateway_5xx');
  // and its kept reason when the endpoint was down
  const oldDown = row({ attempt_trail: JSON.stringify({ offloadSkipped: 'local not reachable' }) });
  assert.deepEqual([oldDown.target, oldDown.fallbackReason], ['cloud', 'network_error']);
  const oldPolicy = row({ attempt_trail: JSON.stringify({ offloadSkipped: 'band high not offloaded' }) });
  assert.equal(oldPolicy.fallback, false);
  // coding's chain: offload to an unreachable target, fell back to its own provider before a try
  const droppedTarget = row({ offloaded_from: 'github-copilot', attempt_trail: JSON.stringify({ skipped: [{ provider: 'self-hosted-model', reason: 'not reachable', kind: 'runtime' }] }) });
  assert.deepEqual([droppedTarget.target, droppedTarget.fallbackReason], ['cloud', 'network_error']);
  const configOnly = row({ attempt_trail: JSON.stringify({ skipped: [{ provider: 'claude-code-max', reason: 'guard network', kind: 'config' }] }) });
  assert.equal(configOnly.fallback, false, 'a candidate skipped by config is not a fallback');
  // a backfilled row was reconstructed, not observed: left out of the totals
  const backfilled = row({ routing_source: 'backfill' });
  assert.equal(backfilled.recorded, false);
  const s = routingStats({ available: true, rows: [chainFallback, offloaded, oldText, oldDown, oldPolicy, droppedTarget, configOnly, backfilled] }, trailMod);
  assert.deepEqual([s.recorded, s.backfilled, s.derived], [7, 1, 7]);
  assert.deepEqual(s.reasons, { ...ZERO, gateway_5xx: 2, network_error: 2 });
  for (const r of [chainFallback, offloaded, oldText, oldDown, oldPolicy]) assert.deepEqual(telemetryProblems(r, trailMod), []);
});

test('an offload nothing answered is not offloaded: the row names the target it tried last', () => {
  // As coding's proxy records it when the self-hosted model 404s and no fallback may run (2026-12-18).
  const r = routingRowOf({
    timestamp: '2026-12-18T12:48:43Z', provider: 'self-hosted-model', model: 'm', route_key: 'bg-auto-measure-title',
    input_tokens: 0, output_tokens: 0, routing_source: 'live', offloaded_from: 'gh-copilot',
    attempt_trail: JSON.stringify({ attempts: [{ provider: 'self-hosted-model', model: 'm', error: 'error', ms: 70 }],
      skipped: [{ provider: 'claude-code-max', reason: 'guard network', kind: 'config' }], target: 'none', fallbackReason: 'error', finalStatus: 'chain_exhausted' }),
  }, trailMod);
  assert.deepEqual([r.outcome, r.unserved, r.target, r.fallbackReason], ['failed', true, 'none', 'error']);
  assert.deepEqual(telemetryProblems(r, trailMod), []);
});

// ── scenarios ────────────────────────────────────────────────────────────────
test('local answers: target local, no fallback, cached tokens reported', async () => {
  setup();
  const { text, row } = await call('s-ok');
  assert.match(text, /from local/);
  assert.equal(cloud.calls, 0);
  assert.equal(row.sessionId, 's-ok');
  assert.equal(row.target, 'local');
  assert.equal(row.fallback, false);
  assert.equal(row.fallbackReason, '');
  assert.equal(row.outcome, 'offloaded');
  assert.equal(row.provider, 'local');
  assert.equal(row.cacheReported, true);
  assert.equal(row.cachedTokens, 600);
  assert.deepEqual(row.tokens, { input: 400, output: 20, cacheRead: 600, cacheWrite: 0 });
});

test('local answers a streamed call: cached tokens come from the final usage chunk', async () => {
  setup();
  local.cached = 250;
  const { text, row } = await call('s-ok-stream', { stream: true });
  assert.match(text, /from local/);
  assert.equal(row.target, 'local');
  assert.equal(row.cachedTokens, 250);
});

test('local reports no cached_tokens: null, not 0', async () => {
  setup();
  local.cached = undefined;
  const { row } = await call('s-nocache');
  assert.equal(row.target, 'local');
  assert.equal(row.cacheReported, false);
  assert.equal(row.cachedTokens, null);
  assert.equal(row.tokens.cacheRead, 0, 'cache_read_tokens still reads 0; cache_reported says it was not reported');
});

test('local reports 0 cached tokens: a reported 0', async () => {
  setup();
  local.cached = 0;
  const { row } = await call('s-zerocache');
  assert.equal(row.cacheReported, true);
  assert.equal(row.cachedTokens, 0);
});

test('local unavailable, known from the health probe: kept on cloud, network_error', async () => {
  setup({ usable: false });
  const { text, row } = await call('s-probe-down');
  assert.match(text, /from cloud/);
  assert.equal(local.calls, 0);
  assert.equal(row.target, 'cloud');
  assert.equal(row.fallback, true);
  assert.equal(row.fallbackReason, 'network_error');
  assert.equal(row.outcome, 'kept');
  assert.equal(row.cachedTokens, 100, 'the cloud answer carries its own cache figure');
});

test('the health probe itself marks an unreachable endpoint down', async () => {
  const cfg = normalizeOffloadConfig({ enabled: true, target: { name: 'local', url: `http://127.0.0.1:${deadPort}/v1` } });
  const health = createTargetHealth({ fetch: globalThis.fetch, getConfig: () => cfg, setTimer: () => null });
  await health.probe();
  assert.equal(health.usable(cfg), false);
});

test('local unavailable, connection refused at call time: fallback after a failed attempt', async () => {
  setup({ localPort: deadPort });
  const { text, row } = await call('s-conn-refused');
  assert.match(text, /from cloud/);
  assert.equal(row.target, 'cloud');
  assert.equal(row.fallback, true);
  assert.equal(row.fallbackReason, 'network_error');
  assert.equal(row.outcome, 'failed');
  assert.equal(row.attempts.length, 1);
  assert.equal(row.attempts[0].error, 'network_error');
});

for (const [mode, reason] of [['busy', 'overloaded'], ['rate', 'overloaded'], ['dead-gateway', 'gateway_5xx'], ['broken', 'gateway_5xx']]) {
  test(`local answers ${mode}: fallback to cloud with ${reason}`, async () => {
    setup();
    local.mode = mode;
    const { text, row } = await call(`s-${mode}`);
    assert.match(text, /from cloud/);
    assert.equal(local.calls, 1);
    assert.equal(row.target, 'cloud');
    assert.equal(row.fallbackReason, reason);
    assert.equal(row.outcome, 'failed');
    // The class, never the endpoint's answer: a message can echo request content.
    assert.equal(row.attempts[0].error, reason);
    assert.doesNotMatch(JSON.stringify(row.attempts), /server overloaded|too many requests|Connection refused|boom/);
  });
}

test('local too slow: timeout', async () => {
  setup({ timeoutMs: 1000 });
  local.delayMs = 1500;
  const { text, row } = await call('s-slow');
  assert.match(text, /from cloud/);
  assert.equal(row.fallbackReason, 'timeout');
  assert.equal(row.target, 'cloud');
});

test('local at its in-flight limit: the second call is overloaded and goes to cloud', async () => {
  setup({ maxInFlight: 1 });
  local.delayMs = 400;
  const first = post('s-gate-1');
  await new Promise((r) => setTimeout(r, 100));
  const second = await call('s-gate-2');
  assert.match(second.text, /from cloud/);
  assert.equal(second.row.fallbackReason, 'overloaded');
  assert.equal(second.row.outcome, 'kept');
  assert.equal((await (await first).text()).includes('from local'), true);
  assert.equal((await oneRow('s-gate-1')).target, 'local');
});

test('a call kept by policy is on cloud but not a fallback', async () => {
  setup();
  const { row } = await call('s-policy', { model: 'claude-opus-4' });
  assert.equal(local.calls, 0);
  assert.equal(row.target, 'cloud');
  assert.equal(row.fallback, false);
  assert.equal(row.fallbackReason, '');
  assert.equal(row.skipCode, 'band_not_offloaded');
});

test('fallback to cloud when local is down and cloud answers an error status is an unserved call', async () => {
  setup({ localPort: deadPort });
  cloud.mode = 'dead-gateway';
  const { res, row } = await call('s-cloud-503');
  assert.equal(res.status, 503, "the cloud's own answer reaches the agent");
  assert.equal(row.target, 'none');
  assert.equal(row.fallbackReason, 'network_error');
  assert.equal(row.finalStatus, 'cloud_http_503');
  assert.equal(row.unserved, true);
  assert.equal(row.outcome, 'failed', 'an outcome the UI knows; unserved is the flag');
  assert.deepEqual(row.tokens, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
});

test('both unavailable: the agent gets a 502 and the call is recorded as unserved', async () => {
  setup({ localPort: deadPort, cloudPort: deadPort });
  const { res, row } = await call('s-both-down');
  assert.equal(res.status, 502);
  assert.equal(row.sessionId, 's-both-down');
  assert.equal(row.target, 'none');
  assert.equal(row.fallback, true);
  assert.equal(row.fallbackReason, 'network_error');
  assert.equal(row.finalStatus, 'cloud_unreachable');
  assert.equal(row.unserved, true);
  assert.equal(row.outcome, 'failed');
});

test('cloud answering first-try after a policy keep leaves no unserved row', async () => {
  setup();
  const { row } = await call('s-cloud-ok', { model: 'claude-opus-4' });
  assert.equal(row.finalStatus, '');
  assert.equal(row.cacheReported, true);
});

// ── the statistics over everything above ─────────────────────────────────────
test('every recorded row is consistent', () => {
  const { rows } = routingHistory(tokenDb.db, { hours: 1, trail: trailMod });
  assert.ok(rows.length >= 17);
  for (const r of rows) assert.deepEqual(telemetryProblems(r, trailMod), [], `${r.sessionId}: ${telemetryProblems(r, trailMod).join('; ')}`);
});

test('statistics: requests per target, fallback share and reasons, cache figures', () => {
  const s = routingStats(routingHistory(tokenDb.db, { hours: 1, trail: trailMod }), trailMod);
  // The list limit decides how many rows are listed, never what is counted: the tiles
  // (counts) and the panels (stats) describe the same calls whatever the limit.
  const short = routingHistory(tokenDb.db, { hours: 1, limit: 1, trail: trailMod });
  assert.equal(short.rows.length, 1);
  assert.deepEqual(routingStats(short, trailMod), s);
  assert.equal(short.total, s.rows);
  assert.equal(short.counts.unserved, s.requests.none);
  assert.equal(s.backfilled, 0);
  assert.equal(s.derived, 0, 'every row here was recorded with its telemetry');
  assert.equal(s.recorded, s.rows);
  // local: ok, ok-stream, nocache, zerocache, gate-1 · none: cloud-503, both-down · the rest cloud
  assert.deepEqual(s.requests, { local: 5, cloud: 10, none: 2 });
  // fallbacks: probe-down, conn-refused, busy, rate, dead-gateway, broken, slow, gate-2, cloud-503, both-down
  assert.equal(s.fallback.events, 10);
  assert.equal(s.fallback.candidates, 15);
  assert.equal(s.fallback.pctOfCandidates, 66.7);
  assert.equal(s.fallback.pctOfRequests, 58.8);
  // network_error: probe-down, conn-refused, cloud-503, both-down · overloaded: busy, rate, gate-2
  // gateway_5xx: dead-gateway, broken · timeout: slow
  assert.deepEqual(s.reasons, { ...ZERO, network_error: 4, overloaded: 3, gateway_5xx: 2, timeout: 1 });
  assert.equal(Object.values(s.reasons).reduce((a, b) => a + b, 0), s.fallback.events);
  // local cache: four calls reported (600, 250, 0, 600); the fifth backend sent nothing
  assert.equal(s.cache.local.calls, 5);
  assert.equal(s.cache.local.reportedCalls, 4);
  assert.equal(s.cache.local.notReportedCalls, 1);
  assert.equal(s.cache.local.unknownCalls, 0);
  assert.equal(s.cache.local.cachedTokens, 1450);
  assert.equal(s.cache.local.freshInputTokens, 400 + 750 + 1000 + 400);
  assert.ok(Math.abs(s.cache.local.hitRatio - 0.3625) < 0.001);
  assert.equal(s.cache.local.cacheWriteTokens, 0);
});

// Anthropic's input_tokens is fresh input only; a long agent session sends ~1 fresh token
// per call, reads the rest from cache and writes the new turn to it. Cache writes are
// prompt tokens too: leaving them out made the share 56,058,190 / 56,061,956 → "100%".
test('cache hit share: cache writes count as prompt, so a writing call is not a 100% hit', () => {
  const row = (input, cacheRead, cacheWrite) => ({
    recorded: true, target: 'cloud', fallback: false, cacheReported: true, cachedTokens: cacheRead,
    tokens: { input, output: 500, cacheRead, cacheWrite },
  });
  const s = routingStats({ available: true, rows: [row(2, 0, 350_000), row(1, 350_000, 2_000), row(2, 352_000, 500)] }, trailMod);
  const c = s.cache.cloud;
  assert.equal(c.cachedTokens, 702_000);
  assert.equal(c.freshInputTokens, 5);
  assert.equal(c.cacheWriteTokens, 352_500);
  assert.equal(c.hitRatio, Math.round((702_000 / (702_000 + 5 + 352_500)) * 1000) / 1000);
  assert.ok(c.hitRatio < 0.7, `a session that wrote a third of its prompt to cache is no 100% hit (${c.hitRatio})`);
});

// ── local down: only a call that would have gone local is a fallback ─────────
// After the totals above, so these rows do not change them.
test('local down: a high-band call is kept by policy, not counted as a fallback', async () => {
  setup({ usable: false });
  const { text, row } = await call('d-policy', { model: 'claude-opus-4' });
  assert.match(text, /from cloud/);
  assert.equal(local.calls, 0);
  assert.equal(row.target, 'cloud');
  assert.equal(row.fallback, false);
  assert.equal(row.fallbackReason, '');
  assert.equal(row.skipCode, 'band_not_offloaded');
});

test('local down: an oversized call is kept by policy, not counted as a fallback', async () => {
  setup({ usable: false });
  const { row } = await call('d-big', { text: 'x'.repeat(14_000) });
  assert.equal(row.fallback, false);
  assert.equal(row.fallbackReason, '');
  assert.equal(row.skipCode, 'too_large');
});

test('local down: a small call is a network_error fallback, and only it is counted', async () => {
  setup({ usable: false });
  const { row } = await call('d-small');
  assert.equal(row.fallback, true);
  assert.equal(row.fallbackReason, 'network_error');
  const rows = ['d-policy', 'd-big', 'd-small'].map((s) => rowsOf(s)[0]);
  const s = routingStats({ available: true, rows }, trailMod);
  assert.equal(s.fallback.events, 1);
  assert.deepEqual(s.reasons, { ...ZERO, network_error: 1 });
  assert.equal(s.requests.cloud, 3);
});
