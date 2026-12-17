/**
 * Shared shapes for the gap detectors.
 *
 * A detector is `async detect(ctx, cfg) → Finding[]`, pure over ctx:
 *   ctx.sets         prompt sets (lib/kb-gaps/lsl.mjs) of the mining window
 *   ctx.retrieval    async (set) → {items, replayed} | null   (capture, else replay)
 *   ctx.usage        async (set) → answer-usage record (usage.mjs) | null
 *   ctx.feedback     kb feedback records
 *   ctx.entities     Map id → entity (coding KB)
 *   ctx.repoOf       project id → repo path | null
 *   ctx.seen         Set of finding keys already proposed or skipped
 *
 * Finding = {
 *   detector, key, kind: 'add'|'update', project,
 *   target?: entity,                 // for updates
 *   title, priority,                 // higher first
 *   evidence: [{kind, ref, excerpt?}],
 *   context: {...},                  // what the drafting prompt gets
 * }
 */

import path from 'node:path';

export const clip = (s, n) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

const STOP = new Set(`the and for that this with from are was were been have has had not but what how why when where which who will can
does did should would could may about into out all also just than then very some any each use using used make like need know here
there you your our its their they them she his her him its into onto over under again more most other such only own same too
please let lets now still want wants just get got going yes okay sure thanks thank der die das und ist nicht mit von auf für ein eine`.split(/\s+/));

/** Content words of a text, lowercased, for overlap and clustering. */
export function tokens(text) {
  return new Set(String(text ?? '').toLowerCase().replace(/`[^`]*`/g, ' ').match(/[a-z][a-z0-9_.-]{2,}/g)?.filter((w) => !STOP.has(w)) ?? []);
}

export function jaccard(a, b) {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return inter / (a.size + b.size - inter);
}

/** Share of `a`'s words found in `b` (how much of a correction is about an item). */
export function containment(a, b) {
  if (!a.size) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return inter / a.size;
}

/** Where a prompt set lives, as evidence: `<repo>/.coding/history/…jsonl#<promptSetId>`. */
export function lslRef(set) {
  const rel = set.repo ? path.relative(set.repo, set.file) : path.basename(set.file);
  return `${set.repo ? `${path.basename(set.repo)}/` : ''}${rel}#${set.id}`;
}

/** Retrieval items that count as knowledge (working memory is not an answer). */
export const knowledgeItems = (r) => (r?.items ?? []).filter((i) => i.tier === 'insights' || i.tier === 'kg_entities');

/**
 * Weak = nothing offered, or only vector hits whose similarity is below
 * minScore. Keyword hits score on another scale (>1); one of them counts as an
 * offer, because the judge already passed it.
 */
export function isWeak(r, minScore) {
  const items = knowledgeItems(r);
  if (!items.length) return true;
  return items.every((i) => typeof i.score === 'number' && i.score <= 1 && i.score < minScore);
}

export const takeTop = (findings, n) => findings.sort((a, b) => b.priority - a.priority).slice(0, n);
