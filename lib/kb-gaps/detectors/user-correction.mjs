/**
 * User correction: right after the agent used a KB item — read through `kb` /
 * the knowledge MCP (cites in the transcript), or injected and used by its
 * answer (answer usage, G6; every injected insight when that is unknown) — the
 * user's next turn corrects it, on the item's own topic.
 * Proposes an update (or a supersede, which the reviewer can choose instead).
 */

import { parseCite } from '../../kb/access.mjs';
import { clip, containment, knowledgeItems, lslRef, takeTop, tokens } from './common.mjs';

export const id = 'user-correction';

const CORRECTION = /^\s*(no[,.!\s]|nope\b|wrong\b|that'?s (not|wrong|incorrect|outdated)|this is (not|wrong)|not (true|correct|right)\b|incorrect\b|actually[, ]|you('re| are) wrong|that was (wrong|fixed|removed|changed)|it'?s no longer|nein[,.!\s]|falsch\b|stimmt nicht)/i;

export const isCorrection = (text) => CORRECTION.test(String(text ?? '').slice(0, 200));

/**
 * The items the agent relied on in a prompt set: cites it read through kb tools,
 * plus what was injected — narrowed to what its answer used when the answer
 * usage (G6) is known, every injected insight otherwise.
 */
async function itemsUsed(ctx, set) {
  const ids = new Set(set.cites.map((c) => parseCite(c)).filter((p) => p.kb === 'coding').map((p) => p.id));
  const rec = await ctx.usage?.(set);
  if (rec?.answered) {
    for (const u of rec.used) {
      const p = parseCite(u.cite);
      if (p.kb === 'coding') ids.add(p.id);
    }
  } else {
    const cap = await ctx.capture?.(set);
    for (const i of knowledgeItems(cap)) if (i.tier === 'insights') ids.add(i.id);
  }
  return [...ids].map((x) => ctx.entities.get(x)).filter(Boolean);
}

export async function detect(ctx, cfg) {
  const out = [];
  const bySession = new Map();
  for (const s of ctx.sets) {
    const list = bySession.get(s.session) ?? [];
    list.push(s);
    bySession.set(s.session, list);
  }
  for (const sets of bySession.values()) {
    for (let i = 1; i < sets.length; i++) {
      const cur = sets[i];
      if (!isCorrection(cur.user)) continue;
      const prev = sets[i - 1];
      const used = await itemsUsed(ctx, prev);
      if (!used.length) continue;
      const words = tokens(cur.user);
      let best = null;
      for (const e of used) {
        const score = containment(words, tokens(`${e.name} ${e.description ?? ''}`));
        if (!best || score > best.score) best = { e, score };
      }
      if (!best || best.score < (cfg.minOverlap ?? 0.2)) continue;
      const key = `${id}:${cur.session}:${cur.id}:${best.e.id}`;
      if (ctx.seen.has(key)) continue;
      out.push({
        detector: id,
        key,
        kind: 'update',
        project: best.e.metadata?.project ?? cur.project,
        target: best.e,
        title: `Corrected: ${best.e.name}`,
        priority: Math.round(best.score * 100),
        evidence: [
          { kind: 'lsl', ref: lslRef(prev), excerpt: `agent used it for: ${clip(prev.user, 200)}` },
          { kind: 'lsl', ref: lslRef(cur), excerpt: `user: ${clip(cur.user, 400)}` },
        ],
        context: { usedFor: prev.user, agentSaid: clip(prev.answer, 1500), correction: cur.user, agentAfter: clip(cur.answer, 1500) },
      });
    }
  }
  return takeTop(out, cfg.maxPerRun ?? 5);
}
