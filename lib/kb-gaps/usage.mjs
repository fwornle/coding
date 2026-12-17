/**
 * Which injected knowledge an answer actually used (KM roadmap, remaining gap G6).
 *
 * A retrieval capture (`.data/retrieval-captures/<task_id>.jsonl`, one line per
 * turn) records what the prompt hook injected; nothing recorded which of it the
 * agent relied on. AWS Context joins agent and retrieval traces on the session
 * so every step can be replayed. Here the join is the capture ↔ the agent's own
 * transcript: for Claude the hook's `task_id` IS the transcript id
 * (`~/.claude/projects/<dir>/<session>.jsonl`), and the capture's query is the
 * turn's prompt. The LSL is not used: it keeps an agentic turn's tool calls but
 * not the assistant's text, so it has no answer to attribute.
 *
 * An injected item counts as used when, in that turn, the agent
 *
 *   cited   names its cite (`kb://coding/Insight/<id>`) or its id
 *   read    read it through `kb` / the knowledge MCP
 *   echoed  repeats its specific terms in its text: code-like backticked spans,
 *           paths, identifiers (camelCase, snake_case, kebab-case with 2+ parts,
 *           CONSTANTS) — at least two of them, or one path — that the prompt
 *           did not already contain (repeating the question proves nothing)
 *
 * Deterministic and cheap: no LLM, no embedding. It misses an item whose idea
 * the agent used in its own words; it never credits an item for words the user
 * supplied. Cites the agent read that injection did not offer are kept as
 * `readOnly` (it went looking for them).
 *
 * Stored per session under `<data home>/var/kb-usage/<session>.jsonl`, one line
 * per captured turn: `{session, turn, capturedAt, at, agent, injected[],
 * used[{cite, how, terms?}], readOnly[], answered}` — join keys (the capture's
 * `task_id` and `turn`) and cite lists only; prompts and answers stay where
 * they are. Claude only for now: the other agents' transcripts are not read.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

import { sanitizeCaptureId } from '../../src/retrieval/capture-store.js';

const require = createRequire(import.meta.url);
const dataHome = require('../paths/data-home.cjs');

const CITE = /kb:\/\/(?:coding|okb)\/[A-Za-z0-9_-]+\/[0-9a-f-]{8,}/g;

export const usageDir = (env = process.env) => path.join(dataHome.varDir({ env }), 'kb-usage');

/** Text of an injected item as it was injected: its title and preview. */
const itemText = (i) => {
  const p = i.payload ?? {};
  return [p.topic, p.theme, p.summary_preview].filter(Boolean).join('\n');
};

const idOfCite = (cite) => String(cite ?? '').split('/').pop();

/** A path that points somewhere: a file (has an extension) or at least two segments. */
const pathLike = (t) => {
  const segs = t.replace(/^[~.]?\/+/, '').split('/').filter(Boolean);
  return /\.[a-z0-9]{1,6}$/.test(t) ? segs.length >= 2 || !t.startsWith('~') : segs.length >= 2;
};

/** A kebab-case word that names something: 2+ hyphens or a digit (`re-run`, `single-owner` do not). */
const kebabName = (t) => (t.match(/-/g) ?? []).length >= 2 || /\d/.test(t);

/**
 * The specific terms of a text, lowercased: code-like backticked tokens,
 * paths, and identifiers (camelCase, snake_case, CONSTANTS, kebab-case names).
 * Generic words, hyphenated English and command lines never qualify, so an
 * answer cannot "use" an item by sharing vocabulary or a `git` command with it.
 */
export function specificTerms(text) {
  const s = String(text ?? '');
  const out = new Set();
  const add = (t, backticked) => {
    const x = t.replace(/[.,:;)]+$/, '');
    if (x.length < 5 || /^https?:/.test(x)) return;
    if (x.includes('/')) { if (pathLike(x) && !/^(origin|upstream|refs)\//i.test(x)) out.add(x.toLowerCase()); return; }
    if (/^[a-z][a-z0-9]*(-[a-z0-9]+)+$/.test(x) && !backticked && !kebabName(x)) return;
    out.add(x.toLowerCase());
  };
  // One backticked token that looks like code; a phrase or command line is split into words below.
  for (const m of s.matchAll(/`([^`\s]{5,120})`/g)) {
    if (/[/._\-(:=@]|[a-z][A-Z]/.test(m[1])) add(m[1], true);
  }
  const WORD = /(?<![\w./-])([A-Za-z0-9_.@~-]*\/[A-Za-z0-9_./@-]+|[a-z]+[A-Z][A-Za-z0-9]+|[a-z0-9]+(?:_[a-z0-9]+)+|[a-z][a-z0-9]+(?:-[a-z0-9]+)+|[A-Z][A-Z0-9]*_[A-Z0-9_]{2,})(?![\w/])/g;
  for (const m of s.matchAll(WORD)) add(m[1], false);
  return out;
}

const isPath = (t) => t.includes('/') && /\.[a-z0-9]{1,6}$/.test(t) && t.split('/').filter(Boolean).length >= 2;

/**
 * Attribute one answer.
 * @param {{answer: string, user?: string, injected: object[], read?: string[]}} o
 *   injected: capture items ({cite, id, payload}); read: cites the agent saw through kb tools
 * @returns {{injected: string[], used: Array<{cite: string, how: 'cited'|'read'|'echoed', terms?: string[]}>, readOnly: string[]}}
 */
export function attributeAnswer({ answer, user = '', injected, read = [] }) {
  const a = String(answer ?? '');
  const al = a.toLowerCase();
  const asked = String(user ?? '').toLowerCase();
  const cited = new Set(a.match(CITE) ?? []);
  const readSet = new Set(read);
  const items = (injected ?? []).filter((i) => i?.cite);
  const seen = new Set();
  const used = [];
  for (const i of items) {
    if (seen.has(i.cite)) continue;
    seen.add(i.cite);
    const id = idOfCite(i.cite);
    if (cited.has(i.cite) || (id.length >= 8 && al.includes(id.toLowerCase()))) { used.push({ cite: i.cite, how: 'cited' }); continue; }
    if (readSet.has(i.cite)) { used.push({ cite: i.cite, how: 'read' }); continue; }
    const terms = [...specificTerms(itemText(i))].filter((t) => al.includes(t) && !asked.includes(t));
    if (terms.length >= 2 || terms.some(isPath)) used.push({ cite: i.cite, how: 'echoed', terms: terms.slice(0, 6) });
  }
  return {
    injected: [...seen],
    used,
    readOnly: [...new Set([...readSet, ...cited])].filter((c) => !seen.has(c)),
  };
}

const TOOL_READS = /^mcp__knowledge__|^kb_/;

function textBlocks(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((b) => b?.type === 'text').map((b) => b.text ?? '').join('\n');
}

/** A prompt the user typed (not a tool result, harness meta line or local command echo). */
function isPrompt(o) {
  if (o.type !== 'user' || o.isMeta || o.isSidechain) return false;
  const c = o.message?.content;
  if (Array.isArray(c) && c.length && c.every((b) => b?.type === 'tool_result')) return false;
  const t = textBlocks(c).trim();
  return Boolean(t) && !t.startsWith('<local-command') && !t.startsWith('<command-name>');
}

/**
 * A Claude transcript as turns: `[{time, user, answer, reads[]}]` — answer is
 * all the assistant's text in the turn, reads the cites it fetched through kb
 * tools (MCP, or `kb …` in Bash).
 */
export function claudeTurns(file) {
  let lines;
  try { lines = fs.readFileSync(file, 'utf8').split('\n'); } catch { return []; }
  const turns = [];
  let cur = null;
  const kbCalls = new Set();
  for (const line of lines) {
    if (!line.trim()) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    if (o.isSidechain) continue;
    if (isPrompt(o)) {
      cur = { time: o.timestamp ?? null, user: textBlocks(o.message.content), answer: '', reads: [] };
      turns.push(cur);
      continue;
    }
    if (!cur) continue;
    const content = o.message?.content;
    if (o.type === 'assistant' && Array.isArray(content)) {
      for (const b of content) {
        if (b?.type === 'text' && b.text) cur.answer += `${b.text}\n`;
        if (b?.type === 'tool_use') {
          const input = JSON.stringify(b.input ?? {});
          const kb = TOOL_READS.test(b.name ?? '') || (/^(Bash|bash)$/.test(b.name ?? '') && /(^|[\s;&|/])kb\s+(get|search|retrieve|traverse|rca)\b/.test(String(b.input?.command ?? '')));
          if (kb) {
            kbCalls.add(b.id);
            for (const c of input.match(CITE) ?? []) if (!cur.reads.includes(c)) cur.reads.push(c);
          }
        }
      }
    } else if (o.type === 'user' && Array.isArray(content)) {
      for (const b of content) {
        if (b?.type !== 'tool_result' || !kbCalls.has(b.tool_use_id)) continue;
        const out = typeof b.content === 'string' ? b.content : textBlocks(b.content);
        for (const c of out.match(CITE) ?? []) if (!cur.reads.includes(c)) cur.reads.push(c);
      }
    }
  }
  return turns;
}

const norm = (s) => String(s ?? '').replace(/\s+/g, ' ').trim().toLowerCase();

/** The transcript turn a capture line belongs to: same prompt, nearest in time (≤ windowMs). */
export function turnOf(capture, turns, windowMs = 10 * 60_000) {
  const q = norm(capture.meta?.query);
  if (!q) return null;
  const t = Date.parse(capture.capturedAt);
  let best = null;
  for (const turn of turns) {
    const p = norm(turn.user);
    if (!p || !(p.startsWith(q.slice(0, 200)) || q.startsWith(p.slice(0, 200)))) continue;
    const d = Math.abs(Date.parse(turn.time) - t);
    if (Number.isNaN(d) || d > windowMs) continue;
    if (!best || d < best.d) best = { turn, d };
  }
  return best?.turn ?? null;
}

/** `~/.claude/projects/<any>/<session>.jsonl`, or null. */
export function claudeTranscriptFinder(root = path.join(os.homedir(), '.claude', 'projects')) {
  let dirs = null;
  return (session) => {
    dirs ??= (() => { try { return fs.readdirSync(root).map((d) => path.join(root, d)); } catch { return []; } })();
    for (const d of dirs) {
      const f = path.join(d, `${session}.jsonl`);
      if (fs.existsSync(f)) return f;
    }
    return null;
  };
}

/**
 * Usage records for every captured turn (since `since`) whose transcript is on
 * this machine. A captured turn without a matching transcript turn is skipped
 * (the transcript was not found, or its prompt never reached it).
 */
export function usageFromCaptures({ capturesDir, since = null, transcriptOf = claudeTranscriptFinder() } = {}) {
  const t0 = since ? new Date(since).getTime() : 0;
  let files = [];
  try { files = fs.readdirSync(capturesDir).filter((f) => f.endsWith('.jsonl')); } catch { return { records: [], sessions: 0, transcripts: 0 }; }
  const records = [];
  let sessions = 0;
  let transcripts = 0;
  for (const f of files) {
    const caps = readJsonl(path.join(capturesDir, f)).filter((c) => !t0 || Date.parse(c.capturedAt) >= t0);
    if (!caps.length) continue;
    sessions++;
    const session = caps[0].task_id ?? f.slice(0, -'.jsonl'.length);
    const file = transcriptOf(session);
    if (!file) continue;
    transcripts++;
    const turns = claudeTurns(file);
    for (const cap of caps) {
      const turn = turnOf(cap, turns);
      if (!turn) continue;
      const r = attributeAnswer({ answer: turn.answer, user: turn.user, injected: cap.items, read: turn.reads });
      records.push({
        session, turn: cap.turn ?? null, capturedAt: cap.capturedAt ?? null, at: turn.time, agent: 'claude',
        answered: turn.answer.trim().length > 0, ...r,
      });
    }
  }
  return { records, sessions, transcripts };
}

/** Merge records into their session files (keyed by capture turn; a rerun replaces). */
export function saveUsage(records, dir = usageDir()) {
  const bySession = new Map();
  for (const r of records) {
    const l = bySession.get(r.session) ?? [];
    l.push(r);
    bySession.set(r.session, l);
  }
  fs.mkdirSync(dir, { recursive: true });
  for (const [session, list] of bySession) {
    const file = path.join(dir, `${sanitizeCaptureId(session)}.jsonl`);
    const rows = new Map(readJsonl(file).map((r) => [r.turn, r]));
    for (const r of list) rows.set(r.turn, r);
    const sorted = [...rows.values()].sort((x, y) => String(x.at ?? '').localeCompare(String(y.at ?? '')));
    fs.writeFileSync(`${file}.tmp`, `${sorted.map((r) => JSON.stringify(r)).join('\n')}\n`);
    fs.renameSync(`${file}.tmp`, file);
  }
  return bySession.size;
}

function readJsonl(file) {
  try {
    return fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim()).flatMap((l) => {
      try { return [JSON.parse(l)]; } catch { return []; }
    });
  } catch {
    return [];
  }
}

/** Every stored record (optionally since a date). */
export function loadUsage({ dir = usageDir(), since = null } = {}) {
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')); } catch { return []; }
  const t = since ? new Date(since).toISOString() : null;
  return files.flatMap((f) => readJsonl(path.join(dir, f))).filter((r) => !t || String(r.at ?? '') >= t);
}

/**
 * Totals: turns with a capture, items injected, items used (by how), share
 * used, per agent; and the items injected most often without ever being used.
 */
export function usageReport(records, { top = 10, minInjected = 3 } = {}) {
  const tot = { turns: 0, injected: 0, used: 0, how: { cited: 0, read: 0, echoed: 0 }, turnsUsingAny: 0, readOnly: 0 };
  const perAgent = {};
  const perItem = new Map();
  for (const r of records) {
    const a = (perAgent[r.agent ?? 'unknown'] ??= { turns: 0, injected: 0, used: 0 });
    tot.turns++; a.turns++;
    tot.injected += r.injected.length; a.injected += r.injected.length;
    tot.used += r.used.length; a.used += r.used.length;
    tot.readOnly += r.readOnly?.length ?? 0;
    if (r.used.length) tot.turnsUsingAny++;
    for (const u of r.used) tot.how[u.how] = (tot.how[u.how] ?? 0) + 1;
    const usedSet = new Set(r.used.map((u) => u.cite));
    for (const c of r.injected) {
      const it = perItem.get(c) ?? { cite: c, injected: 0, used: 0 };
      it.injected++;
      if (usedSet.has(c)) it.used++;
      perItem.set(c, it);
    }
  }
  const share = (u, i) => (i ? Number((u / i).toFixed(3)) : null);
  tot.shareUsed = share(tot.used, tot.injected);
  for (const a of Object.values(perAgent)) a.shareUsed = share(a.used, a.injected);
  const neverUsed = [...perItem.values()].filter((i) => i.used === 0 && i.injected >= minInjected)
    .sort((x, y) => y.injected - x.injected).slice(0, top);
  return { ...tot, perAgent, neverUsed };
}

/** Records by capture key (`<task_id>#<turn>`), for joining a capture back to its usage. */
export const usageIndex = (records) => new Map(records.map((r) => [`${r.session}#${r.turn}`, r]));
