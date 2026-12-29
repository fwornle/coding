/**
 * lib/lsl/token/token-db.mjs
 *
 * Phase 69, Plan 69-02, Task 1 — the ONLY host-side file that touches the
 * proxy-owned `.data/llm-proxy/token-usage.db`. A best-effort, never-throw
 * second-writer INSERT helper for the Claude / Copilot token adapters.
 *
 * Design (locked decisions):
 *   - D-06 (id-collision avoidance): adapter rows use a DISTINCT adapter
 *     `user_hash` (`cladpt` / `copadt`) so the second writer's `MAX(id)+1`
 *     never races the proxy's in-memory id counter. Both match the proxy's
 *     `/^[a-z][a-z0-9]{5}$/` charset (token-usage.ts:46-47).
 *   - D-07 (WAL coexistence): open the DB and immediately set
 *     `busy_timeout = 5000` (per-connection — the proxy sets WAL globally).
 *   - D-08 (best-effort): a locked DB / malformed row NEVER throws out of
 *     `insertTokenRow` — it catches, writes a `[token-adapter]` stderr line,
 *     and returns false. An emission failure can never crash the LSL path.
 *
 * Security:
 *   - V5 / SQL-injection (T-69-sql): every value is bound via a `?`
 *     placeholder — model name / task_id are NEVER interpolated into SQL.
 *   - T-69-nan: every numeric column is coalesced `?? 0`, every TEXT `?? ''`,
 *     and `overhead_ms ?? null` (better-sqlite3 rejects `undefined`).
 *
 * Analogs:
 *   - INSERT shape + logCall discipline: _work/rapid-llm-proxy/src/token-usage.ts
 *     (insertStmt L574-581, id seed L588-595, logCall L788-824).
 *   - Host-side open: scripts/backfill-task-id-by-timestamp.mjs:38-44.
 */

import process from 'node:process';
import { openDb } from '../../proxy/proxy-paths.cjs';

/**
 * Distinct adapter `user_hash` constants (D-06). Both match the proxy's
 * `/^[a-z][a-z0-9]{5}$/` validation (token-usage.ts:47) so they are valid
 * in the composite `(user_hash, id)` PK, yet isolated from the proxy's hash.
 */
export const ADAPTER_USER_HASH_CLAUDE = 'cladpt';
export const ADAPTER_USER_HASH_COPILOT = 'copadt';
// OpenCode foreground adapter hash (Phase 85). Used ONLY for opencode sessions
// whose backend provider BYPASSES the rapid-llm-proxy (e.g. github-copilot) —
// proxy-routed opencode (provider=anthropic) is already in token_usage and is
// NEVER emitted by the adapter (the no-double-count invariant, provider-gated).
export const ADAPTER_USER_HASH_OPENCODE = 'opnadt';
// VS Code's built-in Copilot Chat, rebuilt from its chat-session files. Nothing
// else records those calls (they never pass a proxy), so no wire row competes.
export const ADAPTER_USER_HASH_VSCODE = 'vscadt';

/**
 * The 23-column INSERT — the base 21 (token-usage.ts:574-581) PLUS the two cache
 * columns (cache_read_tokens / cache_write_tokens) this adapter adds idempotently via
 * ensureCacheColumns. Column order is load-bearing — the positional binds in
 * `insertTokenRow` mirror it exactly. cache_* are surfaced SEPARATELY from total_tokens
 * (which stays input+output) so cheap cache-reads are not conflated with fresh input.
 */
const BASE_COLUMNS = [
  'id', 'timestamp', 'provider', 'model', 'process', 'subscription',
  'input_tokens', 'output_tokens', 'total_tokens', 'latency_ms',
  'prompt_preview', 'tokens_estimated', 'user_hash', 'model_raw', 'overhead_ms',
  'agent', 'task_id', 'tool_call_id', 'parent_call_id', 'granularity_tier', 'reasoning_tokens',
  'cache_read_tokens', 'cache_write_tokens',
];

/**
 * Routing attribution, appended when the proxy's schema carries these columns.
 *
 * WHY AN ADAPTER WRITES THEM AT ALL. These columns exist because the proxy fills
 * them on the way past — they describe a routing decision the proxy made. An
 * adapter row, by construction, describes a call that NEVER WENT PAST THE PROXY:
 * that is the entire reason the adapter reconstructs it. So the adapter has no
 * decision to record, left them at their `DEFAULT ''`, and that is where the
 * rows disappeared.
 *
 * The routing dashboard's "Recent decisions" table filters on
 * `routing_source` being non-empty — reasonably, since a row with no attribution
 * has nothing to show in a decisions table. The consequence was that opencode
 * traffic on a direct provider was invisible there. Not filtered out as
 * uninteresting: absent, with nothing on the page to say so, while the same
 * calls were plainly present in the totals above it.
 *
 * "Bypassed the proxy" IS the decision worth recording, so the adapter records
 * it — see DIRECT_ROUTING_SOURCE.
 */
const ROUTING_COLUMNS = [
  'route_key', 'route_band', 'route_step',
  'offloaded_from', 'chain_position', 'attempt_trail', 'routing_source',
];

/**
 * Exported so tests can assert against THIS list rather than a copy of it.
 * A duplicated column list drifts the moment one is extended, and the failure
 * it produces — a test that still passes while the adapter stopped writing a
 * column — is the one worth designing against.
 */
export { ROUTING_COLUMNS };

/**
 * `project` — the repo the call was made for (rapid-llm-proxy token_usage.project,
 * coding's projectIdFor id). Probed separately from the routing columns: a proxy
 * that predates the column still gets every other field, and the row simply
 * carries no project. Same single-segment rule as the proxy's sanitizeProject.
 */
const PROJECT_COLUMN = 'project';
function projectValue(row) {
  const v = typeof row.project === 'string' ? row.project.trim() : '';
  return v && v.length <= 100 && v !== '.' && v !== '..' && /^[A-Za-z0-9._~@+-]+$/.test(v) ? v : '';
}

/**
 * `routing_source` for a call that never traversed the proxy.
 *
 * The column's other values are the proxy's own: 'live' (recorded as the
 * decision was made) and 'backfill' (re-derived afterwards by
 * rapid-llm-proxy/scripts/backfill-routing-decisions.mjs). Both mean the call
 * went through routing. 'direct' means it did not, and the provider on the row
 * is the one the AGENT picked for itself.
 *
 * Naming this rather than leaving it '' matters twice over. It makes these rows
 * visible where they belong, and it stops the backfill script — which selects
 * `WHERE routing_source = ''` — from later stamping them 'backfill', i.e. from
 * claiming a routing decision that never happened.
 */
export const DIRECT_ROUTING_SOURCE = 'direct';

/** Positional binds mirroring BASE_COLUMNS, in order. */
function baseValues(row, id, userHash) {
  return [
    id,
    text(row.timestamp),
    text(row.provider),
    text(row.model),
    text(row.process),
    text(row.subscription),
    num(row.input_tokens),
    num(row.output_tokens),
    num(row.total_tokens),
    num(row.latency_ms),
    text(row.prompt_preview),
    num(row.tokens_estimated),
    // user_hash MUST be the caller-supplied adapter constant (D-06) — never
    // coalesced to '' (that would violate the /^[a-z][a-z0-9]{5}$/ contract).
    userHash,
    text(row.model_raw ?? row.model),
    // better-sqlite3 rejects undefined; an explicit null is required.
    row.overhead_ms ?? null,
    text(row.agent),
    text(row.task_id),
    text(row.tool_call_id),
    text(row.parent_call_id),
    text(row.granularity_tier),
    num(row.reasoning_tokens),
    num(row.cache_read_tokens),
    num(row.cache_write_tokens),
  ];
}

/** Positional binds mirroring ROUTING_COLUMNS, in order. */
function routingValues(row) {
  return [
    text(row.route_key),
    text(row.route_band),
    num(row.route_step),
    text(row.offloaded_from),
    num(row.chain_position),
    text(row.attempt_trail),
    text(row.routing_source),
  ];
}

/**
 * The INSERT for THIS database, memoised per handle.
 *
 * The routing columns are the proxy's, added by its own migration, and the
 * adapter is the second writer on someone else's schema — so their presence is
 * a runtime fact, not an assumption. Naming a column that does not exist would
 * turn every adapter insert into a hard error and lose the token accounting the
 * adapter exists to provide, which is a far worse failure than an unattributed
 * row. Probed once per open; a DB without them behaves exactly as before.
 */
const _insertShape = new WeakMap();
function insertShapeFor(db) {
  let shape = _insertShape.get(db);
  if (shape) return shape;
  let hasRouting = false;
  let hasProject = false;
  try {
    const cols = new Set(db.prepare('PRAGMA table_info(token_usage)').all().map((c) => c.name));
    hasRouting = ROUTING_COLUMNS.every((c) => cols.has(c));
    hasProject = cols.has(PROJECT_COLUMN);
  } catch {
    hasRouting = false; // unreadable schema → base columns only
  }
  const columns = [
    ...BASE_COLUMNS,
    ...(hasRouting ? ROUTING_COLUMNS : []),
    ...(hasProject ? [PROJECT_COLUMN] : []),
  ];
  shape = {
    hasRouting,
    hasProject,
    sql: `INSERT INTO token_usage (\n  ${columns.join(', ')}\n) VALUES (${columns.map(() => '?').join(', ')})`,
  };
  _insertShape.set(db, shape);
  return shape;
}

/**
 * Idempotently add the cache-token columns to an existing token_usage table. The DB is
 * created + owned by the rapid-llm-proxy (whose base schema lacks these), so the adapter
 * adds them here on open. SQLite `ADD COLUMN` is instant and backward-compatible: the
 * proxy's own INSERTs omit these columns and get the DEFAULT 0; readers `SELECT` them
 * explicitly. Wrapped per-column in try/catch → a "duplicate column" error (already added)
 * is swallowed, so this is safe to run on every open. Never throws.
 *
 * @param {import('better-sqlite3').Database} db an open read-WRITE handle
 */
export function ensureCacheColumns(db) {
  for (const col of ['cache_read_tokens', 'cache_write_tokens']) {
    try {
      db.exec(`ALTER TABLE token_usage ADD COLUMN ${col} INTEGER NOT NULL DEFAULT 0`);
    } catch {
      // Column already exists (or table missing) — idempotent no-op.
    }
  }
}

/**
 * The id-allocation seed (token-usage.ts:588-595) — per-`user_hash` MAX(id)+1.
 * Because the adapter uses a DISTINCT hash, this never races the proxy counter.
 */
const NEXT_ID_SQL =
  'SELECT COALESCE(MAX(id), 0) + 1 AS next FROM token_usage WHERE user_hash = ?';

/** Coalesce a numeric field to 0 (NOT-NULL numeric columns, V5 / T-69-nan). */
function num(v) {
  return v ?? 0;
}

/** Coalesce a TEXT field to '' (NOT-NULL TEXT columns). */
function text(v) {
  return v ?? '';
}

/**
 * Open `token-usage.db` as a SECOND writer (the proxy daemon is writer #1).
 *
 * Uses `{ fileMustExist: true }` (the adapter never creates the proxy DB), and
 * immediately sets `busy_timeout = 5000` (D-07 — per-connection setting; the
 * proxy enables WAL globally). Re-asserting `journal_mode = wal` is harmless,
 * so we do not — the proxy owns the global pragma.
 *
 * @param {string} dbPath absolute path to token-usage.db
 * @returns {import('better-sqlite3').Database} an open better-sqlite3 handle
 */
export function openTokenDb(dbPath) {
  const db = openDb(dbPath, { fileMustExist: true });
  db.pragma('busy_timeout = 5000');
  ensureCacheColumns(db); // idempotent — add cache_read/write columns if the proxy schema lacks them
  return db;
}

/**
 * Best-effort INSERT of a single adapter token row (D-08 — NEVER throws).
 *
 * Allocates the row id via `MAX(id)+1` within the row's adapter `user_hash`
 * space, then runs the verbatim 21-column INSERT with parameterized `?`
 * placeholders only. Every numeric field is coalesced `?? 0`, every TEXT
 * `?? ''`, and `overhead_ms ?? null` (better-sqlite3 rejects `undefined`).
 *
 * On ANY failure (locked DB, closed handle, malformed row) it writes a
 * `[token-adapter] insert failed (non-fatal): <msg>` line to stderr and
 * returns false — the emission failure never propagates into ingestion.
 *
 * WR-05 (re-review): the MAX(id)+1 → INSERT pair is not atomic, and a
 * concurrent proxy write into the SAME adapter hash space (the tap stamps
 * `cladpt`; post-83-09 the shim stamps `copadt`/`opcadt`/`mstadt`) between the
 * SELECT and the INSERT raises SQLITE_CONSTRAINT on the composite PK. That row
 * was previously silently dropped. The INSERT now runs a bounded
 * recompute-and-retry (the proxy logCall's D-11 discipline): a constraint
 * error that is NOT a `(user_hash, tool_call_id)` duplicate (probe-
 * disambiguated) recomputes MAX(id)+1 and retries; a genuine request-id
 * duplicate is dropped (return false, dedup semantics — never double-count).
 *
 * @param {import('better-sqlite3').Database} db handle from openTokenDb
 * @param {object} row a TokenUsageRow-shaped object (user_hash is one of the
 *   two adapter constants)
 * @returns {boolean} true on success, false on any handled failure
 */
const INSERT_ID_RETRY_ATTEMPTS = 3;

export function insertTokenRow(db, row) {
  try {
    const userHash = row.user_hash;
    const shape = insertShapeFor(db);

    for (let attempt = 1; attempt <= INSERT_ID_RETRY_ATTEMPTS; attempt += 1) {
      // Recomputed EVERY attempt — a lost race means another writer took the id.
      const seed = db.prepare(NEXT_ID_SQL).get(userHash);
      const id = seed ? seed.next : 1;

      try {
        db.prepare(shape.sql).run(
          ...baseValues(row, id, userHash),
          ...(shape.hasRouting ? routingValues(row) : []),
          ...(shape.hasProject ? [projectValue(row)] : []),
        );
        return true;
      } catch (err) {
        const isConstraint =
          err && typeof err.code === 'string' && err.code.startsWith('SQLITE_CONSTRAINT');
        if (!isConstraint) throw err; // non-constraint → outer catch (locked/closed/malformed)

        // Probe-disambiguation (D-11): a `(user_hash, tool_call_id)` duplicate
        // (partial-unique index) is a genuine dedup hit — drop, never retry.
        const tcid = row.tool_call_id;
        if (typeof tcid === 'string' && tcid.length > 0) {
          const dup = db
            .prepare('SELECT 1 FROM token_usage WHERE user_hash = ? AND tool_call_id = ? LIMIT 1')
            .get(userHash, tcid);
          if (dup) return false; // concurrent duplicate request-id — dedup drop
        }

        // Composite-PK id collision (a concurrent writer won MAX(id)+1) —
        // recompute and retry; give up (outer catch) after the final attempt.
        if (attempt === INSERT_ID_RETRY_ATTEMPTS) throw err;
      }
    }
    return false; // unreachable (loop returns or throws) — defensive
  } catch (err) {
    process.stderr.write(
      `[token-adapter] insert failed (non-fatal): ${err.message}\n`,
    );
    return false;
  }
}

/**
 * The dedup probe (Pitfall 4 / T-69-id) — the SAME parameterized
 * `(user_hash, tool_call_id)` natural-key check the sweep path uses. A row that
 * already exists is a dedup HIT so the live hook can fire repeatedly over a
 * growing session without re-inserting earlier exchanges (CR-01: O(n²)
 * inflation). It now SELECTs the cache/reasoning columns (not `SELECT 1`) so the
 * caller can decide between a merge-on-cache enrich and a genuine-duplicate drop
 * (Phase 82-04) — the probe row's truthiness is still the hit signal.
 */
const DEDUP_SQL =
  'SELECT cache_read_tokens, cache_write_tokens, reasoning_tokens FROM token_usage WHERE user_hash = ? AND tool_call_id = ? LIMIT 1';

/**
 * The merge-on-cache in-place enrich (Phase 82-04). Parameterized `?` binds only
 * (T-82-04-02) — every value is num()-coalesced by the caller. `reasoning_tokens
 * = MAX(reasoning_tokens, ?)` deliberately preserves a transcript-first
 * reasoning count when a later cache-bearing tap row carries reasoning=0.
 */
const MERGE_ON_CACHE_SQL =
  'UPDATE token_usage SET cache_read_tokens = ?, cache_write_tokens = ?, reasoning_tokens = MAX(reasoning_tokens, ?) WHERE user_hash = ? AND tool_call_id = ?';

/**
 * The task_id the earlier rows of a Copilot session were filed under, or ''. A
 * resumed session gets a row per closing (copilot-token-rows.mjs); one written
 * without a task_id would leave its session.
 *
 * @param {object} db
 * @param {{user_hash: string, tool_call_id: string}} row keyed `<session>:<model>[:<n>]`
 */
export function taskIdOfCopilotSession(db, row) {
  const session = String(row.tool_call_id || '').split(':')[0];
  if (!session) return '';
  try {
    // ';' is the character after ':' — the range is every key of this session.
    return db.prepare(`SELECT task_id FROM token_usage
      WHERE user_hash = ? AND tool_call_id >= ? AND tool_call_id < ? AND task_id <> '' LIMIT 1`)
      .get(row.user_hash, `${session}:`, `${session};`)?.task_id ?? '';
  } catch {
    return '';
  }
}

/** The CLI's clock and the proxy's for the end of one call: milliseconds apart when measured. */
const SAME_CALL_MS = 30_000;

/**
 * Which calls of a Copilot session the proxy recorded, for buildCopilotTokenRows
 * (`proxyMetered`): a call of the same prompt and output tokens at the same
 * moment. Each recorded row answers for one call, so make one lookup per session.
 *
 * @param {object} db
 * @returns {(call: {timestamp: string, prompt: number, output: number}) => boolean}
 */
export function proxyMeteredCalls(db) {
  const taken = new Set();
  return ({ timestamp, prompt, output }) => {
    const t = Date.parse(timestamp);
    if (!Number.isFinite(t) || !(prompt > 0)) return false;
    try {
      const hit = db.prepare(`SELECT rowid AS id FROM token_usage
        WHERE timestamp BETWEEN ? AND ? AND agent = 'copilot' AND granularity_tier = 'per-llm-call'
          AND process NOT LIKE 'token-adapter-%'
          AND input_tokens + cache_read_tokens + cache_write_tokens = ? AND output_tokens = ?
        ORDER BY timestamp`)
        .all(new Date(t - SAME_CALL_MS).toISOString(), new Date(t + SAME_CALL_MS).toISOString(), prompt, output)
        .find((r) => !taken.has(r.id));
      if (hit) taken.add(hit.id);
      return Boolean(hit);
    } catch (err) {
      process.stderr.write(`[token-adapter] proxy call lookup failed (non-fatal): ${err.message}\n`);
      return false;
    }
  };
}

/** The proxy's row of a call ends within milliseconds of the CLI's usage record (7-22 ms measured). */
const LINK_CALL_MS = 2_000;
const SESSION_UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/**
 * File the proxy's rows of a Copilot session under it where they carry no
 * task_id. The CLI writes its session log only at the first prompt, so the calls
 * made before the reconciler's next poll are stored without one; so are those of
 * two sessions running at once. The session's usage records say which rows are
 * its own: the same prompt and output tokens at the same moment.
 *
 * A row that has a task_id keeps it. A session with calls under a deliberate span
 * (an experiment, a manual measurement) is left as it is: its other calls would
 * become a run of their own.
 *
 * @param {object} db
 * @param {string} sessionId
 * @param {Array<{timestamp: string, prompt: number, output: number}>} calls the session's usage records
 * @returns {number} rows linked
 */
export function linkCopilotCalls(db, sessionId, calls) {
  if (!sessionId) return 0;
  try {
    const candidates = db.prepare(`SELECT rowid AS id, timestamp, task_id FROM token_usage
      WHERE timestamp BETWEEN ? AND ? AND agent = 'copilot' AND granularity_tier = 'per-llm-call'
        AND process NOT LIKE 'token-adapter-%'
        AND input_tokens + cache_read_tokens + cache_write_tokens = ? AND output_tokens = ?`);
    const own = new Map();
    for (const { timestamp, prompt, output } of calls) {
      const t = Date.parse(timestamp);
      if (!Number.isFinite(t) || !(prompt > 0)) continue;
      const away = (r) => Math.abs(Date.parse(r.timestamp) - t);
      const [row] = candidates
        .all(new Date(t - LINK_CALL_MS).toISOString(), new Date(t + LINK_CALL_MS).toISOString(), prompt, output)
        .filter((r) => !own.has(r.id))
        .sort((a, b) => away(a) - away(b));
      if (row) own.set(row.id, row.task_id);
    }
    if ([...own.values()].some((id) => id && !SESSION_UUID.test(id))) return 0;
    const link = db.prepare("UPDATE token_usage SET task_id = ? WHERE rowid = ? AND task_id = ''");
    let linked = 0;
    for (const [id, taskId] of own) if (!taskId) linked += Number(link.run(sessionId, id).changes);
    return linked;
  } catch (err) {
    process.stderr.write(`[token-adapter] linking copilot calls failed (non-fatal): ${err.message}\n`);
    return 0;
  }
}

/**
 * Best-effort idempotent INSERT with merge-on-cache (D-08 — NEVER throws). Runs
 * the parameterized `(user_hash, tool_call_id)` dedup probe. On a MISS it
 * inserts. On a HIT it no longer blindly drops the incoming row
 * (first-writer-wins): if the existing row is cache-less
 * (cache_read + cache_write === 0) AND the incoming row carries cache data OR
 * nonzero reasoning, it ENRICHES the existing row in place (Phase 82-04 — a
 * cache-less tap row must no longer permanently shadow the richer cladpt
 * transcript row). If the existing row already carries cache, or the incoming
 * row adds nothing, the incoming row is still dropped (return false) so a
 * genuine duplicate never double-counts. Shared by BOTH live hooks (Claude +
 * Copilot) so the live path is idempotent across repeated `onTokenRow` firings.
 *
 * Per-turn rows (`tool_call_id = base`) and per-reasoning-step rows
 * (`tool_call_id = base:reason:N`) carry DISTINCT tool_call_ids, so they never
 * dedup against each other.
 *
 * IN-03 degeneracy guard: a row whose `tool_call_id` is the empty string would
 * make the dedup key collapse unrelated rows into one bucket (any two empty-id
 * rows look identical). For such rows we SKIP the dedup probe and insert
 * unconditionally — better a possible duplicate than silently dropping
 * unrelated turns. A non-empty id always takes the dedup path.
 *
 * @param {import('better-sqlite3').Database} db handle from openTokenDb
 * @param {object} row a TokenUsageRow-shaped object
 * @returns {boolean} true if a row was inserted OR enriched in place, false if
 *   dropped (genuine duplicate) or on any handled failure
 */
/**
 * The reconcile request-id probe (Phase 83-03, D-04). Unlike DEDUP_SQL — which
 * keys on the natural dedup key `(user_hash, tool_call_id)` — this probes on
 * `tool_call_id` ALONE. A wire row (proxy-tap hash) and its transcript
 * counterpart (`cladpt` / `copadt`) carry DIFFERENT `user_hash` BY DESIGN, so
 * the reconcile matcher MUST join across the hash boundary on the upstream
 * request-id (== `tool_call_id`). It returns the full reconciled column set so
 * the caller can BOTH compute per-field deltas AND locate the wire row to
 * enrich. CR-01 (re-review): it also selects `rowid AS rid` — the ROW IDENTITY
 * the reconcile loop's snapshot/consumed-set scoping keys on. The bare `id`
 * column is NOT unique (composite PK `(user_hash, id)` — per-hash sequences
 * collide across cladpt/copadt/machine hashes), so `ORDER BY rowid` makes the
 * earliest-INSERTED (wire) row the deterministic winner when more than one row
 * shares the request-id (pre-merge tap + adapter rows).
 */
const RECONCILE_PROBE_SQL =
  'SELECT rowid AS rid, id, tool_call_id, model, timestamp, input_tokens, output_tokens, ' +
  'reasoning_tokens, cache_read_tokens, cache_write_tokens, parent_call_id, granularity_tier ' +
  'FROM token_usage WHERE tool_call_id = ? ORDER BY rowid LIMIT 1';

/**
 * The widened reconcile gap-fill UPDATE (Phase 83-03, D-04). Fills ONLY the
 * fields the wire row lacks and NEVER lowers/overwrites an authoritative wire
 * count:
 *   - reasoning_tokens = MAX(reasoning_tokens, ?) — a nonzero wire value wins;
 *   - granularity_tier / parent_call_id = COALESCE(NULLIF(col, ''), ?) — a
 *     non-empty wire value wins, a wire-empty field fills from the transcript;
 *   - cache_read/write = CASE WHEN (cache_read + cache_write) = 0 THEN ? ELSE col
 *     END — the cache split fills ONLY when the wire row is entirely cache-less;
 *     a wire row that already carries cache is left byte-for-byte untouched.
 *   - task_id = CASE WHEN task_id = '' THEN ? ELSE task_id END (Phase 83-08, CR-03)
 *     — an interactive-launch wire row (agent launched without TASK_ID sends a
 *     blank x-task-id, and D-08's no-inherit rule stamps task_id='' on it) is
 *     stamped with the SPAN task_id at reconcile time. This is a SPAN-SCOPED stamp
 *     applied ONLY to a row already matched by tool_call_id to a span transcript
 *     row — NOT ambient inheritance. An already-bound (non-empty) task_id is NEVER
 *     overwritten, so no cross-span leakage is possible.
 * SQLite evaluates every RHS against the OLD row, so both cache assignments read
 * the pre-update sum — the wire-authoritative invariant holds (D-04).
 */
const RECONCILE_GAP_FILL_SQL =
  'UPDATE token_usage SET ' +
  'reasoning_tokens = MAX(reasoning_tokens, ?), ' +
  "granularity_tier = COALESCE(NULLIF(granularity_tier, ''), ?), " +
  "parent_call_id = COALESCE(NULLIF(parent_call_id, ''), ?), " +
  'cache_read_tokens = CASE WHEN (cache_read_tokens + cache_write_tokens) = 0 THEN ? ELSE cache_read_tokens END, ' +
  'cache_write_tokens = CASE WHEN (cache_read_tokens + cache_write_tokens) = 0 THEN ? ELSE cache_write_tokens END, ' +
  "task_id = CASE WHEN task_id = '' THEN ? ELSE task_id END " +
  'WHERE tool_call_id = ?';

/**
 * Locate the wire row for a request-id ACROSS user_hash boundaries (D-04). Keyed
 * on `tool_call_id` ALONE via RECONCILE_PROBE_SQL — the reconcile matcher's
 * cross-key join. Best-effort (D-08 / T-83-03-03): a degenerate/empty id or ANY
 * DB error returns `null` (never throws, never collapses the whole table).
 *
 * @param {import('better-sqlite3').Database} db handle from openTokenDb
 * @param {string} toolCallId the upstream request-id
 * @returns {object|null} the wire row's reconciled columns, or null on miss/error
 */
export function probeWireRowByRequestId(db, toolCallId) {
  try {
    if (typeof toolCallId !== 'string' || toolCallId.length === 0) return null;
    return db.prepare(RECONCILE_PROBE_SQL).get(toolCallId) ?? null;
  } catch (err) {
    process.stderr.write(
      `[reconcile] request-id probe failed (non-fatal): ${err.message}\n`,
    );
    return null;
  }
}

/**
 * Fill-gaps-only enrich of the wire row keyed on `tool_call_id` (D-04). Wire
 * counts are authoritative and NEVER decrease/overwrite — only wire-empty gap
 * fields fill (see RECONCILE_GAP_FILL_SQL). Parameterized `?` binds only
 * (T-83-03-01) — every value is num()/text()-coalesced, model/id never
 * interpolated. Best-effort (D-08 / T-83-03-03): a degenerate id or ANY DB error
 * returns `false` (never throws).
 *
 * @param {import('better-sqlite3').Database} db handle from openTokenDb
 * @param {string} toolCallId the wire row's tool_call_id (the enrich key)
 * @param {object} fields transcript-supplied gap values
 *   ({reasoning_tokens, granularity_tier, parent_call_id, cache_read_tokens,
 *   cache_write_tokens, task_id}); `task_id` backfills a task_id='' wire row only (CR-03)
 * @returns {boolean} true if the wire row was matched by the UPDATE, false on
 *   degenerate id / no matching row / handled error
 */
export function reconcileGapFill(db, toolCallId, fields = {}) {
  try {
    if (typeof toolCallId !== 'string' || toolCallId.length === 0) return false;
    const info = db.prepare(RECONCILE_GAP_FILL_SQL).run(
      num(fields.reasoning_tokens),
      text(fields.granularity_tier),
      text(fields.parent_call_id),
      num(fields.cache_read_tokens),
      num(fields.cache_write_tokens),
      // CR-03 (83-08): span task_id backfill — bound at the position of the new
      // `task_id = CASE WHEN task_id = '' THEN ? ...` SET clause (before the WHERE).
      text(fields.task_id),
      toolCallId,
    );
    return info.changes > 0;
  } catch (err) {
    process.stderr.write(
      `[reconcile] gap-fill failed (non-fatal): ${err.message}\n`,
    );
    return false;
  }
}

export function insertTokenRowDeduped(db, row) {
  try {
    const toolCallId = row.tool_call_id;
    // IN-03: empty/non-string tool_call_id → skip dedup, insert directly so we
    // never collapse unrelated empty-key rows into a single dedup bucket.
    if (typeof toolCallId === 'string' && toolCallId.length > 0) {
      const existing = db.prepare(DEDUP_SQL).get(row.user_hash, toolCallId);
      if (existing) {
        // Dedup HIT. Merge-on-cache (Phase 82-04): enrich a cache-less existing
        // row in place instead of dropping the richer incoming row. The UPDATE
        // fires ONLY when the existing row is cache-less (sum === 0), so it is
        // an overwrite-once — never additive (T-82-04-01, no double-count).
        const existingCacheLess =
          num(existing.cache_read_tokens) + num(existing.cache_write_tokens) === 0;
        const incomingHasCache =
          num(row.cache_read_tokens) + num(row.cache_write_tokens) > 0;
        const incomingHasReasoning = num(row.reasoning_tokens) > 0;
        if (existingCacheLess && (incomingHasCache || incomingHasReasoning)) {
          db.prepare(MERGE_ON_CACHE_SQL).run(
            num(row.cache_read_tokens),
            num(row.cache_write_tokens),
            num(row.reasoning_tokens),
            row.user_hash,
            toolCallId,
          );
          return true;
        }
        // Existing row already carries cache, or incoming adds nothing →
        // genuine duplicate, drop it (no double-count).
        return false;
      }
    }
    return insertTokenRow(db, row);
  } catch (err) {
    process.stderr.write(
      `[token-adapter] dedup probe failed (non-fatal): ${err.message}\n`,
    );
    // Best-effort: fall back to a plain insert rather than dropping the row.
    return insertTokenRow(db, row);
  }
}
