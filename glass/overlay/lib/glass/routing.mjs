// lib/glass/routing.mjs — the routing history: what the offload router decided, call by call.
//
//   GET /api/routing?hours=N&limit=M   (served by ui-api.mjs)
//
// Every call the offload router (proxy-bridge/offload.mjs) looked at is a row in
// token_usage with its decision in the routing columns: route_key `fg-chat/<agent>`,
// the band and who chose it, `offloaded_from` when the endpoint answered, and the
// attempt trail (routing-trail.mjs) when it did not — why the call stayed with the
// agent's provider, or how the endpoint failed before the call fell back. Rows that
// coding's proxy offloaded (where its figures are included) carry the same columns.
//
// Read-only. Nothing here knows any endpoint: the rows name where each call went.
//
// Telemetry per routed call — glass's offload router and coding's fallback chain alike:
// sessionId (task_id), target (local = a self-hosted endpoint served it, cloud = a hosted
// provider, none = nothing answered), fallbackReason (why the provider meant to serve it did
// not: a failure class, routing-trail FALLBACK_REASONS — the vocabulary the chain's
// retry_on uses) and cachedTokens (null when the response carried no cached count — not 0;
// the `cache_reported` column). Rows written before these fields existed get the same facts
// derived from what they did record (`derived: true`): who answered, the first failed
// attempt's class, the router's kept reason. routingStats() aggregates them;
// telemetryProblems() states what makes a row consistent.

//
// The vocabulary (FAILURE_CLASSES, TARGETS, classifyFailure) is the proxy's
// routing-trail.mjs, passed in as `trail` rather than imported: coding's obs-api
// (lib/cluster/cluster-routes.mjs) loads this file too, and there the proxy is a
// separate checkout (proxy-paths proxyDir()), not glass's `proxy/`. Without it the
// rows carry no telemetry fields.

/** A stored attempt error as a failure class: a class as is, older free text classified. */
const classOf = (trail, e) => (trail.FALLBACK_REASONS.includes(e) ? e : trail.normalizeFailureClass(trail.classifyFailure(String(e || ''))));

/** Kept reasons of the offload router (before skipCode) that were failures of the endpoint. */
function keptFailureClass(reason) {
  if (/not reachable/i.test(reason)) return 'network_error';
  if (/busy \(\d+ in flight\)/i.test(reason)) return 'overloaded';
  return '';
}

/** host[:port] of what a row records as `upstream` (a URL or a bare host:port). */
export function hostPortOf(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  try { return new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : `http://${s}`).host; } catch { return ''; }
}

/** An address on this machine or a private network. */
export function isPrivateHost(host) {
  const h = String(host || '').toLowerCase();
  return h === 'localhost' || h === '::1' || /^(127|10)(\.\d{1,3}){3}$/.test(h) || /^192\.168(\.\d{1,3}){2}$/.test(h)
    || /^172\.(1[6-9]|2\d|3[01])(\.\d{1,3}){2}$/.test(h);
}

function parseTrail(raw) {
  if (!raw || typeof raw !== 'string') return null;
  try {
    const t = JSON.parse(raw);
    return t && typeof t === 'object' ? t : null;
  } catch { return null; }
}

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

/**
 * One token_usage row as a routing decision.
 *
 *   offloaded  the endpoint answered (offloaded_from names the agent's own provider)
 *   failed     the endpoint was tried and failed; the agent's provider answered
 *   kept       the router looked and left the call where it was (reason says why)
 *   routed     a routing row with nothing unusual (a fallback chain of coding's proxy)
 *   experiment a trial of `glass ab` (`trial` given): no decision — the variant names the model
 *
 * `unserved` is a separate flag, not an outcome: a call nothing answered keeps the outcome of
 * its route (the UI's outcome badges only know the four above).
 */
export function routingRowOf(r, vocab = null, trial = null) {
  const trail = parseTrail(r.attempt_trail);
  const attempts = Array.isArray(trail?.attempts) ? trail.attempts.map((a) => ({
    provider: String(a?.provider || ''), model: String(a?.model || ''), error: String(a?.error || ''),
    ms: Number.isFinite(a?.ms) ? a.ms : null,
  })) : [];
  const skipped = Array.isArray(trail?.skipped) ? trail.skipped.map((s) => ({
    provider: String(s?.provider || ''), reason: String(s?.reason || ''), kind: String(s?.kind || ''),
  })) : [];
  const from = String(r.offloaded_from || '');
  const reason = String(trail?.offloadSkipped || '');
  let outcome = 'routed';
  // Offloaded only when something other than the agent's own provider answered: coding's
  // proxy also stamps offloaded_from on a call whose offload target failed and that its own
  // provider then answered (offloaded_from = provider) — that call fell back. And a call
  // nothing answered (trail.finalStatus, e.g. chain_exhausted) was not offloaded either, even
  // though the row names the target: the proxy records the provider it tried last. Counting
  // it as offloaded showed a fleet of 404s as 0-token, 20 ms successes.
  if (from && from !== String(r.provider || '') && !trail?.finalStatus) outcome = 'offloaded';
  else if (attempts.length || from) outcome = 'failed';
  else if (reason) outcome = 'kept';
  if (trial && !trail?.finalStatus) outcome = 'experiment';
  const upstream = hostPortOf(r.upstream);
  const base = {
    ts: String(r.timestamp || ''),
    agent: String(r.agent || ''),
    taskId: String(r.task_id || ''),
    routeKey: String(r.route_key || ''),
    band: String(r.route_band || ''),
    bandSource: String(r.band_source || ''),
    provider: String(r.provider || ''),
    model: String(r.model || ''),
    upstream,
    host: upstream ? upstream.replace(/:\d+$/, '').replace(/^\[|\]$/g, '') : '',
    outcome,
    ...(trial ? { trial } : {}),
    from,
    reason,
    classifier: String(trail?.classifier || ''),
    attempts,
    skipped,
    latencyMs: r.latency_ms == null ? null : num(r.latency_ms),
    tokens: { input: num(r.input_tokens), output: num(r.output_tokens), cacheRead: num(r.cache_read_tokens), cacheWrite: num(r.cache_write_tokens) },
  };
  return vocab ? { ...base, ...telemetryOf(r, trail, base, vocab) } : base;
}

/** The telemetry fields of one row (see the header): recorded, or derived from older fields. */
function telemetryOf(r, trail, { outcome, attempts, reason, from, provider, skipped, host }, vocab) {
  const { TARGETS, FALLBACK_REASONS } = vocab;
  const finalStatus = String(trail?.finalStatus || '');
  // Recorded by the router/chain, or derived from what an older row did record. A backfilled
  // row (routing_source 'backfill') was reconstructed from today's config: its fallback facts
  // were never observed, so it is left out of the statistics.
  const derived = !TARGETS.includes(trail?.target);
  const recorded = String(r.routing_source || '') !== 'backfill';
  // A trial's call was not routed, so its row names no target: a private address is a self-hosted endpoint.
  const target = !derived ? trail.target : finalStatus ? 'none'
    : outcome === 'offloaded' || (outcome === 'experiment' && isPrivateHost(host)) ? 'local' : 'cloud';
  const fallbackReason = trail?.fallbackReason && FALLBACK_REASONS.includes(trail.fallbackReason)
    ? trail.fallbackReason
    : derived ? (attempts.length ? classOf(vocab, attempts[0].error)
      // coding's chain: an offload that fell back to its own provider (offloaded_from = the
      // provider that answered) because the target was dropped as unreachable before a try
      : from && from === provider && skipped.some((x) => x.kind === 'runtime') ? 'network_error'
        : keptFailureClass(reason)) : '';
  const cacheReported = r.cache_reported === 1 || r.cache_reported === true ? true
    : r.cache_reported === 0 || r.cache_reported === false ? false : null;
  return {
    sessionId: String(r.task_id || ''),
    recorded,
    derived,
    target,
    fallback: Boolean(fallbackReason),
    fallbackReason,
    skipCode: String(trail?.skipCode || ''),
    finalStatus,
    unserved: Boolean(finalStatus),
    cacheReported,
    cachedTokens: cacheReported === true ? num(r.cache_read_tokens) : null,
  };
}

const WANTED = ['route_key', 'route_band', 'band_source', 'offloaded_from', 'attempt_trail', 'upstream', 'cache_read_tokens', 'cache_write_tokens', 'latency_ms', 'agent', 'task_id', 'cache_reported', 'routing_source'];

/** The most rows of one window that the counts and the statistics read. */
export const WINDOW_CAP = 100_000;

/**
 * The routing decisions of the last `hours` (0 = all time), newest first.
 *
 *   trials     task id → A/B trial (ab.mjs trialsByTask): its calls are listed too, as `experiment`
 *   counts     per outcome (and unserved), over every call in the window
 *   total      how many calls of the window the counts cover
 *   truncated  the window holds more than `windowCap` calls: counts and total cover the
 *              newest `windowCap` only
 *   rows       the newest `limit` of them (at most `maxLimit`) — the list; the limit never
 *              changes a count, so the tiles, the list and routingStats() agree
 *
 * A DB from before the routing columns has no decisions to show (`available: false`),
 * which the page says rather than showing an empty list.
 */
export function routingHistory(db, { hours = 24, limit = 500, maxLimit = 5000, windowCap = WINDOW_CAP, now = Date.now(), trail = null, trials = new Map() } = {}) {
  const empty = { hours, available: false, truncated: false, total: 0, counts: { offloaded: 0, failed: 0, kept: 0, routed: 0, experiment: 0, unserved: 0 }, rows: [] };
  if (!db) return empty;
  let have;
  try {
    have = new Set(db.prepare(`SELECT name FROM pragma_table_info('token_usage') WHERE name IN (${WANTED.map(() => '?').join(',')})`).all(...WANTED).map((c) => c.name));
  } catch { return empty; }
  if (!have.has('route_key') || !have.has('offloaded_from') || !have.has('attempt_trail')) return empty;
  const col = (c, fallback = "''") => (have.has(c) ? c : `${fallback} AS ${c}`);
  const since = hours > 0 ? new Date(now - hours * 3_600_000).toISOString() : '';
  const cap = Math.max(1, Math.floor(Number(windowCap) || WINDOW_CAP));
  const listed = Math.max(1, Math.min(Number(limit) || 500, maxLimit));
  const rows = db.prepare(`
    SELECT timestamp, ${col('agent')}, ${col('task_id')}, provider, model, ${col('upstream')},
           route_key, ${col('route_band')}, ${col('band_source')}, offloaded_from, attempt_trail,
           input_tokens, output_tokens, ${col('cache_read_tokens', '0')}, ${col('cache_write_tokens', '0')},
           ${col('latency_ms', 'NULL')}, ${col('cache_reported', 'NULL')}, ${col('routing_source')}
    FROM token_usage
    WHERE timestamp >= ?
      AND (route_key LIKE 'fg-chat/%' OR COALESCE(offloaded_from, '') <> '' OR COALESCE(attempt_trail, '') <> ''
        ${have.has('task_id') ? 'OR task_id IN (SELECT value FROM json_each(?))' : ''})
    ORDER BY timestamp DESC LIMIT ?
  `).all(since, ...(have.has('task_id') ? [JSON.stringify([...trials.keys()])] : []), cap + 1);
  const truncated = rows.length > cap;
  const window = rows.slice(0, cap).map((r) => routingRowOf(r, trail, trials.get(r.task_id) ?? null));
  const counts = { offloaded: 0, failed: 0, kept: 0, routed: 0, experiment: 0, unserved: 0 };
  for (const r of window) {
    counts[r.outcome] += 1;
    if (r.unserved) counts.unserved += 1;
  }
  const history = { hours, available: true, truncated, total: window.length, counts, rows: window.slice(0, listed) };
  // The whole window rides along, not enumerable (never serialised): routingStats() reads it.
  Object.defineProperty(history, 'window', { value: window, enumerable: false });
  return history;
}

const pct = (n, d) => (d > 0 ? Math.round((n / d) * 1000) / 10 : null);

/**
 * What makes a row's telemetry consistent — the statistics assume it. [] when it is.
 */
export function telemetryProblems(row, { TARGETS, FALLBACK_REASONS }) {
  const p = [];
  if (!TARGETS.includes(row.target)) p.push(`target ${row.target || '(none)'} is not one of ${TARGETS.join('/')}`);
  if (row.fallbackReason && !FALLBACK_REASONS.includes(row.fallbackReason)) p.push(`fallbackReason ${row.fallbackReason} is not a failure class`);
  if (row.fallback !== Boolean(row.fallbackReason)) p.push('fallback and fallbackReason disagree');
  if (row.target === 'local' && row.fallback && !row.derived) p.push('a call local served is not a fallback');
  if ((row.target === 'none') !== Boolean(row.finalStatus)) p.push('finalStatus must be set exactly when nothing served the call');
  if (row.target === 'none' && (row.tokens.input || row.tokens.output || row.tokens.cacheRead)) p.push('an unserved call has tokens');
  if (row.cachedTokens !== null && row.cacheReported !== true) p.push('cachedTokens without cacheReported');
  return p;
}

/**
 * The telemetry statistics over a routingHistory() result — its whole window, not the listed
 * rows, so they describe the same calls as its counts.
 *
 *   requests    calls per target (local / cloud / none = nothing answered)
 *   fallback    events = calls whose intended provider did not serve them; candidates = those
 *               plus the calls local served; the percentages are of candidates and of all calls
 *   reasons     fallback events per failure class
 *   cache       per serving target: calls, how many reported a cached count, how many did not,
 *               how many are unknown (written before the column), their cached, fresh and
 *               cache-written input tokens, and the share of the prompt served from cache — over
 *               reporting calls only. The prompt is all three: input_tokens is fresh input on
 *               every wire (the proxy subtracts OpenAI's cached_tokens), and Anthropic's cache
 *               writes are prompt tokens too, processed and stored rather than read
 *   derived     rows whose telemetry was derived from older fields rather than recorded
 *
 * Backfilled rows are left out (their fallback facts were never observed).
 */
export function routingStats(history, { FALLBACK_REASONS }) {
  const all = history?.window || history?.rows || [];
  const rows = all.filter((r) => r.recorded);
  const requests = { local: 0, cloud: 0, none: 0 };
  const reasons = Object.fromEntries(FALLBACK_REASONS.map((c) => [c, 0]));
  const blank = () => ({ calls: 0, reportedCalls: 0, notReportedCalls: 0, unknownCalls: 0, cachedTokens: 0, freshInputTokens: 0, cacheWriteTokens: 0, hitRatio: null });
  const cache = { local: blank(), cloud: blank() };
  let events = 0;
  let derived = 0;
  for (const r of rows) {
    requests[r.target] += 1;
    if (r.derived) derived += 1;
    if (r.fallback) { events += 1; reasons[r.fallbackReason] += 1; }
    const c = cache[r.target];
    if (!c) continue;
    c.calls += 1;
    if (r.cacheReported === true) {
      c.reportedCalls += 1;
      c.cachedTokens += r.cachedTokens;
      c.freshInputTokens += r.tokens.input;
      c.cacheWriteTokens += r.tokens.cacheWrite;
    } else if (r.cacheReported === false) c.notReportedCalls += 1;
    else c.unknownCalls += 1;
  }
  for (const c of Object.values(cache)) {
    const prompt = c.cachedTokens + c.freshInputTokens + c.cacheWriteTokens;
    c.hitRatio = prompt > 0 ? Math.round((c.cachedTokens / prompt) * 1000) / 1000 : null;
  }
  // No router meant a trial for the local endpoint: it says nothing about fallbacks.
  const experiments = rows.filter((r) => r.outcome === 'experiment');
  const candidates = requests.local - experiments.filter((r) => r.target === 'local').length + events;
  return {
    hours: history?.hours ?? 0, truncated: Boolean(history?.truncated), available: Boolean(history?.available),
    rows: all.length, recorded: rows.length, backfilled: all.length - rows.length, derived,
    requests, experiments: experiments.length,
    fallback: { events, candidates, pctOfCandidates: pct(events, candidates), pctOfRequests: pct(events, rows.length) },
    reasons,
    cache,
  };
}
