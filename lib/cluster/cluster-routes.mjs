/**
 * `/api/cluster` and `/api/routing` — the on-prem cluster for coding's dashboard (the Cluster tab).
 *
 *   GET /api/cluster          every node's gateway, models, GPUs, CPU, RAM and jobs (lib/glass/cluster.mjs)
 *   GET /api/cluster?peek=1   { configured } only — polls nothing
 *   GET /api/routing?hours=N&limit=M   the router's decisions from coding's token database (lib/glass/routing.mjs)
 *   GET /api/routing/stats?hours=N     their totals: calls per target, fallback share and failure classes, cache
 *
 * The same two modules glass's daemon serves these routes with, so both dashboards show one
 * cluster the same way. They are mounted on the observations API because it runs on the HOST:
 * the nodes are on the corporate network (the dashboard's container is not the place to reach
 * them from) and the token database is a host file.
 *
 * The cluster is configured where glass keeps it — `~/.glass/cluster.json` and its two key
 * files (GLASS_HOME moves the directory) — so one machine has one node list and one set of
 * keys for both. Read-only: nothing here writes, and neither key ever leaves this process.
 */

import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createCluster } from '../../glass/overlay/lib/glass/cluster.mjs';
import { routingHistory, routingStats } from '../../glass/overlay/lib/glass/routing.mjs';
import { tokenUsageDb } from '../paths/index.mjs';
import { openDb, proxyDir } from '../proxy/proxy-paths.cjs';

export const clusterHome = (env = process.env) => env.GLASS_HOME || path.join(os.homedir(), '.glass');

/**
 * The proxy's routing-trail.mjs — the failure-class vocabulary routing.mjs derives
 * telemetry with. Loaded from the proxy checkout (glass ships it as `proxy/`); without
 * it the rows carry no telemetry and the totals answer `available: false`.
 */
let trailModule;
export function loadRoutingTrail(dir = proxyDir()) {
  // A proxy checkout older than the shared vocabulary has the file but not these exports:
  // treated as absent rather than crashing the route.
  trailModule ??= import(pathToFileURL(path.join(dir, 'proxy-bridge', 'routing-trail.mjs')).href)
    .then((m) => (Array.isArray(m.TARGETS) && Array.isArray(m.FALLBACK_REASONS) && typeof m.classifyFailure === 'function' ? m : null))
    .catch(() => null);
  return trailModule;
}

/**
 * @param {import('express').Express} app
 * @param {object} [o]
 * @param {string} [o.home]           where cluster.json and the keys live
 * @param {Function} [o.fetch]        reaches the nodes; Node's own fetch goes direct (no proxy env)
 * @param {() => string} [o.dbPath]   the token database
 * @param {object} [o.cluster]        an existing createCluster() (tests)
 * @param {() => boolean} [o.enabled] the `cluster` feature, asked per request (apply tier
 *   `live`): off answers `{ configured: false, disabled: true }` and polls no node
 * @param {() => Promise<object|null>} [o.routingTrail] the routing-trail module (tests)
 */
export function registerClusterRoutes(app, { home = clusterHome(), fetch = globalThis.fetch, dbPath = () => tokenUsageDb(), cluster, log = () => {}, enabled = () => true, routingTrail = () => loadRoutingTrail() } = {}) {
  const c = cluster ?? createCluster({ home, fetch, log });
  const OFF = { configured: false, available: false, disabled: true, reason: "the 'cluster' feature is off" };

  app.get('/api/cluster', async (req, res) => {
    if (!enabled()) return res.json(OFF);
    try {
      res.json(req.query.peek ? c.peek() : await c.read());
    } catch (err) {
      res.status(500).json({ error: String(err?.message || err) });
    }
  });

  // Both routes read the same rows; the totals read more of them than the list shows.
  const withHistory = (req, res, opts, answer) => {
    const h = Number(req.query.hours);
    const hours = Number.isFinite(h) && h >= 0 ? Math.min(h, 24 * 366) : 24;
    let db = null;
    try {
      db = openDb(dbPath(), { readonly: true, fileMustExist: true });
    } catch {
      return res.json(answer(routingHistory(null, { hours, ...opts }))); // no database yet: available: false
    }
    try {
      res.json(answer(routingHistory(db, { hours, ...opts })));
    } catch (err) {
      res.status(500).json({ error: String(err?.message || err) });
    } finally {
      try { db.close(); } catch { /* already closed */ }
    }
    return undefined;
  };

  app.get('/api/routing', async (req, res) => {
    if (!enabled()) return res.json(OFF);
    const trail = await routingTrail();
    return withHistory(req, res, { limit: Number(req.query.limit) || 500, trail }, (h) => h);
  });

  app.get('/api/routing/stats', async (req, res) => {
    if (!enabled()) return res.json(OFF);
    const trail = await routingTrail();
    if (!trail) return res.json({ available: false, reason: 'the proxy checkout (routing-trail.mjs) is not reachable' });
    return withHistory(req, res, { limit: 100_000, maxLimit: 100_000, trail }, (h) => routingStats(h, trail));
  });

  return c;
}
