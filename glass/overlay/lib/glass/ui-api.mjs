// lib/glass/ui-api.mjs — what the daemon serves to the browser.
//
//   GET /, /assets/*                           the built UI (ui/ in the package)
//   GET /api/experiments/runs                  glass sessions, as the dashboard's Run rows
//   GET /api/experiments/runs/<id>/timeline    token rows of one session
//   GET /api/experiments/runs/<id>/context-turns
//   GET /api/experiments/runs/<id>/models      one session's model mix + its newest calls
//   GET /api/calls/unbound                     calls no session could be bound to
//   GET /api/models?hours=N                    every session's calls by agent × model × account × host × kind
//   GET /api/routing?hours=N&limit=M           the offload router's decisions, call by call (routing.mjs)
//   GET /api/routing/stats?hours=N             per-target counts, fallback rate and reasons, cache figures
//   GET /api/ab                                `glass ab` experiments, newest first
//   GET /api/ab/<id>                           one experiment's report: per variant and per trial
//
// The UI is the dashboard's own components (token-usage page, timeline, context
// explainer), so the reads answer in the shapes those components already fetch
// from coding's experiment API — one session is one run.
import fs from 'node:fs';
import path from 'node:path';

import { readTimeline } from '../experiments/timeline-read.mjs';
import { routingHistory, routingStats } from './routing.mjs';
import * as routingTrail from '../../proxy/proxy-bridge/routing-trail.mjs';
import { callsByTask, effectiveStatus, experimentReport, experimentSummary, isExperimentId, listExperiments, readExperiment, trialsByTask } from './ab.mjs';
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json', '.woff2': 'font/woff2',
};
const TASK_ID = /^[A-Za-z0-9._-]{1,120}$/;

const json = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

function hasCacheColumns(db) {
  return db.prepare("SELECT COUNT(*) AS c FROM pragma_table_info('token_usage') WHERE name IN ('cache_read_tokens','cache_write_tokens')").get().c === 2;
}

/** Calls, token totals and the dominant model per task id. */
export function totalsByTask(db, taskIds) {
  const out = new Map();
  if (!db || taskIds.length === 0) return out;
  const cache = hasCacheColumns(db);
  const marks = taskIds.map(() => '?').join(',');
  const rows = db.prepare(`
    SELECT task_id, model, COUNT(*) AS calls,
           SUM(input_tokens) AS input, SUM(output_tokens) AS output,
           ${cache ? 'SUM(COALESCE(cache_read_tokens,0))' : '0'} AS cache_read,
           ${cache ? 'SUM(COALESCE(cache_write_tokens,0))' : '0'} AS cache_write
    FROM token_usage WHERE task_id IN (${marks}) GROUP BY task_id, model
  `).all(...taskIds);
  for (const r of rows) {
    const t = out.get(r.task_id) || { calls: 0, input: 0, output: 0, cache_read: 0, cache_write: 0, model: null, modelCalls: 0 };
    t.calls += r.calls; t.input += r.input; t.output += r.output; t.cache_read += r.cache_read; t.cache_write += r.cache_write;
    if (r.calls > t.modelCalls) { t.model = r.model; t.modelCalls = r.calls; }
    out.set(r.task_id, t);
  }
  return out;
}

// upstream / call_kind (rapid-llm-proxy token_usage): '' on rows written before them.
function factColumns(db) {
  const have = new Set(db.prepare("SELECT name FROM pragma_table_info('token_usage') WHERE name IN ('upstream','call_kind','attempt_trail')").all().map((r) => r.name));
  return {
    upstream: have.has('upstream') ? 'upstream' : "''",
    callKind: have.has('call_kind') ? 'call_kind' : "''",
    // 1 when nothing answered: the router walked its whole chain and every hop
    // failed. Such a row is stored under the LAST provider it tried, so without
    // this it reads as answered by that account — a metered key, typically.
    // Its trail carries `finalStatus` (proxy routing-trail.mjs), the same mark
    // the Routing tab's "Failed" verdict reads.
    failed: have.has('attempt_trail') ? `(CASE WHEN COALESCE(attempt_trail, '') LIKE '%"finalStatus":%' THEN 1 ELSE 0 END)` : '0',
  };
}

/**
 * One session by model, the account that answered, the host it went to and the
 * call kind (main / subagent / side; '' = not recorded) — plus its newest calls.
 * What the agent chose and who served it; glass routes nothing.
 */
export function sessionModels(db, taskId, { limit = 200 } = {}) {
  if (!db) return { groups: [], calls: [] };
  const cache = hasCacheColumns(db);
  const f = factColumns(db);
  const cr = cache ? 'COALESCE(cache_read_tokens,0)' : '0';
  const cw = cache ? 'COALESCE(cache_write_tokens,0)' : '0';
  const groups = db.prepare(`
    SELECT model, provider, ${f.upstream} AS upstream, ${f.callKind} AS call_kind, ${f.failed} AS failed, COUNT(*) AS calls,
           SUM(input_tokens) AS input, SUM(output_tokens) AS output,
           SUM(${cr}) AS cache_read, SUM(${cw}) AS cache_write
    FROM token_usage WHERE task_id = ?
    GROUP BY model, provider, upstream, call_kind, failed ORDER BY calls DESC, model
  `).all(taskId);
  const calls = db.prepare(`
    SELECT timestamp, model, provider, ${f.upstream} AS upstream, ${f.callKind} AS call_kind, ${f.failed} AS failed,
           input_tokens AS input, output_tokens AS output, ${cr} AS cache_read, ${cw} AS cache_write, latency_ms
    FROM token_usage WHERE task_id = ? ORDER BY timestamp DESC LIMIT ?
  `).all(taskId, limit);
  return { groups, calls };
}

/**
 * A kgbench cell's task id (coding lib/kgbench/tokens.mjs cellTaskId):
 * <run>--<agent>-<model>--<arm>-<question>-r<rep>, the tail possibly truncated —
 * so the test is the agent's own name between the first two `--`. glass's
 * session ids (glass-<agent>-…) and Claude Code's UUIDs never hold a `--`.
 */
export const KGBENCH_CELL_SQL = "COALESCE(agent, '') NOT IN ('', 'unknown') AND task_id GLOB ('?*--' || agent || '-?*--?*')";

/**
 * All measured calls of the last `hours` (0 = all time) by agent, model, account,
 * host and call kind, with the number of sessions each group spans. The Models tab.
 * `accounts` is the account selection as an SQL fragment (token-usage accountClause),
 * as on the Token Usage page. The daemon builds it: the CLI loads this module for the
 * status line, and the proxy's token-usage module does network work when it loads.
 */
export function modelMix(db, { hours = 24, accounts = { sql: '', params: [] } } = {}) {
  if (!db) return { hours, groups: [] };
  const cache = hasCacheColumns(db);
  const f = factColumns(db);
  const cr = cache ? 'COALESCE(cache_read_tokens,0)' : '0';
  const cw = cache ? 'COALESCE(cache_write_tokens,0)' : '0';
  const since = hours > 0 ? new Date(Date.now() - hours * 3_600_000).toISOString() : '';
  const ac = accounts;
  // A row with no agent is either a call glass could not bind (process
  // token-adapter-unknown) or a background job of coding's (combined.mjs), which
  // names its job in `process` — that name is the row's `process`, '' otherwise.
  // A kgbench cell's calls name an agent but no session of yours: the benchmark
  // ran that agent. They are its job, kgbench-<agent>, beside kgbench-judge.
  const groups = db.prepare(`
    SELECT agent, job AS process, model, provider, ${f.upstream} AS upstream, ${f.callKind} AS call_kind, ${f.failed} AS failed, COUNT(*) AS calls,
           COUNT(DISTINCT NULLIF(task_id, '')) AS sessions,
           SUM(input_tokens) AS input, SUM(output_tokens) AS output,
           SUM(${cr}) AS cache_read, SUM(${cw}) AS cache_write
    FROM (SELECT *, CASE WHEN ${KGBENCH_CELL_SQL} THEN 'kgbench-' || agent
                         WHEN COALESCE(agent, '') IN ('', 'unknown') AND COALESCE(process, '') <> ''
                           AND process NOT LIKE 'token-adapter%' THEN process ELSE '' END AS job
          FROM token_usage) WHERE timestamp >= ?${ac.sql}
    GROUP BY agent, job, model, provider, upstream, call_kind, failed ORDER BY calls DESC, agent, model
  `).all(since, ...ac.params);
  return { hours, groups };
}

/**
 * Calls recorded without a session: intercepted traffic that carried no session
 * credential while not exactly one intercepting session was live (G3's rule —
 * never guessed). Counted, so they are visible rather than silently missing.
 */
export function unboundCalls(db) {
  if (!db) return { calls: 0, tokens: 0, first: null, last: null };
  const cache = hasCacheColumns(db);
  const r = db.prepare(`
    SELECT COUNT(*) AS calls, MIN(timestamp) AS first, MAX(timestamp) AS last,
           COALESCE(SUM(input_tokens + output_tokens${cache ? ' + COALESCE(cache_read_tokens,0) + COALESCE(cache_write_tokens,0)' : ''}), 0) AS tokens
    FROM token_usage WHERE task_id = ''
  `).get();
  return { calls: r.calls, tokens: r.tokens, first: r.first ?? null, last: r.last ?? null };
}

/** Archived glass spans (closed sessions) from <data>/measurements/*.json. */
export function readSpans(measurementsDir) {
  let names = [];
  try { names = fs.readdirSync(measurementsDir).filter((n) => n.endsWith('.json')); } catch { return []; }
  const spans = [];
  for (const n of names) {
    try {
      const s = JSON.parse(fs.readFileSync(path.join(measurementsDir, n), 'utf8'));
      if (s?.meta?.source === 'glass' && s.task_id) spans.push(s);
    } catch { /* partly written or foreign — skip */ }
  }
  return spans;
}

/** Sessions (live + archived) as dashboard Run rows, newest first. */
export function sessionRuns({ live, spans, db }) {
  const byId = new Map();
  for (const s of spans) {
    byId.set(s.task_id, {
      task_id: s.task_id, agent: s.agent, started_at: s.started_at, ended_at: s.ended_at,
      project: s.meta?.project || '', intercept: s.meta?.intercept !== false, ab: s.meta?.ab || null,
    });
  }
  for (const s of live) {
    byId.set(s.taskId, {
      task_id: s.taskId, agent: s.agent, started_at: s.started_at, ended_at: null, project: s.project, intercept: s.intercept,
      ab: s.ab || null,
    });
  }
  const totals = totalsByTask(db, [...byId.keys()]);
  const rows = [...byId.values()].map((r) => {
    const t = totals.get(r.task_id);
    const total = t ? t.input + t.output + t.cache_read + t.cache_write : 0;
    return {
      ...r,
      canonical_agent: r.agent,
      model: t?.model ?? null,
      canonical_model: t?.model ?? null,
      score: null,
      outcome: {
        calls: t?.calls ?? 0, totalTokens: total, inputTokens: t?.input ?? 0, outputTokens: t?.output ?? 0,
        cacheReadTokens: t?.cache_read ?? 0, cacheWriteTokens: t?.cache_write ?? 0,
      },
    };
  });
  return rows.sort((a, b) => String(b.started_at).localeCompare(String(a.started_at)));
}

/**
 * The A/B tag a `glass ab` trial opens its session with — kept on the session and
 * its archived span — or nothing. Only an experiment id, a variant label and a
 * trial number: it names files nowhere, so anything else is dropped.
 */
export function abTagOf(raw) {
  if (!raw || typeof raw !== 'object' || !isExperimentId(raw.experiment)) return {};
  const variant = typeof raw.variant === 'string' && /^[A-Za-z0-9._-]{1,40}$/.test(raw.variant) ? raw.variant : '';
  const trial = Number.isInteger(raw.trial) && raw.trial > 0 ? raw.trial : null;
  return variant && trial ? { ab: { experiment: raw.experiment, variant, trial } } : {};
}

function serveStatic(uiDir, urlPath, res) {
  let rel;
  try { rel = decodeURIComponent(urlPath); } catch { return false; }
  const file = path.resolve(uiDir, `.${rel === '/' ? '/index.html' : rel}`);
  if (file !== uiDir && !file.startsWith(uiDir + path.sep)) return false;
  let target = file;
  if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
    if (rel.startsWith('/assets/') || path.extname(rel)) return false;
    target = path.join(uiDir, 'index.html'); // client-side route
  }
  if (!fs.existsSync(target)) return false;
  const immutable = rel.startsWith('/assets/');
  res.writeHead(200, {
    'content-type': TYPES[path.extname(target)] || 'application/octet-stream',
    'cache-control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
  });
  fs.createReadStream(target).pipe(res);
  return true;
}

/**
 * @param {object} o
 * @param {string} o.uiDir                 the built UI
 * @param {string} o.dataDir               the daemon's data dir (measurements/ under it)
 * @param {() => object|null} o.tokenDb    live token-DB handle ({ db })
 * @param {string} o.dbPath                the token DB file (read-only timeline reads)
 * @param {{ readContextTurns: Function }} o.measurement
 * @param {() => object[]} o.liveSessions  open sessions (token stripped)
 * @param {() => object|null} [o.usageDb]  what the usage views read (coding's rows
 *                                         included where wanted); defaults to tokenDb
 * @returns {(req, res) => Promise<boolean>}
 */
export function createUiApi({ uiDir, dataDir, tokenDb, usageDb = tokenDb, dbPath, measurement, liveSessions, accountFilter = () => ({ sql: '', params: [] }) }) {
  const ui = path.resolve(uiDir);
  const trials = () => trialsByTask(dataDir, liveSessions());
  return async function handleUi(req, res) {
    if (req.method !== 'GET') return false;
    const u = new URL(req.url || '/', 'http://localhost');
    const p = u.pathname;

    if (p === '/api/experiments/runs') {
      const rows = sessionRuns({ live: liveSessions(), spans: readSpans(path.join(dataDir, 'measurements')), db: tokenDb()?.db });
      json(res, 200, { rows });
      return true;
    }
    if (p === '/api/models') {
      const h = Number(u.searchParams.get('hours') ?? 24);
      json(res, 200, modelMix(usageDb()?.db, { hours: Number.isFinite(h) && h >= 0 ? Math.min(h, 24 * 366) : 24, accounts: accountFilter() }));
      return true;
    }
    if (p === '/api/routing') {
      const h = Number(u.searchParams.get('hours') ?? 24);
      const limit = Number(u.searchParams.get('limit') ?? 500);
      json(res, 200, routingHistory(usageDb()?.db, { hours: Number.isFinite(h) && h >= 0 ? Math.min(h, 24 * 366) : 24, limit, trail: routingTrail, trials: trials() }));
      return true;
    }
    if (p === '/api/routing/stats') {
      const h = Number(u.searchParams.get('hours') ?? 24);
      // Over the same window as /api/routing's counts (routingHistory reads all of it).
      json(res, 200, routingStats(routingHistory(usageDb()?.db, { hours: Number.isFinite(h) && h >= 0 ? Math.min(h, 24 * 366) : 24, limit: 1, trail: routingTrail, trials: trials() }), routingTrail));
      return true;
    }
    if (p === '/api/ab') {
      const experiments = listExperiments(dataDir).map((e) => experimentSummary({ ...e, status: effectiveStatus(e) }));
      json(res, 200, { experiments });
      return true;
    }
    const ab = /^\/api\/ab\/([^/]+)$/.exec(p);
    if (ab) {
      const exp = readExperiment(dataDir, decodeURIComponent(ab[1]));
      if (!exp) { json(res, 404, { error: `no experiment ${decodeURIComponent(ab[1])}` }); return true; }
      const calls = callsByTask(tokenDb()?.db, [...exp.trials.map((t) => t.task_id), exp.current?.task_id].filter(Boolean));
      json(res, 200, { report: experimentReport({ ...exp, status: effectiveStatus(exp) }, calls) });
      return true;
    }
    if (p === '/api/calls/unbound') {
      json(res, 200, unboundCalls(tokenDb()?.db));
      return true;
    }
    const m = /^\/api\/experiments\/runs\/([^/]+)\/(timeline|context-turns|models)$/.exec(p);
    if (m) {
      const taskId = decodeURIComponent(m[1]);
      if (!TASK_ID.test(taskId)) { json(res, 400, { error: 'invalid task id' }); return true; }
      if (m[2] === 'models') {
        json(res, 200, sessionModels(tokenDb()?.db, taskId));
      } else if (m[2] === 'timeline') {
        json(res, 200, { timeline: await readTimeline(taskId, dbPath), ambient: [], ambientTimeline: [] });
      } else {
        let contextTurns = [];
        try { contextTurns = measurement.readContextTurns(taskId); } catch { contextTurns = []; }
        json(res, 200, { contextTurns });
      }
      return true;
    }
    if (p.startsWith('/api/')) return false;
    if (serveStatic(ui, p, res)) return true;
    if (p === '/' || p === '/index.html') {
      json(res, 404, { error: `UI not built (${ui} is missing) — the generated glass tree ships it` });
      return true;
    }
    return false;
  };
}
