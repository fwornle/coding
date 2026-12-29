#!/usr/bin/env node
// scripts/auto-measure-foreground.mjs
//
// AUTOMATIC foreground measurement — no manual "measure" needed.
//
// PROBLEM (the attribution gap): opencode sessions running on a BYPASS provider
// (e.g. github-copilot) never route through the rapid-llm-proxy, so their tokens
// are invisible to the wire tap. measurement-start/stop only captures a single
// manually-opened span. This daemon closes that gap continuously: every opencode
// session becomes its OWN idempotent dashboard Run (keyed on task_id=<session_id>),
// self-healing on each pass as the session grows.
//
// DESIGN
//   • Source of truth: opencode's SQLite store (per-message tokens + per-turn parts).
//   • Double-count safe: reuses buildOpencodeTokenRows, which emits rows ONLY for
//     BYPASS providers — proxy-routed (anthropic) opencode turns are skipped, so we
//     never duplicate wire rows already in token_usage.
//   • Idempotent: insertTokenRowDeduped (dedupe on tool_call_id = <session>:<message>)
//     + writeRun keyed on task_id ⇒ re-running only UPDATES, never duplicates.
//   • Rolling: a session with activity in the last ACTIVE_WINDOW_MS is (re)written;
//     inactive sessions are left as-is (already final).
//
// USAGE
//   node scripts/auto-measure-foreground.mjs --once          # one pass (cron/supervisor)
//   node scripts/auto-measure-foreground.mjs --interval 120  # loop every 120s
//   node scripts/auto-measure-foreground.mjs --window 30     # "active" = seen in last 30 min
//
// Output via process.stderr.write only (no-console-log rule).

import { buildOpencodeTokenRows, DEFAULT_OPENCODE_DB } from '../lib/lsl/token/opencode-token-rows.mjs';
import { buildCopilotTokenRows } from '../lib/lsl/token/copilot-token-rows.mjs';
import { llmSessionTitle, llmSessionSummary, llmSessionClass } from '../lib/lsl/token/session-title-llm.mjs';
import { openTokenDb, insertTokenRowDeduped, linkCopilotCalls, proxyMeteredCalls } from '../lib/lsl/token/token-db.mjs';
import { aggregateByTaskId, isForegroundGroup } from '../lib/experiments/token-aggregate.mjs';
import { openExperimentStore } from '../lib/experiments/store.mjs';
import { writeRun } from '../lib/experiments/run-write.mjs';
import { readRuns } from '../lib/experiments/query.mjs';
import { loadTaxonomy, deriveClassFromText } from '../lib/experiments/taxonomy.mjs';
import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { tokenUsageDb } from '../lib/paths/index.mjs';
import opencodeStores from '../lib/lsl/opencode-dbs.cjs';

function log(msg) { process.stderr.write(`[auto-measure] ${msg}\n`); }

/** Same token DB the proxy owns and aggregateByTaskId reads (Plan 71-03). */
function tokenDbPath() {
  return tokenUsageDb();
}

function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}
const HAS = (name) => process.argv.includes(name);

const ACTIVE_WINDOW_MS = parseInt(arg('--window', '30'), 10) * 60_000;
const INTERVAL_S = parseInt(arg('--interval', '0'), 10);

// Strip noise that must never survive into a human-facing title: embedded
// absolute/home paths, [Image N] attachment markers, and inline URLs. Keeps the
// surrounding prose intact ("...in the repo /Users/x" -> "...in the repo").
function stripTitleNoise(s) {
  return String(s)
    .replace(/^\s*[❯›»>#$%]+\s*/, '')                  // leading shell/prompt glyphs
    .replace(/\[Image[^\]]*\]/gi, ' ')                // [Image 1] attachment markers
    .replace(/\((?:project|repo)[^)]*\)/gi, ' ')       // (project coding) tails
    .replace(/https?:\/\/\S+/g, ' ')                   // inline URLs
    .replace(/(?:~|\/)[\w.\-]+(?:\/[\w.\-]+)+\/?/g, ' ') // absolute/home paths
    .replace(/\s+/g, ' ')
    .replace(/\s+([.,;:!?])/g, '$1')
    .trim();
}

// Pull the first natural-language line out of a message, skipping shell prompts,
// command output, log lines, and paths so the title reads like a human request.
function firstProseLine(text) {
  const lines = String(text).split('\n').map((l) => l.trim()).filter(Boolean);
  for (const l of lines) {
    if (/^\S+@\S+.*[%$#]\s/.test(l)) continue;      // user@host dir % cmd
    if (/^[$#%>]\s/.test(l)) continue;               // $ cmd / > output
    if (/^\[?\d{4}-\d{2}-\d{2}/.test(l)) continue;    // 2026-.. timestamps
    if (/^\[(INFO|WARN|ERROR|DEBUG)\]/i.test(l)) continue; // log levels
    if (/^(https?:\/\/|\/|~\/|\.\/)/.test(l)) continue;    // urls / paths
    const letters = (l.match(/[a-zA-Z]/g) || []).length;
    if (letters < Math.max(6, l.length * 0.4)) continue;   // mostly symbols/output
    const cleaned = stripTitleNoise(l);
    if (cleaned && (cleaned.match(/[a-zA-Z]/g) || []).length >= 6) return cleaned;
  }
  return '';
}

// Truncate on a word boundary with an ellipsis, and capitalise the first letter.
function tidy(s, max = 72) {
  let clean = String(s).replace(/\s+/g, ' ').trim().replace(/[\s:;,.\-]+$/, '');
  if (!clean) return clean;
  clean = clean.charAt(0).toUpperCase() + clean.slice(1);
  if (clean.length <= max) return clean;
  const cut = clean.slice(0, max);
  const sp = cut.lastIndexOf(' ');
  return (sp > max * 0.6 ? cut.slice(0, sp) : cut).trim() + '…';
}

// A short, human-friendly title for a session: its first real USER request,
// cleaned of shell/log noise. Falls back to any prose, then the session id.
function sessionTitle(dbPath, sessionId) {
  let db;
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true });
    // Prefer text parts belonging to USER messages, in order.
    const userRows = db.prepare(
      `SELECT p.data AS pdata FROM part p
         JOIN message m ON m.id = p.message_id
        WHERE m.session_id = ?
          AND m.data LIKE '%"role":"user"%'
          AND p.data LIKE '%"type":"text"%'
        ORDER BY p.rowid ASC LIMIT 60`
    ).all(sessionId);
    for (const r of userRows) {
      try {
        const d = JSON.parse(r.pdata);
        if (d && d.type === 'text' && typeof d.text === 'string') {
          const prose = firstProseLine(d.text);
          if (prose) return tidy(prose);
        }
      } catch { /* skip malformed part */ }
    }
  } catch { /* fall through */ } finally { try { db?.close(); } catch { /* noop */ } }
  return `opencode session ${sessionId.slice(0, 12)}`;
}

async function onePass(dbPath) {
  const now = Date.now();
  // buildOpencodeTokenRows returns bypass-provider rows across recent sessions,
  // each tagged tool_call_id = `${session_id}:${message_id}` and an ISO timestamp.
  const rows = buildOpencodeTokenRows(dbPath);
  if (!rows.length) { log('no bypass-provider rows found — nothing to measure'); return; }

  // Group by session; an "active" session has a row within ACTIVE_WINDOW_MS.
  const bySession = new Map();
  for (const r of rows) {
    const sid = String(r.tool_call_id || '').split(':')[0];
    if (!sid) continue;
    if (!bySession.has(sid)) bySession.set(sid, []);
    bySession.get(sid).push(r);
  }

  const tokenDb = openTokenDb(tokenDbPath());
  const store = await openExperimentStore();
  // Closed-6 taxonomy for zero-LLM class derivation (D-11). Load once; if the
  // SoT YAML is missing/malformed every session honestly falls back to the
  // 'unclassified' quarantine sentinel rather than a meaningless constant.
  let taxonomy = null;
  try { taxonomy = loadTaxonomy(); } catch (err) { log(`taxonomy load failed → all sessions unclassified: ${err.message}`); }
  let written = 0;
  try {
    for (const [sid, srows] of bySession) {
      const lastMs = Math.max(...srows.map((r) => Date.parse(r.timestamp) || 0));
      // --backfill recomputes every session (canonical_model/summary) regardless
      // of recency; normal passes only (re)write sessions still active.
      if (!HAS('--backfill') && now - lastMs > ACTIVE_WINDOW_MS) continue;

      const taskId = sid; // one Run per opencode session
      for (const r of srows) insertTokenRowDeduped(tokenDb, { ...r, task_id: taskId });

      const agg = aggregateByTaskId(taskId);
      const totals = agg.totals;
      // Canonical chat model: the largest measured FOREGROUND group; background
      // models are every non-foreground group. writeRun reads these from `tags`
      // (NOT totals) — putting them anywhere else persists as "unmeasured" even
      // though the per-turn rows carry the model.
      const groups = agg.byAgentModel || [];
      const fgGroups = groups.filter(isForegroundGroup);
      const canonical = fgGroups[0] ?? null;
      const bgModels = [...new Set(
        groups.filter((g) => !isForegroundGroup(g)).map((g) => g.model).filter(Boolean),
      )];
      const started = new Date(Math.min(...srows.map((r) => Date.parse(r.timestamp) || now))).toISOString();
      const ended = new Date(lastMs).toISOString();
      // Intelligent LLM title + 1–2 sentence overview summary (both cached,
      // self-refreshing); fall back to the heuristic first-prose-line whenever
      // the proxy/LLM is unavailable.
      const title = (await llmSessionTitle(dbPath, sid, log)) || sessionTitle(dbPath, sid);
      const summary = await llmSessionSummary(dbPath, sid, log);
      const model = canonical?.model || srows[srows.length - 1]?.model || 'unknown';
      const taskHash = createHash('sha256').update(title).digest('hex').slice(0, 16);
      // Derive a real closed-6 class from the session's intent. Prefer an LLM
      // classification (Option A) — it reads descriptive titles far better than a
      // keyword scorer, which quarantined most sessions ("Fix …"/"Research …"
      // score below the confidence threshold). Fall back to the zero-LLM keyword
      // scorer when the LLM is unavailable, then to the 'unclassified' sentinel so
      // the column always reflects reality, never a hardcoded label.
      let taskClass = await llmSessionClass(dbPath, sid, log, { title, summary });
      if (!taskClass) {
        const derived = taxonomy
          ? deriveClassFromText(`${title} ${summary ?? ''}`, taxonomy)
          : { taskClass: null, confident: false };
        taskClass = derived.confident ? derived.taskClass : 'unclassified';
      }

      await writeRun(store, {
        span: { task_id: taskId, started_at: started, ended_at: ended, goal_sentence: title },
        taskClass,
        pending: false,
        tags: {
          task_hash: taskHash, agent: 'opencode', model, framework: 'opencode', trace_id: taskId,
          canonical_model: canonical?.model ?? null,
          canonical_agent: canonical?.agent ?? 'opencode',
          background_models: bgModels,
          session_summary: summary ?? null,
          project: agg.project ?? null,
        },
        totals,
      });
      written += 1;
      log(`session ${sid.slice(0, 12)} · ${srows.length} turns · ${totals.total_tokens} tok · "${title.slice(0, 48)}"`);
    }
  } finally {
    try { tokenDb.close?.(); } catch { /* noop */ }
    await store.close();
  }
  log(`pass complete — ${written} active session(s) written`);
}

// --reclassify: re-derive task_class for EXISTING session runs (task_id ^= 'ses_')
// whose class is weak — 'unclassified', the legacy 'foreground-session' sentinel,
// or any non-taxonomy value — via the LLM classifier. Covers rows the daemon's
// bypass-only pass never touches (e.g. historical proxy-routed sessions written by
// an older writer). Re-writes each run FAITHFULLY: only task_class changes, every
// other field (totals, heuristics, canonical/background models, tags) is preserved
// verbatim so token counts and route quality are never clobbered by the update.
async function reclassifyPass(dbPath) {
  const store = await openExperimentStore();
  let taxonomy = null;
  try { taxonomy = loadTaxonomy(); } catch (err) { log(`taxonomy load failed — cannot reclassify: ${err.message}`); await store.close(); return; }
  const validClasses = new Set(taxonomy?.classes ? Object.keys(taxonomy.classes) : []);
  if (!validClasses.size) { log('no taxonomy classes — nothing to reclassify'); await store.close(); return; }

  let updated = 0;
  try {
    // includePending so quarantined ('unclassified' pending) rows are reachable too.
    const runs = await readRuns(store, { includePending: true });
    // Re-derive EVERY session run: the classPromptV bump invalidates cached classes,
    // so this applies the CURRENT (improved) prompt everywhere — fixing not just weak
    // classes but valid-but-wrong ones (e.g. a fix-session mislabeled 'docs'). We
    // update only when the class actually changes and never downgrade a valid class
    // to 'unclassified' (see the skip), so re-running is safe/idempotent.
    const targets = runs.filter((r) => /^ses_/.test(String(r.task_id || '')));
    log(`reclassify: ${targets.length} session run(s) to (re)derive`);

    for (const r of targets) {
      const cls = await llmSessionClass(dbPath, r.task_id, log, { title: r.goal_sentence, summary: r.session_summary });
      // Skip when the LLM is unavailable (null), genuinely can't classify
      // ('unclassified'), or the class is unchanged — never a no-op re-write.
      if (!cls || cls === 'unclassified' || cls === r.task_class) continue;

      await writeRun(store, {
        span: {
          task_id: r.task_id, started_at: r.started_at, ended_at: r.ended_at,
          goal_sentence: r.goal_sentence ?? '',
        },
        taskClass: cls,
        pending: false,
        // Preserve every tag verbatim (readRuns spreads Run.metadata onto r).
        tags: {
          task_hash: r.task_hash, agent: r.agent, model: r.model, framework: r.framework,
          trace_id: r.trace_id, snapshot_id: r.snapshot_id,
          canonical_model: r.canonical_model, canonical_agent: r.canonical_agent,
          background_models: r.background_models ?? [], session_summary: r.session_summary,
          variant: r.variant, repeat: r.repeat, terminal_state: r.terminal_state,
          skip_reason: r.skip_reason, rerun_of: r.rerun_of, base_variant: r.base_variant,
          origin_span_id: r.origin_span_id, project: r.project ?? null,
        },
        // Preserve the Outcome token totals (camelCase on r.outcome → snake_case in).
        totals: {
          input_tokens: r.outcome?.inputTokens, output_tokens: r.outcome?.outputTokens,
          total_tokens: r.outcome?.totalTokens, reasoning_tokens: r.outcome?.reasoningTokens,
        },
        // Preserve the six route heuristics (flat on the Run metadata → r.*).
        heuristics: {
          loop_count: r.loop_count ?? null, edit_revert_count: r.edit_revert_count ?? null,
          redundant_read_count: r.redundant_read_count ?? null, abandoned_tool_count: r.abandoned_tool_count ?? null,
          total_step_count: r.total_step_count ?? null, wallclock_per_step: r.wallclock_per_step ?? null,
        },
      });
      updated += 1;
      log(`reclassified ${r.task_id.slice(0, 16)}: ${r.task_class ?? 'null'} → ${cls}`);
    }
  } finally {
    await store.close();
  }
  log(`reclassify complete — ${updated} run(s) updated`);
}

// ── Copilot ambient sessions (2026-07-19) ──────────────────────────────────
// Same idea as the opencode pass, sourced from the Copilot CLI's per-session
// state (~/.copilot/session-state/<uuid>/events.jsonl). One Run per session,
// keyed task_id=<session uuid> — the SAME id the measurement-reconciler's
// active-measurement.copilot.json slot binds, so a BYOK-routed session's wire
// rows + context-breakdown capture land under this run automatically.
//
// Double-count safety (WR-02): a BYOK-routed session already has per-llm-call
// wire rows in token_usage under this task_id; inserting the copadt
// per-session-aggregate rows on top would double every token in
// aggregateByTaskId. The wire-presence guard skips the transcript insert
// whenever ANY copilot wire row exists for the session — copadt rows are only
// the fallback for UNROUTED sessions (proxy down, COPILOT_AMBIENT_ROUTE=0,
// or launches outside the coding launcher).

const COPILOT_STATE_DIR = path.join(os.homedir(), '.copilot', 'session-state');

/** Enumerate copilot sessions as { sid, eventsPath, mtimeMs }, newest first. */
function copilotSessions() {
  let entries = [];
  try {
    entries = fs.readdirSync(COPILOT_STATE_DIR, { withFileTypes: true });
  } catch {
    return []; // no copilot CLI state on this machine — nothing to measure
  }
  const out = [];
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const eventsPath = path.join(COPILOT_STATE_DIR, e.name, 'events.jsonl');
    try {
      const st = fs.statSync(eventsPath);
      out.push({ sid: e.name, eventsPath, mtimeMs: st.mtimeMs });
    } catch { /* dir without events.jsonl — skip */ }
  }
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

/**
 * Session metadata from events.jsonl: start time (session.start.data.startTime),
 * the first user.message content for the heuristic title, and the calls its usage
 * records list. Malformed lines are skipped (same contract as buildCopilotTokenRows).
 */
function copilotSessionMeta(eventsPath) {
  const meta = { startTime: null, firstUserText: '', calls: [] };
  let raw;
  try {
    raw = fs.readFileSync(eventsPath, 'utf8');
  } catch {
    return meta;
  }
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let evt;
    try { evt = JSON.parse(line); } catch { continue; }
    const t = evt?.type || evt?.event;
    if (t === 'session.start' && !meta.startTime) {
      const st = evt.data?.startTime;
      if (typeof st === 'string') meta.startTime = st;
    } else if (t === 'user.message' && !meta.firstUserText) {
      const c = evt.data?.content;
      if (typeof c === 'string') meta.firstUserText = c;
    } else if (t === 'session.usage_record' && evt.data?.usage) {
      const u = evt.data.usage;
      meta.calls.push({ timestamp: evt.timestamp, prompt: Number(u.inputTokens) || 0, output: Number(u.outputTokens) || 0 });
    }
  }
  return meta;
}

async function copilotPass() {
  const now = Date.now();
  const sessions = copilotSessions();
  if (!sessions.length) { log('copilot: no session-state — skipping'); return; }

  const tokenDb = openTokenDb(tokenDbPath());
  const store = await openExperimentStore();
  let taxonomy = null;
  try { taxonomy = loadTaxonomy(); } catch (err) { log(`copilot: taxonomy load failed → unclassified: ${err.message}`); }
  const wireCountStmt = tokenDb.prepare(
    "SELECT COUNT(*) AS c FROM token_usage WHERE task_id = ? AND agent = 'copilot' AND granularity_tier = 'per-llm-call'",
  );
  let written = 0;
  try {
    for (const s of sessions) {
      if (!HAS('--backfill') && now - s.mtimeMs > ACTIVE_WINDOW_MS) continue;

      const taskId = s.sid;
      const wireRows = wireCountStmt.get(taskId)?.c ?? 0;
      if (wireRows === 0) {
        // Unrouted session — fall back to the copadt per-session aggregate
        // (present only after session.shutdown; a live unrouted session has
        // nothing measurable yet).
        const rows = buildCopilotTokenRows(s.eventsPath, { proxyMetered: proxyMeteredCalls(tokenDb) });
        for (const r of rows) insertTokenRowDeduped(tokenDb, { ...r, task_id: taskId });
      }

      // The first calls of a session precede its slot, so the proxy stored them
      // without a task_id.
      const meta = copilotSessionMeta(s.eventsPath);
      const linked = linkCopilotCalls(tokenDb, taskId, meta.calls);
      if (linked) log(`copilot ${taskId.slice(0, 12)} · linked ${linked} call(s) stored without a session`);

      const agg = aggregateByTaskId(taskId);
      const totals = agg.totals;
      if (!totals || !(totals.total_tokens > 0)) continue;

      const groups = agg.byAgentModel || [];
      const fgGroups = groups.filter(isForegroundGroup);
      const canonical = fgGroups[0] ?? null;
      const bgModels = [...new Set(
        groups.filter((g) => !isForegroundGroup(g)).map((g) => g.model).filter(Boolean),
      )];

      const started = meta.startTime || new Date(s.mtimeMs).toISOString();
      const ended = new Date(s.mtimeMs).toISOString();
      const prose = meta.firstUserText ? firstProseLine(meta.firstUserText) : '';
      const title = (prose && tidy(prose)) || `copilot session ${taskId.slice(0, 12)}`;
      const model = canonical?.model || 'unknown';
      const taskHash = createHash('sha256').update(title).digest('hex').slice(0, 16);
      const derived = taxonomy
        ? deriveClassFromText(title, taxonomy)
        : { taskClass: null, confident: false };
      const taskClass = derived.confident ? derived.taskClass : 'unclassified';

      await writeRun(store, {
        span: { task_id: taskId, started_at: started, ended_at: ended, goal_sentence: title },
        taskClass,
        pending: false,
        tags: {
          task_hash: taskHash, agent: 'copilot', model, framework: 'copilot', trace_id: taskId,
          canonical_model: canonical?.model ?? null,
          canonical_agent: canonical?.agent ?? 'copilot',
          background_models: bgModels,
          session_summary: null,
          project: agg.project ?? null,
        },
        totals,
      });
      written += 1;
      log(`copilot ${taskId.slice(0, 12)} · ${wireRows + linked ? `${wireRows + linked} wire rows` : 'copadt aggregate'} · ${totals.total_tokens} tok · "${title.slice(0, 48)}"`);
    }
  } finally {
    try { tokenDb.close?.(); } catch { /* noop */ }
    await store.close();
  }
  log(`copilot pass complete — ${written} active session(s) written`);
}

// ── Claude ambient foreground sessions (2026-07-20) ────────────────────────
// The attribution gap for CLAUDE is different from opencode/copilot: a claude
// foreground session's tokens are ALREADY in token_usage. The file-adapter
// (process 'token-adapter-claude', user_hash 'cladpt') tails each session
// transcript and stamps task_id=<session uuid> per turn, and the proxy Route-1
// passthrough dedups its wire rows onto the same task_id by request-id. So —
// unlike the opencode/copilot passes — there is NOTHING to insert here: the rows
// exist, they were simply never promoted to a dashboard Run because no pass
// enumerated ambient claude sessions (only deliberate exp-*/compare-* spans got
// runs). This pass writes one idempotent Run per active claude session
// (keyed task_id=<session uuid>, writeRun UPDATES on re-run), self-healing as the
// session grows — the same contract as copilotPass, minus the row insert.
//
// Foreground ONLY: sub-agent rows (task_id 'agent-*', process '*-subagent') and
// deliberate measurement spans (task_id 'exp-*'/'compare-*') are excluded — the
// first roll into their parent's attribution, the second are written by the
// experiment runner, not this ambient daemon.

const CLAUDE_PROJECTS_DIR = process.env.CLAUDE_PROJECTS_DIR
  || path.join(os.homedir(), '.claude', 'projects');

/** Harness-injected wrapper lines that must never become a session title. */
const CLAUDE_WRAPPER_RE =
  /^<(?:local-command-(?:caveat|stdout)|command-(?:name|message|args))\b|Caveat: The messages below/i;

/**
 * Locate a claude session transcript `<sid>.jsonl` under ~/.claude/projects/*.
 * One readdir of the projects root + one existsSync per project dir (the layout
 * is exactly one level deep). Returns the path or null.
 */
function claudeTranscriptPath(sid) {
  let roots = [];
  try {
    roots = fs.readdirSync(CLAUDE_PROJECTS_DIR, { withFileTypes: true });
  } catch {
    return null; // no claude CLI state on this machine
  }
  for (const e of roots) {
    if (!e.isDirectory()) continue;
    const p = path.join(CLAUDE_PROJECTS_DIR, e.name, `${sid}.jsonl`);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

/** Basename-ish target for a tool action, so `Edit(foo.mjs)` names the work. */
function claudeActionTarget(name, input) {
  if (!input || typeof input !== 'object') return '';
  const raw = input.file_path || input.notebook_path || input.path
    || input.command || input.pattern || input.query || input.url || '';
  let s = String(raw).replace(/\s+/g, ' ').trim();
  if (/^(Edit|Write|Read|NotebookEdit)$/.test(name) && s.includes('/')) s = s.split('/').pop();
  return s.slice(0, 48);
}

/**
 * Distil a claude session transcript into a classifier signal: the operator's
 * real requests (title = the first, summary = a compact digest of the first few
 * intents + the tool actions performed). The opencode pass reads all this from
 * its SQLite store via gatherSignal; a claude session has no such store, so the
 * transcript jsonl IS the store. Without the tool-action signal the classifier
 * sees only a one-line title — and a session whose opening line is a QUESTION
 * ("why isn't X captured?") reads as unclassified even though its actual work
 * (the edits) is plainly a bugfix/feature. Bounded scan; malformed lines skipped.
 *
 * @returns {{ title: string, summary: string }}
 */
function claudeSessionSignal(jsonlPath) {
  let raw;
  try {
    raw = fs.readFileSync(jsonlPath, 'utf8');
  } catch {
    return { title: '', summary: '' };
  }
  const intents = [];
  const actions = [];
  let turns = 0;
  let scanned = 0;
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    if (scanned++ > 6000) break; // bounded — enough to name the dominant work
    let evt;
    try { evt = JSON.parse(line); } catch { continue; }
    const c = evt?.message?.content;
    if (evt?.type === 'user' || evt?.type === 'assistant') turns += 1; // growth signal for title refresh
    if (evt?.type === 'user') {
      const text = typeof c === 'string'
        ? c
        : Array.isArray(c)
          ? c.filter((b) => b?.type === 'text').map((b) => b.text).join('\n')
          : '';
      if (!text || CLAUDE_WRAPPER_RE.test(text.trim())) continue;
      const prose = firstProseLine(text);
      if (prose && intents.length < 80) intents.push(prose.slice(0, 120)); // bound; head+tail sampled below
    } else if (evt?.type === 'assistant' && Array.isArray(c)) {
      for (const b of c) {
        if (b?.type !== 'tool_use' || !b?.name) continue;
        if (actions.length >= 120) break; // bound; head+tail sampled below
        const tgt = claudeActionTarget(b.name, b.input);
        actions.push(tgt ? `${b.name}(${tgt})` : b.name);
      }
    }
  }
  // Head+tail sampling: keep the OPENING requests AND the most RECENT ones so a
  // long multi-task session's title reflects both its original goal and its latest
  // pivot (mirrors the opencode gatherSignal head/tail slice). Actions are deduped
  // first (collapse repeated Edit(file) noise), preserving temporal order.
  const headTail = (arr, h, t) => (arr.length <= h + t ? arr : [...arr.slice(0, h), ...arr.slice(-t)]);
  const sampledIntents = headTail(intents, 3, 3);
  const sampledActions = headTail([...new Set(actions)], 5, 5);
  const title = sampledIntents[0] || '';
  const summaryParts = [];
  if (sampledIntents.length) summaryParts.push(sampledIntents.join(' · '));
  if (sampledActions.length) summaryParts.push(`actions: ${sampledActions.join(', ')}`);
  return {
    title,
    summary: summaryParts.join(' | ').slice(0, 600),
    intents: sampledIntents,
    actions: sampledActions,
    turns,
  };
}

async function claudePass(dbPath) {
  const now = Date.now();
  const tokenDb = openTokenDb(tokenDbPath());
  const store = await openExperimentStore();
  let taxonomy = null;
  try { taxonomy = loadTaxonomy(); } catch (err) { log(`claude: taxonomy load failed → unclassified: ${err.message}`); }

  // Enumerate ambient foreground claude sessions straight from the token DB —
  // the rows are already attributed (file-adapter + proxy dedup), so the DB is
  // the source of truth for "which sessions have measurable tokens".
  let sessions = [];
  try {
    sessions = tokenDb.prepare(
      `SELECT task_id AS sid, MIN(timestamp) AS first_ts, MAX(timestamp) AS last_ts
         FROM token_usage
        WHERE agent = 'claude'
          AND process LIKE 'token-adapter-claude%'
          AND process NOT LIKE '%subagent%'
          AND task_id IS NOT NULL AND task_id != ''
          -- AMBIENT sessions ONLY: a bare session UUID (8-4-4-4-12 hex). This
          -- excludes sub-agents ('agent-*'), and — critically — DELIBERATE
          -- measurement spans whose claude cell also emits cladpt rows under an
          -- experiment-cell task_id ('<expId>--<variant>--rN'). Those runs are
          -- written by the experiment runner; picking them up here would
          -- double-write (and resurrect deleted) experiment runs. A UUID never
          -- contains '--' and is exactly 36 chars, so the GLOB is a tight gate.
          AND task_id GLOB '????????-????-????-????-????????????'
          AND task_id NOT LIKE '%--%'
        GROUP BY task_id`,
    ).all();
  } catch (err) {
    log(`claude: enumerate failed: ${err.message}`);
  }
  if (!sessions.length) {
    log('claude: no ambient sessions — skipping');
    try { tokenDb.close?.(); } catch { /* noop */ }
    await store.close();
    return;
  }

  let written = 0;
  try {
    for (const s of sessions) {
      const lastMs = Date.parse(s.last_ts) || 0;
      // --backfill (re)writes every session; normal passes only active ones.
      if (!HAS('--backfill') && now - lastMs > ACTIVE_WINDOW_MS) continue;

      const taskId = s.sid;
      const agg = aggregateByTaskId(taskId);
      const totals = agg.totals;
      if (!totals || !(totals.total_tokens > 0)) continue;

      const groups = agg.byAgentModel || [];
      const fgGroups = groups.filter(isForegroundGroup);
      const canonical = fgGroups[0] ?? null;
      const bgModels = [...new Set(
        groups.filter((g) => !isForegroundGroup(g)).map((g) => g.model).filter(Boolean),
      )];

      const jsonlPath = claudeTranscriptPath(taskId);
      const signal = jsonlPath
        ? claudeSessionSignal(jsonlPath)
        : { title: '', summary: '', intents: [], actions: [], turns: 0 };
      // Prefer an LLM-generated title (summarizes the session's work from its
      // requests + tool actions), cached + self-refreshing; fall back to the raw
      // first-prose-line heuristic, then the session id, when the proxy/LLM is down.
      const llmTitle = await llmSessionTitle(dbPath, taskId, log, {
        userMsgs: signal.intents, actions: signal.actions, turns: signal.turns,
      });
      const title = llmTitle
        || (signal.title && tidy(signal.title))
        || `claude session ${taskId.slice(0, 12)}`;
      const started = new Date(Date.parse(s.first_ts) || now).toISOString();
      const ended = new Date(lastMs).toISOString();
      const model = canonical?.model || 'unknown';
      const taskHash = createHash('sha256').update(title).digest('hex').slice(0, 16);
      // Class: LLM classifier FIRST (Option A — same as the opencode pass). The
      // zero-LLM keyword scorer quarantines most real titles ("Fix …"/"Investigate
      // …") below its confidence threshold, so title-only keyword derivation lands
      // almost everything in 'unclassified'. Pass the title as ctx so the classifier
      // works despite there being no opencode-store signal for a claude session;
      // fall back to the keyword scorer, then the 'unclassified' sentinel, whenever
      // the proxy/LLM is unavailable.
      let taskClass = await llmSessionClass(dbPath, taskId, log, { title, summary: signal.summary });
      if (!taskClass) {
        const derived = taxonomy
          ? deriveClassFromText(`${title} ${signal.summary}`, taxonomy)
          : { taskClass: null, confident: false };
        taskClass = derived.confident ? derived.taskClass : 'unclassified';
      }

      await writeRun(store, {
        span: { task_id: taskId, started_at: started, ended_at: ended, goal_sentence: title },
        taskClass,
        pending: false,
        tags: {
          task_hash: taskHash, agent: 'claude', model, framework: 'claude', trace_id: taskId,
          canonical_model: canonical?.model ?? null,
          canonical_agent: canonical?.agent ?? 'claude',
          background_models: bgModels,
          session_summary: signal.summary || null,
          project: agg.project ?? null,
        },
        totals,
      });
      written += 1;
      log(`claude ${taskId.slice(0, 12)} · ${totals.total_tokens} tok · "${title.slice(0, 48)}"`);
    }
  } finally {
    try { tokenDb.close?.(); } catch { /* noop */ }
    await store.close();
  }
  log(`claude pass complete — ${written} active session(s) written`);
}

async function main() {
  const dbPath = arg('--db', DEFAULT_OPENCODE_DB);
  // Sessions come from the host store and the agent box's snapshot
  // (lib/lsl/opencode-dbs.cjs); --db pins one. Ids are unique across both.
  const stores = () => (HAS('--db') ? [dbPath] : opencodeStores.opencodeDbs({ primary: DEFAULT_OPENCODE_DB }));
  const opencodePasses = async () => {
    for (const store of stores()) {
      try { await onePass(store); } catch (e) { log(`pass error (${store}): ${e.message}`); }
    }
  };
  if (HAS('--reclassify')) {
    await reclassifyPass(dbPath);
    return;
  }
  if (INTERVAL_S > 0 && !HAS('--once')) {
    log(`daemon mode — every ${INTERVAL_S}s, active-window ${ACTIVE_WINDOW_MS / 60000}min`);
    // eslint-disable-next-line no-constant-condition
    for (let tick = 0; tick < Number.MAX_SAFE_INTEGER; tick++) {
      await opencodePasses();
      try { await copilotPass(); } catch (e) { log(`copilot pass error: ${e.message}`); }
      try { await claudePass(dbPath); } catch (e) { log(`claude pass error: ${e.message}`); }
      await new Promise((res) => setTimeout(res, INTERVAL_S * 1000));
    }
  } else {
    // --claude-only: run just the claude pass (e.g. `--backfill --claude-only` to
    // re-title stale claude runs without re-processing every opencode/copilot session).
    if (!HAS('--claude-only')) {
      await opencodePasses();
      try { await copilotPass(); } catch (e) { log(`copilot pass error: ${e.message}`); }
    }
    try { await claudePass(dbPath); } catch (e) { log(`claude pass error: ${e.message}`); }
  }
}

main().catch((e) => { log(`fatal: ${e.stack || e.message}`); process.exit(1); });
