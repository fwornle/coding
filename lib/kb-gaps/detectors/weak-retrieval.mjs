/**
 * Weak retrieval, then a long search: the KB offered nothing for a question —
 * or offered items the answer did not use (answer usage, G6) — and the agent
 * went looking through the repo itself (≥ minSearches searches).
 * Whatever it found is what the KB was missing → an Insight draft from that
 * prompt set's result.
 */

import { isQuestionLike, isSearchCall, usedKb, filesTouched } from '../lsl.mjs';
import { clip, isWeak, knowledgeItems, lslRef, takeTop } from './common.mjs';

export const id = 'weak-retrieval';

export async function detect(ctx, cfg) {
  const minSearches = cfg.minSearches ?? 5;
  const candidates = [];
  for (const set of ctx.sets) {
    if (!isQuestionLike(set.user, cfg.minPromptChars ?? 25)) continue;
    if (usedKb(set)) continue;
    const searches = set.tools.filter(isSearchCall);
    if (searches.length < minSearches) continue;
    const key = `${id}:${set.session}:${set.id}`;
    if (ctx.seen.has(key)) continue;
    candidates.push({ set, searches, key });
  }
  // The longest searches first; replays cost a retrieval each, so stop early.
  candidates.sort((a, b) => b.searches.length - a.searches.length);
  const out = [];
  const max = cfg.maxPerRun ?? 8;
  let replays = 0;
  for (const c of candidates) {
    if (out.length >= max || replays > max * 6) break;
    const r = await ctx.retrieval(c.set);
    if (!r) continue;
    if (r.replayed) replays++;
    // Weak: nothing (good) offered — or offered, but the answer used none of it (G6).
    const rec = cfg.unusedIsWeak === false ? null : await ctx.usage?.(c.set);
    const unused = Boolean(rec?.answered && rec.injected.length && !rec.used.length);
    if (!isWeak(r, cfg.minScore ?? 0.3) && !unused) continue;
    const items = knowledgeItems(r);
    out.push({
      detector: id,
      key: c.key,
      kind: 'add',
      project: c.set.project,
      title: clip(c.set.user, 100),
      priority: c.searches.length,
      evidence: [
        { kind: 'lsl', ref: lslRef(c.set), excerpt: clip(c.set.user, 300) },
        { kind: 'retrieval', ref: r.replayed ? 'replay' : 'capture', excerpt: unused ? `${rec.injected.length} item(s) offered, the answer used none` : items.length ? `${items.length} weak item(s), best ${Math.max(...items.map((i) => i.score ?? 0)).toFixed(2)}` : 'no knowledge item offered' },
        { kind: 'search-trail', ref: `${c.searches.length} searches`, excerpt: clip(c.searches.slice(0, 8).map((s) => s.input?.command ?? s.input?.pattern ?? s.input?.file_path ?? s.name).join(' | '), 400) },
      ],
      context: {
        question: c.set.user,
        answer: c.set.answer,
        searches: c.searches.slice(0, 15).map((s) => ({ tool: s.name, input: clip(JSON.stringify(s.input), 200), output: clip(s.output, 300) })),
        files: filesTouched(c.set),
      },
    });
  }
  return takeTop(out, max);
}
