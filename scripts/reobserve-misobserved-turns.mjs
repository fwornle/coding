#!/usr/bin/env node
/**
 * Re-observe Claude turns the live tap observed from a fragment.
 *
 * Until 2026-12-11 two monitor bugs left whole turns misdescribed:
 *   1. Every user-role transcript entry started a turn, including a skill body,
 *      an attached image and the compaction summary. The real turn was cut in
 *      two: "invoked a skill, Artifacts: none", then a row "prompted" by the
 *      skill text or by "[Image: source: …]".
 *   2. Long turns were flushed early (text-only completion check, 3-minute and
 *      hour-boundary flushes) and observed after their first few tool calls;
 *      the fire cursor then never observed the rest. A 90-tool-call turn became
 *      one 'low' row about its first command, which the dashboard hides.
 * The monitor is fixed (src/live-logging/user-turn-boundary.js,
 * isRunningClaudeExchange); this repairs the rows written before.
 *
 * A turn is re-observed when, among its rows in the hot store,
 *   - a row is keyed to an entry inside the turn (a fragment), or
 *   - the rows' toolCallCount adds up to fewer than the turn made (premature), or
 *   - there is no row at all and the turn made 3+ tool calls (lost).
 * Progress snapshots are left alone. The replacement is built by the monitor's
 * own fire path (turn segmentation, recapture batches, turnKey, artifacts) with a
 * writer that captures instead of sending; obs-api then summarises it like any
 * live observation. The row the turn is keyed by is re-summarised IN PLACE
 * (/api/observations/reobserve): same id and createdAt, so a digest citing it
 * keeps a valid reference. Other fragment rows of the turn are deleted unless a
 * digest cites them; a turn with no row gets a new one. Every row touched is
 * backed up first.
 *
 * Only the hot store (obs-api's retention window) is covered: older rows exist
 * only in the cold export, without the metadata to tell a fragment from a turn.
 * Their Artifacts lines are repaired by backfill-observation-artifacts.mjs.
 *
 *   node scripts/reobserve-misobserved-turns.mjs                 dry run: the plan
 *   node scripts/reobserve-misobserved-turns.mjs --apply
 *   node scripts/reobserve-misobserved-turns.mjs --since 2026-12-05 --limit 5
 *
 * Env: OBS_API_URL (default http://localhost:12436)
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import ETM from './enhanced-transcript-monitor.js';
import { opensTurn } from '../src/live-logging/user-turn-boundary.js';

const require = createRequire(import.meta.url);
const args = process.argv.slice(2);
const arg = (k, d = null) => { const i = args.indexOf(`--${k}`); return i >= 0 && args[i + 1] ? args[i + 1] : d; };
const APPLY = args.includes('--apply');
const OBS_API = process.env.OBS_API_URL || 'http://localhost:12436';
const SINCE = Date.parse(arg('since', new Date(Date.now() - 7 * 86400000).toISOString()));
const LIMIT = Number(arg('limit', '0')) || Infinity;
const PROJECTS_DIR = path.join(os.homedir(), '.claude', 'projects');
const say = (s) => process.stdout.write(`${s}\n`);

async function hotRows() {
  const r = await fetch(`${OBS_API}/api/v1/entities?ontologyClass=Observation&limit=100000`);
  if (!r.ok) throw new Error(`obs-api: HTTP ${r.status}`);
  return (await r.json()).data.map((e) => ({ id: e.id, ...(e.metadata || {}) }))
    .filter((m) => m.agent === 'claude' && m.transcriptPath);
}

/** The turns of one transcript with the monitor's own exchange builder, plus their in-turn entry uuids. */
async function turnsOf(file) {
  const etm = Object.create(ETM.prototype);
  etm.debug = () => {};
  etm.config = {};
  etm.agentType = 'claude';
  const msgs = etm.readTranscriptMessages(file) || [];
  const exchanges = await etm.extractExchanges(msgs);
  // Same boundary rule, walked over the raw entries, to know which uuids sit inside which turn.
  const aliasOf = new Map();
  let cur = null;
  let turnId = null;
  for (const m of msgs) {
    // A queued background-task notice inside a running turn (written only as a
    // queue-operation) belonged to that turn too; its rows are keyed queued_<ts>.
    if (m.type === 'queue-operation' && m.operation === 'enqueue' && typeof m.content === 'string') {
      const key = `queued_${m.timestamp}`;
      if (cur && /^\s*<task-notification>/.test(m.content) && cur.stopReason !== 'end_turn') aliasOf.set(key, turnId);
      else if (cur && !/^\s*<task-notification>/.test(m.content)) { turnId = key; cur = { stopReason: null }; }
      continue;
    }
    if (opensTurn(m, cur)) { turnId = m.uuid; cur = { stopReason: null }; continue; }
    if (!cur) continue;
    if (m.type === 'assistant' && m.message?.stop_reason) cur.stopReason = m.message.stop_reason;
    if (m.type === 'user' && m.uuid) aliasOf.set(m.uuid, turnId);
  }
  const cwd = msgs.find((m) => typeof m.cwd === 'string')?.cwd || null;
  return { exchanges, aliasOf, cwd };
}

/** The replacement payload(s), from the monitor's fire path with a capturing writer. */
async function replacementFor(exchange, file, cwd, oldRows) {
  const captured = [];
  const etm = Object.create(ETM.prototype);
  Object.assign(etm, {
    debug: () => {},
    config: { projectPath: cwd || '' },
    agentType: 'claude',
    transcriptPath: file,
    sessionId: oldRows[0]?.sessionId || `reobserve-${new Date().toISOString().slice(0, 10)}`,
    observationWriter: { processMessages: async (messages, metadata) => { captured.push({ messages, metadata }); return {}; } },
    _lastFiredExchangeUuid: new Map(),
    _lastFiredExchangeTs: new Map(),
    _firedPromptKeys: new Map(),
    _recordArtifactPatch: () => {},
    _patchRecentObservationsWithArtifacts: async () => {},
  });
  etm._firePromptSetObservation([exchange]);
  for (let i = 0; i < 50 && !captured.length; i++) await new Promise((r) => setTimeout(r, 20));
  await new Promise((r) => setTimeout(r, 50));
  for (const c of captured) {
    delete c.metadata.task_id;              // the live span of NOW, not of the turn
    if (oldRows[0]?.project) c.metadata.project = oldRows[0].project;
    c.metadata.reobservedAt = new Date().toISOString();
  }
  return captured;
}

const files = [];
for (const slug of fs.readdirSync(PROJECTS_DIR)) {
  const dir = path.join(PROJECTS_DIR, slug);
  let names = [];
  try { names = fs.readdirSync(dir); } catch { continue; }
  for (const f of names) {
    const full = path.join(dir, f);
    if (f.endsWith('.jsonl') && fs.statSync(full).mtimeMs >= SINCE) files.push(full);
  }
}

const rows = await hotRows();
const rowsByTranscript = new Map();
for (const r of rows) {
  const k = path.basename(r.transcriptPath);
  if (!rowsByTranscript.has(k)) rowsByTranscript.set(k, []);
  rowsByTranscript.get(k).push(r);
}

const plan = [];
for (const file of files) {
  const own = rowsByTranscript.get(path.basename(file)) || [];
  const { exchanges, aliasOf, cwd } = await turnsOf(file);
  for (const ex of exchanges) {
    const start = Date.parse(ex.timestamp);
    if (!Number.isFinite(start) || start < SINCE || ex.isContinuation) continue;
    const tools = (ex.toolCalls || []).length;
    const end = Date.parse(ex.lastMessageAt || ex.timestamp);
    const mine = own.filter((r) => r.kind !== 'progress' && (
      r.turnKey === ex.id || aliasOf.get(r.turnKey) === ex.id
      || (!r.turnKey && Date.parse(r.createdAt) >= start && Date.parse(r.createdAt) <= end)));
    const fragment = mine.some((r) => r.turnKey && r.turnKey !== ex.id);
    const seen = mine.reduce((n, r) => n + (Number(r.toolCallCount) || 0), 0);
    const premature = mine.length > 0 && seen < tools;
    const lost = mine.length === 0 && tools >= 3;
    if (!(fragment || premature || lost)) continue;
    plan.push({ file, cwd, ex, tools, mine, why: [fragment && 'fragment', premature && `premature ${seen}/${tools}`, lost && 'lost'].filter(Boolean).join(', ') });
  }
}

say(`${files.length} transcripts since ${new Date(SINCE).toISOString()}, ${rows.length} hot claude rows; ${plan.length} turn(s) to re-observe`);
const todo = plan.slice(0, LIMIT);
for (const p of todo) {
  const head = String(p.ex.userMessage || '').replace(/\s+/g, ' ').slice(0, 70);
  say(`  ${p.ex.timestamp}  ${p.tools} tools  [${p.why}]  "${head}"`);
  for (const r of p.mine) say(`      old ${r.id.slice(0, 8)} q=${r.quality} tools=${r.toolCallCount} ${String(r.summary || '').split('\n')[0].slice(0, 80)}`);
}
if (!APPLY) { say('DRY RUN — re-run with --apply'); process.exit(0); }

const { dataHome } = require('../lib/paths/data-home.cjs');
const outDir = path.join(typeof dataHome === 'function' ? dataHome() : path.join(os.homedir(), '.coding', 'data'), 'var', 'observation-reobserve');
fs.mkdirSync(outDir, { recursive: true });
const backup = path.join(outDir, `replaced-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
fs.writeFileSync(backup, JSON.stringify(todo.map((p) => ({ turn: p.ex.id, why: p.why, rows: p.mine })), null, 1));
say(`backup of the rows being replaced: ${backup}`);

/** One payload for the whole turn: recapture batches merged (summary covers all of it). */
function mergePayloads(payloads) {
  const messages = payloads.flatMap((p) => p.messages);
  const md = { ...payloads[0].metadata };
  md.toolCallCount = payloads.reduce((n, p) => n + (Number(p.metadata.toolCallCount) || 0), 0);
  const union = (k) => [...new Set(payloads.flatMap((p) => p.metadata[k] || []))];
  if (union('modifiedFiles').length) md.modifiedFiles = union('modifiedFiles'); else delete md.modifiedFiles;
  if (union('readFiles').length) md.readFiles = union('readFiles'); else delete md.readFiles;
  return { messages, metadata: md };
}

const post = (route, body) => fetch(`${OBS_API}${route}`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});

const tally = { inPlace: 0, created: 0, extraDeleted: 0, extraKept: 0, skipped: 0, failed: 0 };
for (const p of todo) {
  const tag = p.ex.id.slice(0, 8);
  const payloads = await replacementFor(p.ex, p.file, p.cwd, p.mine);
  if (!payloads.length) { tally.skipped++; say(`  skip ${tag}: nothing to observe (running turn or no assistant output)`); continue; }
  const whole = mergePayloads(payloads);
  if (!p.mine.length) {
    const r = await post('/api/observations/messages', whole);
    if (r.ok) { tally.created++; say(`  ${tag}: lost turn observed`); } else { tally.failed++; say(`  FAILED ${tag}: HTTP ${r.status}`); }
    continue;
  }
  // The row the turn is keyed by carries the whole turn; others were fragments.
  const primary = p.mine.find((r) => r.turnKey === p.ex.id) || [...p.mine].sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))[0];
  const r = await post('/api/observations/reobserve', { id: primary.id, ...whole });
  const body = await r.json().catch(() => ({}));
  if (!r.ok || !body.updated) { tally.failed++; say(`  FAILED ${tag}: HTTP ${r.status} ${JSON.stringify(body).slice(0, 160)} — row left as it was`); continue; }
  tally.inPlace++;
  const extras = p.mine.filter((x) => x.id !== primary.id);
  const deletable = extras.filter((x) => !x.digested_at);
  tally.extraKept += extras.length - deletable.length;
  if (deletable.length) {
    const d = await post('/api/observations/delete', { ids: deletable.map((x) => x.id) });
    if (d.ok) tally.extraDeleted += deletable.length;
  }
  say(`  ${tag}: re-observed in place (${whole.metadata.toolCallCount} tools, quality ${body.quality})${extras.length ? `, ${deletable.length} fragment row(s) removed, ${extras.length - deletable.length} kept (cited by a digest)` : ''}`);
}
say(`done: ${JSON.stringify(tally)}`);
