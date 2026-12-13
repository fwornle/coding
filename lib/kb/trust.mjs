// Trust signals the store cannot see by itself (KM roadmap P5).
//
// km-core's computeTrust reads what an entity says about itself (authority,
// freshness, verification, confirmations). Two signals live outside it:
//
//   kb_feedback   agents marking an item used / wrong / stale —
//                 <data home>/var/kb-feedback/<date>.jsonl (lib/kb/access.mjs)
//   reviews       accepted / rejected changesets naming the entity
//
// `trustSignals()` folds both into the `signalsFor(id)` km-core takes. The
// nightly recompute (obs-api POST /api/kb/trust/recompute, started by the
// health coordinator) and the curation gate's trust-on-write both use it.

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const dataHome = require('../paths/data-home.cjs');

/** Feedback older than this no longer counts (a fixed item should recover). */
export const FEEDBACK_WINDOW_DAYS = 180;

export function feedbackDir(env = process.env) {
  return env.KB_FEEDBACK_DIR ?? path.join(dataHome.varDir({ env }), 'kb-feedback');
}

export function trustStateFile(env = process.env) {
  return path.join(dataHome.varDir({ env }), 'kb-trust', 'state.json');
}

const bump = (map, id, key) => {
  const s = map.get(id) ?? {};
  s[key] = (s[key] ?? 0) + 1;
  map.set(id, s);
};

/**
 * kb_feedback per entity of one KB.
 * @returns {Map<string, {used?: number, wrong?: number, stale?: number}>}
 */
export function readFeedback({ kb = 'coding', dir = feedbackDir(), now = new Date(), windowDays = FEEDBACK_WINDOW_DAYS } = {}) {
  const out = new Map();
  if (!fs.existsSync(dir)) return out;
  const since = new Date(now.getTime() - windowDays * 86_400_000).toISOString().slice(0, 10);
  for (const f of fs.readdirSync(dir).filter((n) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(n)).sort()) {
    if (f.slice(0, 10) < since) continue;
    for (const line of fs.readFileSync(path.join(dir, f), 'utf8').split('\n')) {
      if (!line.trim()) continue;
      let r;
      try { r = JSON.parse(line); } catch { continue; }
      if (!r?.id || (r.kb ?? 'coding') !== kb) continue;
      if (['used', 'wrong', 'stale'].includes(r.verdict)) bump(out, String(r.id), r.verdict);
    }
  }
  return out;
}

/**
 * Accepted / rejected changesets per entity they name.
 * @param {Array<{status: string, ops?: object[]}>} changesets
 */
export function readReviews(changesets = []) {
  const out = new Map();
  for (const cs of changesets) {
    const key = cs.status === 'accepted' ? 'accepted' : cs.status === 'rejected' ? 'rejected' : null;
    if (!key) continue;
    const ids = new Set();
    for (const op of cs.ops ?? []) {
      const id = op.entity?.id ?? op.id;
      if (id && (op.type === 'putEntity' || op.type === 'mergeAttributes')) ids.add(String(id));
    }
    for (const id of ids) bump(out, id, key);
  }
  return out;
}

/** `signalsFor(id)` over feedback and reviews; undefined when there is none. */
export function trustSignals({ feedback = new Map(), reviews = new Map() } = {}) {
  return (id) => {
    const f = feedback.get(id);
    const r = reviews.get(id);
    return f || r ? { ...f, ...r } : undefined;
  };
}
