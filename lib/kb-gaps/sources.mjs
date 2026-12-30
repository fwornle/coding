/**
 * The gap miner's inputs, each behind one function so the detectors stay pure
 * and the tests can hand them fixtures:
 *
 *   historyRepos()      repos with LSL transcripts (lib/teams/discover.mjs)
 *   captureLookup()     what retrieval injected per turn (evalDir('retrieval-captures'))
 *   replayRetrieval()   what retrieval WOULD inject now (POST /api/retrieve) —
 *                       for turns with no capture: Claude sessions have run
 *                       without the injection hook since 2026-10, so most
 *                       turns have none
 *   readFeedback()      kb feedback lines (<data home>/var/kb-feedback)
 *   listEntities()      the coding KB's entities (obs-api /api/v1/entities)
 *   listChangesets()    earlier gap-miner changesets (dedupe, acceptance)
 */

import fs from 'node:fs';
import path from 'node:path';
import { evalDir } from '../paths/index.mjs';
import { createRequire } from 'node:module';

import { discoveredProjects } from '../teams/discover.mjs';
import { obsApiPort } from '../kb/obs-api-endpoint.mjs';
import { sanitizeCaptureId } from '../../src/retrieval/capture-store.js';

const require = createRequire(import.meta.url);
const dataHome = require('../paths/data-home.cjs');
const { repoHistoryDir } = require('../history/paths.cjs');
const teamsConfig = require('../teams/config.cjs');

export const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..');

export const obsApiBase = (env = process.env) => (env.KB_CODING_URL || `http://localhost:${obsApiPort({ env })}`).replace(/\/+$/, '');

/** [{repo, name, project, history}] for every discovered repo with transcripts. */
export function historyRepos({ exclude = [], opts = {} } = {}) {
  const out = [];
  let repos = [];
  try { repos = discoveredProjects(opts); } catch { repos = [{ path: REPO_ROOT, name: path.basename(REPO_ROOT) }]; }
  for (const r of repos) {
    const repo = r.hostPath || r.path;
    if (!repo || exclude.includes(r.name)) continue;
    const history = repoHistoryDir(repo);
    try { if (!fs.statSync(history).isDirectory()) continue; } catch { continue; }
    let project = r.name;
    try { project = teamsConfig.projectIdFor(repo) || r.name; } catch { /* the repo name */ }
    out.push({ repo, name: r.name, project, history });
  }
  return out;
}

const norm = (s) => String(s ?? '').replace(/\s+/g, ' ').trim().toLowerCase();

/**
 * The capture of a prompt: `(session, prompt, time) → capture | null`.
 *
 * The injection hook sends the AGENT's session id as `task_id` and the prompt
 * as the query. The LSL never records that id — its `session` is the LSL
 * file's own — so a session-keyed lookup found nothing for interactive
 * sessions, and every turn fell back to a replay. Captures are therefore
 * indexed by query across all files: the match is the capture whose query is
 * the prompt (either a prefix of the other, first 200 characters) taken
 * nearest the prompt's time, within `windowMs`. A capture file named after
 * the session (experiment cells, where the ids agree) is preferred.
 */
export function captureLookup({ dir = evalDir('retrieval-captures'), windowMs = 10 * 60_000 } = {}) {
  let index = null;
  const load = () => {
    index = { byKey: new Map(), bySession: new Map() };
    let files = [];
    try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')); } catch { /* none */ }
    for (const f of files) {
      const turns = [];
      try {
        for (const line of fs.readFileSync(path.join(dir, f), 'utf8').split('\n')) {
          if (!line.trim()) continue;
          try { turns.push(JSON.parse(line)); } catch { /* skip */ }
        }
      } catch { /* unreadable */ }
      index.bySession.set(f.slice(0, -'.jsonl'.length), turns);
      for (const c of turns) {
        const k = norm(c.meta?.query).slice(0, 60);
        if (!k) continue;
        const l = index.byKey.get(k) ?? [];
        l.push(c);
        index.byKey.set(k, l);
      }
    }
  };
  const same = (p, c) => {
    const q = norm(c.meta?.query);
    return q && (p.startsWith(q.slice(0, 200)) || q.startsWith(p.slice(0, 200)));
  };
  return (session, prompt, time = null) => {
    if (!index) load();
    const p = norm(prompt);
    if (!p) return null;
    const own = session ? index.bySession.get(sanitizeCaptureId(session)) : null;
    const pool = own?.some((c) => same(p, c)) ? own : (index.byKey.get(p.slice(0, 60)) ?? []);
    const hits = pool.filter((c) => same(p, c));
    if (!hits.length) return null;
    const t = time ? Date.parse(time) : NaN;
    if (Number.isNaN(t)) return own === pool ? hits[0] : null;
    let best = null;
    for (const c of hits) {
      const d = Math.abs(Date.parse(c.capturedAt) - t);
      if (d <= windowMs && (!best || d < best.d)) best = { c, d };
    }
    return best?.c ?? null;
  };
}

/** What injection would offer for `query` in `cwd` now: the hook's own parameters. */
export async function replayRetrieval(query, { cwd, env = process.env, fetchImpl = fetch, timeoutMs = 20000 } = {}) {
  try {
    const res = await fetchImpl(`${obsApiBase(env)}/api/retrieve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      // /api/retrieve refuses queries over 500 characters (HTTP 400): sliced to 2,000, every
      // long question came back null and the detectors skipped it.
      body: JSON.stringify({ query: String(query).slice(0, 500), budget: 1000, threshold: 0.75, context: { cwd } }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const j = await res.json();
    return { items: j.items ?? [], meta: j.meta ?? {}, replayed: true };
  } catch {
    return null;
  }
}

/** Feedback records at or after `since`. */
export function readFeedback({ since = null, dir = null, env = process.env } = {}) {
  const d = dir ?? env.KB_FEEDBACK_DIR ?? path.join(dataHome.varDir({ env }), 'kb-feedback');
  const out = [];
  let files = [];
  try { files = fs.readdirSync(d).filter((f) => f.endsWith('.jsonl')).sort(); } catch { return out; }
  const day = since ? new Date(since).toISOString().slice(0, 10) : '';
  for (const f of files) {
    if (day && f.slice(0, 10) < day) continue;
    for (const line of fs.readFileSync(path.join(d, f), 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        const r = JSON.parse(line);
        if (!since || r.at >= new Date(since).toISOString()) out.push(r);
      } catch { /* skip */ }
    }
  }
  return out;
}

async function getJson(url, { fetchImpl = fetch, timeoutMs = 60000 } = {}) {
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
  const j = await res.json();
  if (!res.ok || j?.success === false) throw new Error(`${url} → HTTP ${res.status}: ${j?.error ?? ''}`);
  return j?.data ?? j;
}

export const listEntities = ({ env = process.env, fetchImpl } = {}) =>
  getJson(`${obsApiBase(env)}/api/v1/entities?limit=1000000`, { fetchImpl });

export const listChangesets = ({ env = process.env, fetchImpl } = {}) =>
  getJson(`${obsApiBase(env)}/api/v1/changesets?source=gap-miner&limit=5000`, { fetchImpl });

/** Whether the human is at the keyboard (health coordinator) — the gate for background LLM. */
export async function userActive({ env = process.env, fetchImpl = fetch } = {}) {
  try {
    const port = env.HEALTH_COORDINATOR_PORT || '3034';
    const res = await fetchImpl(`http://localhost:${port}/health/state`, { signal: AbortSignal.timeout(5000) });
    const s = await res.json();
    return s.user_active === true;
  } catch {
    return false;
  }
}
