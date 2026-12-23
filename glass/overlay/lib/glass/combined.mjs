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
// one it retried. The CLI logs each call it counts (its session-store.db), so a
// session is also dropped when glass measured most of those calls: same tokens, same
// moment. That log is read once a minute and copied, never held open: its schema and
// its file are the CLI's. Without it, the totals decide alone.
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

/** The two clocks of one call: the CLI's end of it and glass's (milliseconds apart when measured). */
const SAME_CALL_MS = 30_000;

/** Copilot's timestamps: ISO, or SQLite's `YYYY-MM-DD HH:MM:SS` in UTC (the column's default). */
const storeMs = (t) => Date.parse(/T/.test(t) ? t : `${String(t).replace(' ', 'T')}Z`);

/**
 * Add to temp.measured_sessions the Copilot sessions coding rebuilt whose calls glass
 * measured: at least half of the calls in the CLI's log, each matched to one glass call.
 */
function findMeasuredSessions(db, storePath) {
  const open = db.prepare(`SELECT DISTINCT task_id FROM coding.token_usage
    WHERE ${REBUILT_COPILOT} AND task_id NOT IN (SELECT task_id FROM temp.measured_sessions)`).all();
  if (!open.length) return;
  const store = openDb(storePath, { readonly: true, fileMustExist: true, timeout: 200 });
  try {
    const logged = store.prepare(`SELECT created_at, input_tokens AS prompt, output_tokens AS output
      FROM assistant_usage_events WHERE session_id = ? AND input_tokens > 0`);
    const measured = db.prepare(`SELECT id, timestamp FROM main.token_usage
      WHERE timestamp BETWEEN ? AND ? AND agent = 'copilot' AND task_id LIKE 'glass-%'
        AND input_tokens + cache_read_tokens + cache_write_tokens = ? AND output_tokens = ?`);
    const add = db.prepare('INSERT OR IGNORE INTO temp.measured_sessions (task_id) VALUES (?)');
    for (const { task_id: id } of open) {
      const calls = logged.all(id).filter((c) => Number.isFinite(storeMs(c.created_at)));
      const taken = new Set();
      for (const c of calls) {
        const t = storeMs(c.created_at);
        const hit = measured.all(new Date(t - SAME_CALL_MS).toISOString(), new Date(t + SAME_CALL_MS).toISOString(), c.prompt, c.output)
          .find((m) => !taken.has(m.id));
        if (hit) taken.add(hit.id);
      }
      if (taken.size && taken.size * 2 >= calls.length) add.run(id);
    }
  } finally {
    store.close();
  }
}

const quoteSql = (s) => `'${String(s).replace(/'/g, "''")}'`;

/** The rows VS Code's Copilot Chat estimates came from (lsl/token/vscode-token-rows.mjs). */
export const VSCODE_AGENT = 'vscode';

/**
 * `token_usage` over `usage_rows`, the target's aliases read under its name.
 * Rows without an `upstream` column cannot say where they went: read as they are.
 */
function nameTarget(db, columns, target) {
  const aliased = target && columns.includes('upstream') && columns.includes('provider');
  const list = columns.map((c) => (aliased && c === 'provider'
    ? `CASE WHEN provider IN (SELECT provider FROM temp.usage_rows WHERE upstream = ${quoteSql(target.host)})
         THEN ${quoteSql(target.name)} ELSE provider END AS provider`
    : `"${c}"`)).join(', ');
  db.exec(`CREATE TEMP VIEW token_usage AS SELECT ${list} FROM temp.usage_rows`);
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
 * `refresh()` looks for newly rebuilt Copilot sessions in the CLI's log, at most
 * every `recheckMs`: a holder of the handle calls it before reading.
 */
export function openCombined(glassDbPath, codingDbPath, { vscode = true, target = null, copilotStore = copilotStoreDb, recheckMs = 60_000 } = {}) {
  let refresh = () => {};
  const db = openDb(glassDbPath, { readonly: true, fileMustExist: true });
  try {
    if (!codingDbPath) {
      db.exec(`
        CREATE TEMP VIEW usage_rows AS
          SELECT * FROM main.token_usage WHERE ${vscode ? '1' : `COALESCE(agent, '') <> ${quoteSql(VSCODE_AGENT)}`}
      `);
      nameTarget(db, db.prepare('PRAGMA main.table_info(token_usage)').all().map((r) => r.name), target);
      return { db, refresh };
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
    const totals = ['agent', 'project', 'process', 'timestamp', 'granularity_tier', 'cache_read_tokens', 'cache_write_tokens'].every(both);
    if (totals) {
      // Rows from before call_kind existed cannot say which they are: read as main.
      const mainCalls = cols('main').includes('call_kind') ? `AND COALESCE(call_kind, '') <> 'side'` : '';
      const sums = `task_id, agent, MAX(COALESCE(project, '')) AS project,
                 strftime('%Y-%m-%dT%H:%M:%fZ', MAX(timestamp), '-120 seconds') AS settled, MAX(timestamp) AS t1,
                 SUM(input_tokens + cache_read_tokens + cache_write_tokens) AS prompt, SUM(output_tokens) AS output`;
      db.exec('CREATE TEMP TABLE measured_sessions (task_id TEXT PRIMARY KEY)');
      let lookedAt = 0;
      refresh = () => {
        if (Date.now() - lookedAt < recheckMs) return;
        lookedAt = Date.now();
        try {
          const store = copilotStore();
          if (store) findMeasuredSessions(db, store);
        } catch { /* busy, or another schema: the totals decide, and the next look tries again */ }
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
           AND c.task_id IN (SELECT task_id FROM temp.rebuilt_sessions))`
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
    `);
    nameTarget(db, shared.split(', ').map((c) => c.slice(1, -1)), target);
  } catch (err) {
    try { db.close(); } catch { /* closing a failed open */ }
    throw err;
  }
  return { db, refresh };
}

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
 * @returns {{ handle: () => object|null, state: () => { found: boolean, included: boolean, path: string|null }, close: () => void }}
 */
export function createUsageSource({ own, glassDbPath, wanted, vscodeWanted = () => true, locate = () => codingTokenDb(), target = () => null, recheckMs = 60_000, log = () => {} }) {
  let current = null; // { key, handle }
  let checkedAt = 0;
  let found = null;
  let lastError = '';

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
          current = { key, handle: openCombined(glassDbPath, coding, { vscode, target: tgt }) };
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
      return current.handle;
    },
    state() {
      refresh();
      return { found: Boolean(found), included: Boolean(found) && wanted(), path: found };
    },
    /** Forget the last look, so a changed setting or a new install shows at once. */
    recheck() { checkedAt = 0; },
    close: drop,
  };
}
