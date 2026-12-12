/**
 * Repeated question: the same question asked in ≥ minSessions sessions of the
 * window, the KB never consulted for it, and retrieval has nothing for it
 * now. The answers those sessions reached are the draft's material.
 */

import { isQuestionLike, usedKb } from '../lsl.mjs';
import { clip, isWeak, jaccard, lslRef, takeTop, tokens } from './common.mjs';

export const id = 'repeated-question';

const QUESTION = /\?|^\s*(how|why|what|where|which|when|who|is there|does|do we|can we|explain|wie|warum|was|wo|welche|gibt es)\b/i;

export const isQuestion = (text) => QUESTION.test(String(text ?? '').slice(0, 400));

/** Greedy single-pass clustering on content-word Jaccard against each cluster's first member. */
export function cluster(sets, similarity) {
  const clusters = [];
  for (const s of sets) {
    const t = tokens(s.user);
    if (t.size < 3) continue;
    let home = null;
    for (const c of clusters) {
      if (jaccard(t, c.tokens) >= similarity) { home = c; break; }
    }
    if (home) home.members.push(s);
    else clusters.push({ tokens: t, members: [s] });
  }
  return clusters;
}

export async function detect(ctx, cfg) {
  const minSessions = cfg.minSessions ?? 3;
  const pool = ctx.sets.filter((s) => isQuestionLike(s.user, 25) && isQuestion(s.user) && !usedKb(s));
  const groups = cluster(pool, cfg.similarity ?? 0.5)
    .map((c) => ({ ...c, sessions: new Set(c.members.map((m) => m.session)) }))
    .filter((c) => c.sessions.size >= minSessions)
    .sort((a, b) => b.sessions.size - a.sessions.size);
  const out = [];
  for (const g of groups) {
    if (out.length >= (cfg.maxPerRun ?? 4)) break;
    const sig = [...g.tokens].sort().slice(0, 8).join('+');
    const key = `${id}:${sig}`;
    if (ctx.seen.has(key)) continue;
    const rep = g.members[g.members.length - 1];
    const r = await ctx.retrieval(rep);
    if (!r || !isWeak(r, cfg.minScore ?? 0.3)) continue;
    const members = g.members.slice(-4);
    out.push({
      detector: id,
      key,
      kind: 'add',
      project: rep.project,
      title: clip(rep.user, 100),
      priority: g.sessions.size,
      evidence: members.map((m) => ({ kind: 'lsl', ref: lslRef(m), excerpt: clip(m.user, 200) })),
      context: { asked: g.sessions.size, examples: members.map((m) => ({ question: clip(m.user, 600), answer: clip(m.answer, 1500) })) },
    });
  }
  return takeTop(out, cfg.maxPerRun ?? 4);
}
