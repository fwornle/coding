// lib/kb/insight-lineage.mjs — Insight → Digest lineage edges.
//
// An insight stores the digests it was synthesized from as
// `metadata.digest_ids` (the digests' legacy ids). This module turns that
// list into `synthesizedFrom` edges (Insight → Digest), the insight-level
// twin of the Digest → Observation `derivedFrom` edges the consolidator
// writes. Without the edges the lineage existed only as an id list that no
// graph walk, `kb get` or viewer followed.
//
// Only digests still in the graph can be linked: the graph keeps recent
// digests, older ones live in the cold store alone
// (observation-export/digests.json). GET /api/coding/insights/:id/lineage
// reads both, so it answers for every insight; the edges cover the rest of
// the graph tooling.

/** An id list stored as an array or as a JSON string. */
export function digestIdsOf(entity) {
  const v = entity?.metadata?.digest_ids;
  if (Array.isArray(v)) return v;
  if (typeof v === 'string' && v.startsWith('[')) {
    try { const a = JSON.parse(v); return Array.isArray(a) ? a : []; } catch { return []; }
  }
  return [];
}

/**
 * Add the missing `synthesizedFrom` edges from one insight to its digests.
 * A digest not (or no longer) in the store is skipped. km-core addRelation
 * is NOT idempotent on (from, to, type), so the existing edges are read once
 * and only the missing ones are written.
 *
 * @param {object} kmStore  km-core store (findRelations, findByLegacyId, addRelation)
 * @param {string} insightId  the insight's km-core id
 * @param {string[]} digestIds  digest legacy ids (what digest_ids stores)
 * @param {{dryRun?: boolean, source?: string}} [opts]
 * @returns {Promise<{added: number, linked: number, notInGraph: number}>}
 *   added: edges written (or that would be, on a dry run); linked: edges
 *   already there; notInGraph: digest ids the graph does not hold.
 */
export async function linkInsightToDigests(kmStore, insightId, digestIds, opts = {}) {
  const out = { added: 0, linked: 0, notInGraph: 0 };
  if (!kmStore || !insightId || !Array.isArray(digestIds) || digestIds.length === 0) return out;
  const have = new Set(
    (await kmStore.findRelations({ from: insightId, type: 'synthesizedFrom' })).map((r) => r.to),
  );
  for (const digestId of new Set(digestIds)) {
    if (!digestId) continue;
    const digest = await kmStore.findByLegacyId({ system: 'A', id: digestId });
    if (!digest) { out.notInGraph++; continue; }
    if (have.has(digest.id)) { out.linked++; continue; }
    if (!opts.dryRun) {
      await kmStore.addRelation({
        from: insightId,
        to: digest.id,
        type: 'synthesizedFrom',
        metadata: {
          source: opts.source ?? 'observation-consolidator',
          confidence: 1.0,
          addedAt: new Date().toISOString(),
        },
      });
    }
    have.add(digest.id);
    out.added++;
  }
  return out;
}

/**
 * Backfill: link every insight in the store. Never stops on one insight's
 * failure; those are counted in `failed`.
 *
 * @returns {Promise<{insights: number, withDigests: number, added: number,
 *   linked: number, notInGraph: number, failed: number, dryRun: boolean}>}
 */
export async function linkAllInsightsToDigests(kmStore, opts = {}) {
  const dryRun = opts.dryRun === true;
  const total = { insights: 0, withDigests: 0, added: 0, linked: 0, notInGraph: 0, failed: 0, dryRun };
  for (const insight of await kmStore.findByOntologyClass('Insight')) {
    total.insights++;
    const ids = digestIdsOf(insight);
    if (ids.length === 0) continue;
    total.withDigests++;
    try {
      const r = await linkInsightToDigests(kmStore, insight.id, ids, { dryRun, source: 'kb-link-insight-digests' });
      total.added += r.added;
      total.linked += r.linked;
      total.notInGraph += r.notInGraph;
    } catch {
      total.failed++;
    }
  }
  return total;
}
