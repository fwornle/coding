// Remove a deleted entity's points from the Qdrant index.
//
// Points are made on write (the embedding listener) and by the backfill, but a
// delete never removed them: retrieval and the consolidator's similarity check
// kept matching knowledge the graph no longer held. A deleted duplicate insight
// stayed in `insights` and could steer the next facet/merge decision
// (2026-12-18). obs-api calls this on every km-core `entity:delete`; the
// backfill's tombstone pass catches deletes made while obs-api was not
// running or on another machine.

import { keyToUuid } from './access.mjs';

/** The per-class Qdrant collection of an entity (insights, digests, observations). */
const COLLECTION_OF = { Insight: 'insights', Digest: 'digests', Observation: 'observations' };

/**
 * Every point a deleted entity may own, as `[{ collection, ids }]`:
 *   - its class collection, keyed by the km-core id (backfill) and by its
 *     legacy id (the live listener indexes consolidator rows under that);
 *   - kg_entities, keyed by `keyToUuid(id)`.
 * Ids that do not exist are harmless to a Qdrant delete.
 *
 * @param {{ id: string, entity?: { entityType?: string, ontologyClass?: string, legacyId?: { id?: string } } }} event
 */
export function pointsOfDeletedEntity({ id, entity }) {
  if (!id) return [];
  const out = [{ collection: 'kg_entities', ids: [keyToUuid(String(id))] }];
  const cls = entity?.ontologyClass ?? entity?.entityType;
  const collection = COLLECTION_OF[cls];
  if (collection) {
    const ids = [String(id)];
    const legacy = entity?.legacyId?.id;
    if (legacy && String(legacy) !== String(id)) ids.push(String(legacy));
    out.push({ collection, ids });
  }
  return out;
}

/** Qdrant accepts only UUIDs and unsigned integers as point ids. */
const POINT_ID = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|\d+)$/i;

/**
 * Delete the points of a deleted entity. Never throws: a down index must not
 * fail the delete that triggered it. Returns the number of delete requests that
 * failed (0 = clean).
 *
 * @param {{ delete: (collection: string, req: { points: string[], wait: boolean }) => Promise<unknown> }} qdrant
 */
export async function removeDeletedEntityPoints(qdrant, event, { log = (m) => process.stderr.write(`${m}\n`) } = {}) {
  let failed = 0;
  for (const { collection, ids } of pointsOfDeletedEntity(event)) {
    const points = ids.filter((p) => POINT_ID.test(p));
    if (points.length === 0) continue;
    try {
      await qdrant.delete(collection, { points, wait: true });
    } catch (err) {
      // A collection that does not exist yet is not a failure worth a line.
      if (/not found|doesn't exist|404/i.test(String(err?.message ?? err))) continue;
      failed++;
      log(`[vector-cleanup] ${collection}: removing points of deleted ${event.id} failed: ${err?.message ?? err}`);
    }
  }
  return failed;
}
