/**
 * Contradicted item: an agent marked a KB item `wrong` or `stale` with
 * `kb feedback` / kb_feedback. One finding per item (its newest reports),
 * proposing an update that fixes what the notes say.
 */

import { parseCite } from '../../kb/access.mjs';
import { clip, takeTop } from './common.mjs';

export const id = 'contradicted';

export async function detect(ctx, cfg) {
  const byId = new Map();
  for (const f of ctx.feedback) {
    if (!['wrong', 'stale'].includes(f.verdict)) continue;
    const p = parseCite(f.cite ?? f.id);
    if (p.kb && p.kb !== 'coding') continue; // OKB updates are reviewed in OKM
    const list = byId.get(p.id) ?? [];
    list.push(f);
    byId.set(p.id, list);
  }
  const out = [];
  for (const [entityId, reports] of byId) {
    const target = ctx.entities.get(entityId);
    if (!target) continue;
    const latest = reports.map((r) => r.at).sort().pop();
    const key = `${id}:${entityId}:${latest}`;
    if (ctx.seen.has(key)) continue;
    out.push({
      detector: id,
      key,
      kind: 'update',
      project: target.metadata?.project ?? null,
      target,
      title: `${reports.some((r) => r.verdict === 'wrong') ? 'Wrong' : 'Stale'}: ${target.name}`,
      priority: reports.length * 10 + (reports.some((r) => r.verdict === 'wrong') ? 5 : 0),
      evidence: reports.slice(-5).map((r) => ({
        kind: 'feedback',
        ref: `${r.verdict} by ${r.agent ?? 'agent'} at ${r.at}${r.session ? ` (session ${r.session})` : ''}`,
        excerpt: clip(r.note ?? '', 400),
      })),
      context: { reports: reports.slice(-5).map((r) => ({ verdict: r.verdict, note: r.note, query: r.query })) },
    });
  }
  return takeTop(out, cfg.maxPerRun ?? 8);
}
