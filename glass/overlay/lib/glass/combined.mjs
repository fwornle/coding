// lib/glass/combined.mjs — glass's figures together with coding's, on a machine
// where both are installed.
//
// coding's proxy records this machine's other LLM traffic (its background jobs,
// agents started without glass) in a token DB of its own, so glass's figures
// alone read low next to the account's bill. The usage views can read both: a
// second, read-only connection on glass's DB attaches coding's (read-only too —
// SQLite refuses any write through it) and shadows `token_usage` with a TEMP
// VIEW over the two. The proxy's queries name the table unqualified, so they
// read the union unchanged.
//
// A call glass forwards through coding's proxy is recorded by both, and coding
// files it under glass's session id (coexist.mjs). The view keeps glass's row
// and drops coding's copy of any task id glass has; coding-only rows — its own
// work, and glass sessions from before this glass home existed — are kept. An
// empty task id (an unbound call) is nobody's session, so it never matches.
//
// coding also rebuilds sessions from the agents' own files (its opencode and
// Copilot CLI adapters, process token-adapter-*), and those copies carry coding's
// ids, not glass's: an opencode session glass measured on the wire came back as
// a second, unbound set of rows (2026-10-10: 113 calls twice, the Copilot tile
// €11 above GitHub's own figure). Such a row is dropped when a glass session of
// the same agent ran in the same project at that time (its first to last call,
// ±2 min — an adapter stamps the message, the wire the response). Rows coding
// saw on a wire, and adapter rows of another project — a second session at the
// same time, outside glass — are kept.
//
// A Copilot CLI session is rebuilt as its totals, one row per model stamped when
// the CLI closed. That test misses it twice over: the CLI may be closed hours after
// its last call, and outside a repo coding files no project where glass files the
// folder's name. The totals identify it instead: such a session is also dropped when
// a glass session of the same agent, in the same project or one coding could not
// name, had finished its calls by then and measured the same tokens. The wire may
// read slightly more: the CLI leaves its own side calls (1-2k tokens) out of them.
// Each conversation started with /new inside one glass session is a CLI session of
// its own, all stamped at the end: those are the ones whose totals are exactly the
// sum of consecutive main calls of the glass session.
// Totals differ when glass measured a call the CLI does not count, such as a failed
// one it retried, and when the session was resumed outside glass, or began there. The
// CLI logs each call it counts (its session-store.db), so a session is also dropped
// when glass measured any of those calls (same tokens, same moment), and the logged
// calls glass did not measure are added in its place, one row each. Under
// --no-intercept glass has the CLI's totals too, one row per closing with coding's
// key: that row is dropped from coding's, and stands for the calls it sums. That log is read once a minute and copied, never held open: its schema and
// its file are the CLI's. A session run elsewhere on the same session-state folder, as in
// coding's agent box, is in no log here; its own events.jsonl lists the same calls.
// Without either, the totals decide alone, and the views say so
// (`copilotLogProblem`): the daemon's log, glass doctor and the usage pages.
//
// cost.json `includeCoding: false` switches it off (it is on when absent).
//
// The offload target is one account under one name. Another router may send to
// the same machine under its own: coding's proxy names the cluster by its
// routing config, glass by the target's name, so the views showed it twice. A
// provider with any row that reached the target's host is that endpoint (the
// rule glass-ui's targetAliases uses), and all its rows are read as the target's
// — also the ones sent to its earlier addresses.
//
// VS Code's Copilot Chat rows (agent `vscode`) are estimates read from its chat
// history, not calls measured on a wire; `includeVscode: false` leaves them out
// of the same views, with or without coding's figures.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const { openDb } = createRequire(import.meta.url)('../../proxy/proxy-bridge/db-open.cjs');

const DB_REL = path.join('var', 'llm-proxy', 'token-usage.db');

/**
 * coding's token DB on this machine, or null. GLASS_CODING_TOKEN_DB names it
 * outright; else the most recently written of ~/.coding/data/<scope>/ (one per
 * coding scope). Not CODING_DATA_HOME: the daemon sets that to its own data dir
 * for the coding libraries it ships (home.mjs daemonEnv).
 */
export function codingTokenDb(env = process.env, home = os.homedir()) {
  const exists = (f) => { try { return fs.statSync(f).isFile(); } catch { return false; } };
  if (env.GLASS_CODING_TOKEN_DB) return exists(env.GLASS_CODING_TOKEN_DB) ? path.resolve(env.GLASS_CODING_TOKEN_DB) : null;
  const root = path.join(home, '.coding', 'data');
  let scopes = [];
  try { scopes = fs.readdirSync(root); } catch { return null; }
  // The WAL is where a live proxy writes; the DB file's mtime moves only at a checkpoint.
  const written = (f) => Math.max(...[f, `${f}-wal`].map((x) => { try { return fs.statSync(x).mtimeMs; } catch { return 0; } }));
  const found = scopes.map((s) => path.join(root, s, DB_REL)).filter(exists);
  return found.sort((a, b) => written(b) - written(a))[0] ?? null;
}

/** The Copilot CLI's own database, or null: COPILOT_HOME, else ~/.copilot. */
export function copilotStoreDb(env = process.env, home = os.homedir()) {
  const f = path.join(env.COPILOT_HOME || path.join(home, '.copilot'), 'session-store.db');
  return fs.existsSync(f) ? f : null;
}

const REBUILT_COPILOT = `process = 'token-adapter-copilot' AND granularity_tier = 'per-session-aggregate' AND COALESCE(task_id, '') <> ''`;

/** glass's rows of the same kind: a --no-intercept session, read from the CLI's files. */
const GLASS_CLOSING = `agent = 'copilot' AND task_id LIKE 'glass-%' AND granularity_tier = 'per-session-aggregate' AND tool_call_id <> ''`;

/** An id the Copilot CLI gave a session; experiments file theirs under names of their own. */
const CLI_SESSION = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** Looks in a row that may find the CLI writing its log before that is a problem. */
const BUSY_LOOKS = 5;

/** A call logged just after the closing that counts it. */
const CLOSING_LAG_MS = 1000;

/** The two clocks of one call: the CLI's end of it and glass's (milliseconds apart when measured). */
const SAME_CALL_MS = 30_000;

/** Copilot's timestamps: ISO, or SQLite's `YYYY-MM-DD HH:MM:SS` in UTC (the column's default). */
const storeMs = (t) => Date.parse(/T/.test(t) ? t : `${String(t).replace(' ', 'T')}Z`);

/** session file → what was read from it, while its size and time stay the same. */
const eventCalls = new Map();

/**
 * The calls a session's events.jsonl lists (`session.usage_record`), as rows of the call
 * log; [] without one. Only for an id the CLI gave: it names a folder.
 */
function callsOfEvents(stateDir, id) {
  if (!CLI_SESSION.test(id)) return [];
  const file = path.join(stateDir, id, 'events.jsonl');
  let stamp;
  try { const st = fs.statSync(file); stamp = `${st.size}:${st.mtimeMs}`; } catch { return []; }
  const known = eventCalls.get(file);
  if (known?.stamp === stamp) return known.calls;
  const calls = [];
  try {
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      if (!line.includes('"session.usage_record"')) continue;
      let e;
      try { e = JSON.parse(line); } catch { continue; } // the CLI may be writing it
      const u = e.type === 'session.usage_record' ? e.data?.usage : null;
      if (!(u?.inputTokens > 0)) continue;
      calls.push({
        created_at: e.timestamp, model: u.model, prompt: u.inputTokens, output: u.outputTokens ?? 0,
        cacheRead: u.cacheReadTokens ?? 0, cacheWrite: u.cacheWriteTokens ?? 0, reasoning: u.reasoningTokens ?? 0,
      });
    }
  } catch { return []; }
  eventCalls.set(file, { stamp, calls });
  return calls;
}

/**
 * Fill temp.measured_sessions with the Copilot sessions coding rebuilt of which glass
 * measured a call, and temp.unmeasured_calls with the calls of those sessions it did
 * not: the CLI's log against glass's rows, each logged call matched to one row.
 *
 * Only models coding has a row for: it leaves out calls its own proxy recorded (BYOK).
 * An unmeasured call is that row with the call's own time and tokens.
 *
 * Returns why the log cannot be relied on, or ''. A log the CLI stopped writing reads
 * fine, so the newest session with an id of the CLI's own must have calls in it, or in
 * its events.jsonl beside it.
 */
function readCallLog(db, storePath, columns) {
  const rebuilt = new Map(); // session → its models
  let newest = '';
  for (const { task_id: id, model } of db.prepare(`SELECT task_id, model FROM coding.token_usage WHERE ${REBUILT_COPILOT} ORDER BY timestamp`).all()) {
    rebuilt.set(id, (rebuilt.get(id) ?? new Set()).add(model));
    if (CLI_SESSION.test(id)) newest = id;
  }
  if (!rebuilt.size) return ''; // nothing to look up
  if (!storePath) return newest ? 'not found' : '';
  let stopped = false;
  const closings = new Map(); // session → the closings glass has as totals (--no-intercept)
  for (const c of db.prepare(`SELECT tool_call_id AS key, timestamp, model, input_tokens + cache_read_tokens + cache_write_tokens AS prompt
      FROM main.token_usage WHERE ${GLASS_CLOSING}`).all()) {
    const id = c.key.split(':')[0];
    closings.set(id, [...(closings.get(id) ?? []), { ...c, t: storeMs(c.timestamp) }]);
  }
  const sessions = [];
  const unmeasured = [];
  const stateDir = path.join(path.dirname(storePath), 'session-state');
  const store = openDb(storePath, { readonly: true, fileMustExist: true, timeout: 200 });
  try {
    const logged = store.prepare(`SELECT created_at, model, input_tokens AS prompt, output_tokens AS output,
        COALESCE(cache_read_tokens, 0) AS cacheRead, COALESCE(cache_write_tokens, 0) AS cacheWrite, COALESCE(reasoning_tokens, 0) AS reasoning
      FROM assistant_usage_events WHERE session_id = ? AND input_tokens > 0`);
    const measured = db.prepare(`SELECT id, user_hash FROM main.token_usage
      WHERE timestamp BETWEEN ? AND ? AND agent = 'copilot' AND task_id LIKE 'glass-%'
        AND granularity_tier <> 'per-session-aggregate'
        AND input_tokens + cache_read_tokens + cache_write_tokens = ? AND output_tokens = ?`);
    for (const [id, models] of rebuilt) {
      const taken = new Set();
      const left = [];
      let listed = logged.all(id);
      if (!listed.length) listed = callsOfEvents(stateDir, id);
      const calls = listed.map((c) => ({ ...c, t: storeMs(c.created_at) })).filter((c) => Number.isFinite(c.t)).sort((a, b) => a.t - b.t);
      if (id === newest) stopped = !calls.length;
      // A closing sums the last calls of its model before it, back to its total.
      const summed = new Set();
      for (const closing of closings.get(id) ?? []) {
        taken.add(closing.key);
        let rest = closing.prompt;
        for (const c of calls.filter((x) => x.model === closing.model && x.t <= closing.t + CLOSING_LAG_MS).reverse()) {
          if (rest <= 0) break;
          rest -= c.prompt;
          summed.add(c);
        }
      }
      for (const c of calls) {
        if (summed.has(c)) continue;
        const { t } = c;
        const hit = measured.all(new Date(t - SAME_CALL_MS).toISOString(), new Date(t + SAME_CALL_MS).toISOString(), c.prompt, c.output)
          .map((m) => `${m.user_hash}:${m.id}`).find((k) => !taken.has(k));
        if (hit) taken.add(hit);
        else if (models.has(c.model)) left.push({ ...c, id, at: new Date(t).toISOString() });
      }
      if (taken.size) { sessions.push(id); unmeasured.push(...left); }
    }
  } finally {
    store.close();
  }
  const values = {
    timestamp: (c) => c.at,
    input_tokens: (c) => Math.max(0, c.prompt - c.cacheRead - c.cacheWrite),
    output_tokens: (c) => c.output ?? 0,
    total_tokens: (c) => Math.max(0, c.prompt - c.cacheRead - c.cacheWrite) + (c.output ?? 0),
    cache_read_tokens: (c) => c.cacheRead,
    cache_write_tokens: (c) => c.cacheWrite,
    reasoning_tokens: (c) => c.reasoning,
    granularity_tier: () => 'per-llm-call',
  };
  const own = columns.filter((c) => values[c]);
  db.transaction(() => {
    db.exec('DELETE FROM temp.measured_sessions; DELETE FROM temp.unmeasured_calls');
    const session = db.prepare('INSERT INTO temp.measured_sessions (task_id) VALUES (?)');
    for (const id of sessions) session.run(id);
    const call = db.prepare(`INSERT INTO temp.unmeasured_calls (${columns.map((c) => `"${c}"`).join(', ')})
      SELECT ${columns.map((c) => (values[c] ? '?' : `"${c}"`)).join(', ')} FROM coding.token_usage
      WHERE ${REBUILT_COPILOT} AND task_id = ? AND model = ? LIMIT 1`);
    for (const c of unmeasured) call.run(...own.map((k) => values[k](c)), c.id, c.model);
  })();
  return stopped ? `no calls of the latest session, ${newest.slice(0, 8)}` : '';
}

const quoteSql = (s) => `'${String(s).replace(/'/g, "''")}'`;

/** The rows VS Code's Copilot Chat estimates came from (lsl/token/vscode-token-rows.mjs). */
export const VSCODE_AGENT = 'vscode';

/**
 * `token_usage` over `usage_rows`, the target's aliases read under its name.
 * Rows without an `upstream` column cannot say where they went: read as they are.
 *
 * Which providers those are takes a read of every row, so it is kept in a table:
 * returns the function that fills it again, at most every `recheckMs`.
 */
function nameTarget(db, columns, target, recheckMs) {
  const aliased = target && columns.includes('upstream') && columns.includes('provider');
  const list = columns.map((c) => (aliased && c === 'provider'
    ? `CASE WHEN provider IN (SELECT provider FROM temp.target_aliases)
         THEN ${quoteSql(target.name)} ELSE provider END AS provider`
    : `"${c}"`)).join(', ');
  db.exec(`CREATE TEMP VIEW token_usage AS SELECT ${list} FROM temp.usage_rows`);
  if (!aliased) return () => {};
  db.exec('CREATE TEMP TABLE target_aliases (provider TEXT PRIMARY KEY)');
  let readAt = 0;
  const read = () => {
    if (Date.now() - readAt < recheckMs) return;
    readAt = Date.now();
    // Only ever added to: a name that reached the target stays one of its names.
    db.prepare('INSERT OR IGNORE INTO temp.target_aliases SELECT DISTINCT provider FROM temp.usage_rows WHERE upstream = ?').run(target.host);
  };
  read();
  return () => { try { read(); } catch { /* busy: the names known so far, until the next look */ } };
}

/**
 * The offload target as the usage views name it: `{ name, host }`, or null
 * without a provider id or URL. `target.provider` is the id the offloader writes
 * on its rows (offload.mjs targetProviderId: "Team Box" → team-box); the daemon
 * supplies it, so this module, imported by the CLI too, does not load the
 * offloader and its classifier.
 */
export function offloadTargetOf(target) {
  if (!target?.provider || !target?.url) return null;
  try {
    const url = /^[a-z][a-z0-9+.-]*:\/\//i.test(target.url) ? target.url : `http://${target.url}`;
    const host = new URL(url).host;
    return host ? { name: String(target.provider), host } : null;
  } catch { return null; }
}

/**
 * A read-only handle ({ db }) whose `token_usage` is glass's rows plus coding's,
 * without coding's copies of glass sessions — glass's alone when `codingDbPath`
 * is null — and without VS Code's estimated rows when `vscode` is false. With an
 * offload `target` ({ name, host }), every provider that reached its host reads
 * as the target's name. Throws when either file cannot be opened.
 *
 * `refresh()` reads the Copilot CLI's call log for the sessions coding rebuilt, and which
 * providers reached the target, at most every `recheckMs`: a holder of the handle calls it before reading. `copilotLogProblem()`
 * is why that log could not be used at the last look, or ''.
 */
export function openCombined(glassDbPath, codingDbPath, { vscode = true, target = null, copilotStore = copilotStoreDb, recheckMs = 60_000 } = {}) {
  let refresh = () => {};
  let logProblem = '';
  const copilotLogProblem = () => logProblem;
  const db = openDb(glassDbPath, { readonly: true, fileMustExist: true });
  try {
    if (!codingDbPath) {
      db.exec(`
        CREATE TEMP VIEW usage_rows AS
          SELECT * FROM main.token_usage WHERE ${vscode ? '1' : `COALESCE(agent, '') <> ${quoteSql(VSCODE_AGENT)}`}
      `);
      refresh = nameTarget(db, db.prepare('PRAGMA main.table_info(token_usage)').all().map((r) => r.name), target, recheckMs);
      return { db, refresh, copilotLogProblem };
    }
    db.exec(`ATTACH DATABASE ${quoteSql(codingDbPath)} AS coding`);
    const cols = (schema) => db.prepare(`PRAGMA ${schema}.table_info(token_usage)`).all().map((r) => r.name);
    const theirs = new Set(cols('coding'));
    // The two schemas migrate on their own; read only the columns both have.
    const shared = cols('main').filter((c) => theirs.has(c)).map((c) => `"${c}"`).join(', ');
    if (!shared) throw new Error('coding token DB has no token_usage table');
    const both = (c) => theirs.has(c) && cols('main').includes(c);
    const rebuiltCopy = ['agent', 'project', 'process', 'timestamp'].every(both)
      ? `AND NOT (c.process LIKE 'token-adapter-%' AND EXISTS (
           SELECT 1 FROM temp.glass_spans s
           WHERE s.agent = c.agent AND s.project = c.project AND c.timestamp BETWEEN s.t0 AND s.t1))`
      : '';
    if (rebuiltCopy) {
      db.exec(`
        CREATE TEMP VIEW glass_spans AS
          SELECT agent, project,
                 strftime('%Y-%m-%dT%H:%M:%fZ', MIN(timestamp), '-120 seconds') AS t0,
                 strftime('%Y-%m-%dT%H:%M:%fZ', MAX(timestamp), '+120 seconds') AS t1
          FROM main.token_usage
          WHERE task_id LIKE 'glass-%' AND COALESCE(agent, '') <> '' AND COALESCE(project, '') <> ''
          GROUP BY task_id, agent, project
      `);
    }
    const totals = ['tool_call_id', 'agent', 'project', 'process', 'timestamp', 'granularity_tier', 'cache_read_tokens', 'cache_write_tokens'].every(both);
    if (totals) {
      // Rows from before call_kind existed cannot say which they are: read as main.
      const mainCalls = cols('main').includes('call_kind') ? `AND COALESCE(call_kind, '') <> 'side'` : '';
      const sums = `task_id, agent, MAX(COALESCE(project, '')) AS project,
                 strftime('%Y-%m-%dT%H:%M:%fZ', MAX(timestamp), '-120 seconds') AS settled, MAX(timestamp) AS t1,
                 SUM(input_tokens + cache_read_tokens + cache_write_tokens) AS prompt, SUM(output_tokens) AS output`;
      db.exec(`CREATE TEMP TABLE measured_sessions (task_id TEXT PRIMARY KEY);
        CREATE TEMP TABLE unmeasured_calls AS SELECT ${shared} FROM coding.token_usage WHERE 0`);
      const columns = shared.split(', ').map((c) => c.slice(1, -1));
      let lookedAt = 0;
      let busy = 0;
      refresh = () => {
        if (Date.now() - lookedAt < recheckMs) return;
        lookedAt = Date.now();
        try {
          logProblem = readCallLog(db, copilotStore(), columns);
          busy = 0;
        } catch (err) { // busy, or another schema: the totals decide, and the next look tries again
          busy = /BUSY|LOCKED/.test(err?.code || '') ? busy + 1 : BUSY_LOOKS;
          if (busy >= BUSY_LOOKS) logProblem = err?.message || String(err);
        }
      };
      refresh();
      db.exec(`
        CREATE TEMP VIEW rebuilt_sessions AS
          WITH rebuilt AS MATERIALIZED (
            SELECT ${sums} FROM coding.token_usage
            WHERE ${REBUILT_COPILOT}
            GROUP BY task_id, agent),
          calls AS MATERIALIZED (
            SELECT task_id, timestamp, prompt, output,
                   strftime('%Y-%m-%dT%H:%M:%fZ', timestamp, '-120 seconds') AS settled,
                   MAX(project) OVER (PARTITION BY task_id) AS project,
                   SUM(prompt) OVER (PARTITION BY task_id ORDER BY timestamp, id) AS prompt_sum,
                   SUM(output) OVER (PARTITION BY task_id ORDER BY timestamp, id) AS output_sum
            FROM (SELECT id, task_id, timestamp, COALESCE(project, '') AS project,
                         input_tokens + cache_read_tokens + cache_write_tokens AS prompt, output_tokens AS output
                  FROM main.token_usage
                  WHERE agent = 'copilot' AND task_id LIKE 'glass-%' ${mainCalls}))
          SELECT r.task_id
          FROM rebuilt r
          JOIN (SELECT ${sums} FROM main.token_usage
                WHERE agent = 'copilot' AND task_id LIKE 'glass-%'
                GROUP BY task_id, agent) g
            ON g.agent = r.agent AND (r.project = '' OR r.project = g.project)
           AND g.settled <= r.t1
           AND r.prompt BETWEEN g.prompt * 0.99 AND g.prompt
           AND r.output BETWEEN g.output * 0.95 AND g.output
          WHERE r.prompt > 0
          UNION
          SELECT r.task_id
          FROM rebuilt r
          JOIN calls a ON a.timestamp <= r.t1 AND (r.project = '' OR r.project = a.project)
          JOIN calls b ON b.task_id = a.task_id AND b.settled <= r.t1
           AND b.prompt_sum = a.prompt_sum - a.prompt + r.prompt
           AND b.output_sum = a.output_sum - a.output + r.output
          WHERE r.prompt > 0
          UNION
          SELECT task_id FROM temp.measured_sessions
      `);
    }
    const rebuiltTotals = totals
      ? `AND NOT (c.process = 'token-adapter-copilot' AND c.granularity_tier = 'per-session-aggregate'
           AND (c.task_id IN (SELECT task_id FROM temp.rebuilt_sessions)
             OR c.tool_call_id IN (SELECT tool_call_id FROM main.token_usage WHERE ${GLASS_CLOSING})))`
      : '';
    const cshared = shared.split(', ').map((c) => `c.${c}`).join(', ');
    const noVscode = (alias) => (!vscode && both('agent') ? `AND COALESCE(${alias}agent, '') <> ${quoteSql(VSCODE_AGENT)}` : '');
    db.exec(`
      CREATE TEMP VIEW usage_rows AS
        SELECT ${shared} FROM main.token_usage WHERE 1 ${noVscode('')}
        UNION ALL
        SELECT ${cshared} FROM coding.token_usage AS c
        WHERE (COALESCE(c.task_id, '') = ''
           OR c.task_id NOT IN (SELECT task_id FROM main.token_usage WHERE COALESCE(task_id, '') <> ''))
          ${rebuiltCopy}
          ${rebuiltTotals}
          ${noVscode('c.')}
        ${totals ? `UNION ALL SELECT ${shared} FROM temp.unmeasured_calls` : ''}
    `);
    const readLog = refresh;
    const readNames = nameTarget(db, shared.split(', ').map((c) => c.slice(1, -1)), target, recheckMs);
    refresh = () => { readLog(); readNames(); };
  } catch (err) {
    try { db.close(); } catch { /* closing a failed open */ }
    throw err;
  }
  return { db, refresh, copilotLogProblem };
}

/** What an unusable Copilot call log means for the figures, for a person to read. */
export const copilotLogWarning = (problem) => `Copilot's call log cannot be used (session-store.db: ${problem}). Copilot sessions that were resumed, retried a call or ran partly outside glass may be counted twice or not in full.`;

/**
 * The handle the usage views read: the combined one while it is wanted and
 * coding's DB is there, else glass's own — read through a filtered read-only
 * handle while VS Code's rows are left out. Re-checked at most every `recheckMs`,
 * so coding installed (or removed) later is picked up without a restart.
 *
 * @param {object} o
 * @param {() => object|null} o.own        glass's live handle
 * @param {string} o.glassDbPath
 * @param {() => boolean} o.wanted         the includeCoding setting
 * @param {() => boolean} [o.vscodeWanted] the includeVscode setting
 * @param {() => string|null} [o.locate]   coding's DB path (codingTokenDb)
 * @param {() => object|null} [o.target]   the offload target ({ provider, url })
 * @param {() => string|null} [o.copilotStore] the Copilot CLI's call log (copilotStoreDb)
 * @returns {{ handle: () => object|null, state: () => { found: boolean, included: boolean, path: string|null, warning?: string }, close: () => void }}
 */
export function createUsageSource({ own, glassDbPath, wanted, vscodeWanted = () => true, locate = () => codingTokenDb(), target = () => null, copilotStore = copilotStoreDb, recheckMs = 60_000, log = () => {} }) {
  let current = null; // { key, handle }
  let checkedAt = 0;
  let found = null;
  let lastError = '';
  let logProblem = '';

  const drop = () => {
    if (current) { try { current.handle.db.close(); } catch { /* already closed */ } }
    current = null;
  };

  function refresh() {
    if (Date.now() - checkedAt < recheckMs) return;
    checkedAt = Date.now();
    found = locate();
    if (found && path.resolve(found) === path.resolve(glassDbPath)) found = null; // never glass's own, twice
  }

  return {
    handle() {
      const vscode = vscodeWanted();
      if (wanted()) refresh();
      const coding = wanted() ? found : null;
      const tgt = offloadTargetOf(target());
      if (!coding && vscode && !tgt) { drop(); return own(); }
      const key = `${coding || ''}|${vscode}|${tgt ? `${tgt.name}@${tgt.host}` : ''}`;
      if (current && current.key !== key) drop();
      if (!current) {
        try {
          current = { key, handle: openCombined(glassDbPath, coding, { vscode, target: tgt, copilotStore, recheckMs }) };
          lastError = '';
          if (coding) log(`usage views include coding's token DB (${coding})`);
        } catch (err) {
          // Glass's own figures rather than none; said once, not every read.
          if (err.message !== lastError) log(`coding token DB not readable, glass figures only: ${err.message}`);
          lastError = err.message;
          return own();
        }
      }
      current.handle.refresh();
      const problem = current.handle.copilotLogProblem();
      if (problem !== logProblem) log(problem ? copilotLogWarning(problem) : "Copilot's call log can be read again"); // said on a change, not every read
      logProblem = problem;
      return current.handle;
    },
    state() {
      refresh();
      const included = Boolean(found) && wanted();
      return { found: Boolean(found), included, path: found, ...(included && logProblem ? { warning: copilotLogWarning(logProblem) } : {}) };
    },
    /** Forget the last look, so a changed setting or a new install shows at once. */
    recheck() { checkedAt = 0; },
    close: drop,
  };
}
