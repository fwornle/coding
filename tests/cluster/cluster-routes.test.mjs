/**
 * The Cluster tab's host-side routes (lib/cluster/cluster-routes.mjs), mounted on obs-api.
 *
 * Pinned: /api/cluster answers from the cluster poller (peek polls nothing); /api/routing
 * reads the token database read-only and says "not available" — not an error — when there
 * is no database yet.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';

import { registerClusterRoutes, clusterHome } from '../../lib/cluster/cluster-routes.mjs';
import { openDb } from '../../lib/proxy/proxy-paths.cjs';

async function serve(app) {
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  return { get: async (p) => { const r = await fetch(base + p); return { status: r.status, body: await r.json() }; }, close: () => server.close() };
}

test('/api/cluster answers from the poller; peek=1 does not poll', async () => {
  const calls = [];
  const cluster = { peek: () => { calls.push('peek'); return { configured: true }; }, read: async () => { calls.push('read'); return { configured: true, nodes: [] }; } };
  const app = express();
  registerClusterRoutes(app, { cluster, dbPath: () => '/nonexistent' });
  const s = await serve(app);
  try {
    assert.deepEqual((await s.get('/api/cluster?peek=1')).body, { configured: true });
    assert.deepEqual((await s.get('/api/cluster')).body, { configured: true, nodes: [] });
    assert.deepEqual(calls, ['peek', 'read']);
  } finally { s.close(); }
});

test('/api/routing: no token database yet is "not available", not an error', async () => {
  const app = express();
  registerClusterRoutes(app, { cluster: { peek: () => ({}), read: async () => ({}) }, dbPath: () => path.join(os.tmpdir(), 'no-such-token-usage.db') });
  const s = await serve(app);
  try {
    const r = await s.get('/api/routing?hours=24');
    assert.equal(r.status, 200);
    assert.equal(r.body.available, false);
    assert.deepEqual(r.body.rows, []);
  } finally { s.close(); }
});

test('/api/routing reads the routing rows of the token database', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cluster-routes-'));
  const file = path.join(dir, 'token-usage.db');
  const db = openDb(file);
  db.exec(`CREATE TABLE token_usage (timestamp TEXT, agent TEXT, task_id TEXT, provider TEXT, model TEXT, upstream TEXT,
    route_key TEXT, route_band TEXT, band_source TEXT, offloaded_from TEXT, attempt_trail TEXT,
    input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER, latency_ms INTEGER)`);
  db.prepare(`INSERT INTO token_usage VALUES (?, 'opencode', 't1', 'local', 'qwen3.8-27b-dual', 'http://10.143.242.222:8000/v1',
    'fg-chat/opencode', 'small', 'caller', 'gh-copilot', '', 100, 20, 0, 0, 900)`).run(new Date().toISOString());
  db.close();

  const app = express();
  registerClusterRoutes(app, { cluster: { peek: () => ({}), read: async () => ({}) }, dbPath: () => file });
  const s = await serve(app);
  try {
    const r = await s.get('/api/routing?hours=24');
    assert.equal(r.body.available, true);
    assert.equal(r.body.rows.length, 1);
    assert.equal(r.body.rows[0].outcome, 'offloaded');
    assert.equal(r.body.rows[0].host, '10.143.242.222');
  } finally { s.close(); }
});

test('/api/routing/stats: totals over the same rows with the proxy\'s vocabulary; none without it', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cluster-stats-'));
  const file = path.join(dir, 'token-usage.db');
  const db = openDb(file);
  db.exec(`CREATE TABLE token_usage (timestamp TEXT, agent TEXT, task_id TEXT, provider TEXT, model TEXT, upstream TEXT,
    route_key TEXT, route_band TEXT, band_source TEXT, offloaded_from TEXT, attempt_trail TEXT,
    input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER, latency_ms INTEGER,
    cache_reported INTEGER, routing_source TEXT)`);
  const ins = db.prepare('INSERT INTO token_usage VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  const now = new Date().toISOString();
  // offloaded (local, reported cache) · a chain fallback (cloud, gateway_5xx) · an exhausted chain (none)
  ins.run(now, 'pi', 't1', 'qwen-local', 'm', '', 'fg-chat/pi', 'small', 'caller', 'gh-copilot', '{"target":"local"}', 100, 5, 300, 0, 800, 1, 'live');
  ins.run(now, 'pi', 't2', 'gh-copilot', 'm', '', 'fg-chat/pi', 'small', 'caller', '', '{"attempts":[{"provider":"qwen-local","error":"gateway_5xx"}],"target":"cloud","fallbackReason":"gateway_5xx"}', 100, 5, 0, 0, 900, 0, 'live');
  ins.run(now, 'pi', 't3', 'gh-copilot', 'm', '', 'fg-chat/pi', 'small', 'caller', '', '{"attempts":[{"provider":"gh-copilot","error":"network_error"}],"target":"none","fallbackReason":"network_error","finalStatus":"chain_exhausted"}', 0, 0, 0, 0, 50, null, 'live');
  db.close();
  // The proxy's routing-trail.mjs, reduced to what routing.mjs reads.
  const FALLBACK_REASONS = ['quota_exhausted', 'content_filtered', 'provider_unavailable', 'network_error', 'timeout', 'gateway_5xx', 'overloaded', 'error'];
  const trail = { TARGETS: ['local', 'cloud', 'none'], FALLBACK_REASONS, classifyFailure: () => null, normalizeFailureClass: (c) => c || 'error' };

  const withTrail = express();
  registerClusterRoutes(withTrail, { cluster: { peek: () => ({}), read: async () => ({}) }, dbPath: () => file, routingTrail: async () => trail });
  const without = express();
  registerClusterRoutes(without, { cluster: { peek: () => ({}), read: async () => ({}) }, dbPath: () => file, routingTrail: async () => null });
  const a = await serve(withTrail);
  const b = await serve(without);
  try {
    const st = (await a.get('/api/routing/stats?hours=24')).body;
    assert.deepEqual(st.requests, { local: 1, cloud: 1, none: 1 });
    assert.equal(st.fallback.events, 2);
    assert.equal(st.reasons.gateway_5xx, 1);
    assert.equal(st.reasons.network_error, 1);
    assert.equal(st.cache.local.reportedCalls, 1);
    assert.equal(st.cache.cloud.notReportedCalls, 1);
    const rows = (await a.get('/api/routing?hours=24')).body.rows;
    assert.equal(rows.find((r) => r.taskId === 't3').unserved, true);
    assert.equal((await b.get('/api/routing/stats?hours=24')).body.available, false);
    assert.equal((await b.get('/api/routing?hours=24')).body.rows[0].target, undefined, 'without the vocabulary: no telemetry fields');
  } finally { a.close(); b.close(); }
});

test('the cluster is configured where glass keeps it, GLASS_HOME moving it', () => {
  assert.equal(clusterHome({ GLASS_HOME: '/x/glass' }), '/x/glass');
  assert.equal(clusterHome({}), path.join(os.homedir(), '.glass'));
});

test("the 'cluster' feature off: both routes answer disabled and no node is polled, asked per request", async () => {
  const calls = [];
  const cluster = { peek: () => { calls.push('peek'); return { configured: true }; }, read: async () => { calls.push('read'); return { configured: true, nodes: [] }; } };
  let on = false;
  const app = express();
  registerClusterRoutes(app, { cluster, dbPath: () => '/nonexistent', enabled: () => on });
  const s = await serve(app);
  try {
    for (const p of ['/api/cluster', '/api/cluster?peek=1', '/api/routing?hours=1', '/api/routing/stats?hours=1']) {
      const r = await s.get(p);
      assert.equal(r.status, 200, p);
      assert.equal(r.body.disabled, true, p);
      assert.equal(r.body.configured, false, p);
    }
    assert.deepEqual(calls, [], 'nothing polled while off');
    on = true; // live: the next request sees the change, no restart
    assert.deepEqual((await s.get('/api/cluster?peek=1')).body, { configured: true });
  } finally { s.close(); }
});
