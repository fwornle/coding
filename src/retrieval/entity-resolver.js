/**
 * Map retrieval candidates back to their km-core entities (KM roadmap P5).
 *
 * Trust ranking and cited injection need the entity behind each candidate:
 *
 *   insights     the Qdrant point id is the entity id (current writers) or
 *                its legacy id `{ system: 'A', id }` (pre-km-core rows)
 *   kg_entities  the point id is md5(entity id) shaped as a UUID
 *                (km-core src/embedding/point-id.ts) — not reversible, so a
 *                map from point id to entity id is built over the store and
 *                rebuilt when the node count changes or after 5 minutes
 *
 * Digests and observations are not resolved: the tier gate drops them before
 * anything here runs.
 */

import crypto from 'node:crypto';

const INDEX_TTL_MS = 5 * 60_000;

/** km-core's kg_entities point id for an entity id. */
export function pointIdOf(key) {
  const h = crypto.createHash('md5').update(String(key)).digest('hex');
  return [h.slice(0, 8), h.slice(8, 12), `4${h.slice(13, 16)}`,
    ((parseInt(h[16], 16) & 0x3) | 0x8).toString(16) + h.slice(17, 20), h.slice(20, 32)].join('-');
}

export class EntityResolver {
  /** @param {() => object|null} storeGetter the live GraphKMStore, or null */
  constructor(storeGetter) {
    this.storeGetter = storeGetter;
    this.index = null; // { at, size, byPoint: Map<pointId, entityId> }
  }

  async _pointIndex(store) {
    if (typeof store.allEntities !== 'function') return null;
    const now = Date.now();
    if (this.index && now - this.index.at < INDEX_TTL_MS) return this.index.byPoint;
    const all = await store.allEntities({ includeSuperseded: true });
    if (this.index && this.index.size === all.length && now - this.index.at < 4 * INDEX_TTL_MS) {
      this.index.at = now;
      return this.index.byPoint;
    }
    const byPoint = new Map();
    for (const e of all) byPoint.set(pointIdOf(e.id), e.id);
    this.index = { at: now, size: all.length, byPoint };
    return byPoint;
  }

  /**
   * Resolve each candidate in place: `r._entity` = the km-core entity, or
   * unset when there is none. Returns whether a store was there to ask —
   * only then does "unresolved" mean "not in the KB". Fails open (no store,
   * lookup error → nothing set).
   */
  async resolve(results) {
    let store;
    try { store = this.storeGetter?.(); } catch { return false; }
    if (!store || !Array.isArray(results) || !results.length) return !!store;
    let byPoint = null;
    if (results.some((r) => r.tier === 'kg_entities')) {
      try { byPoint = await this._pointIndex(store); } catch { byPoint = null; }
    }
    await Promise.all(results.map(async (r) => {
      if (r._entity || r.id == null) return;
      try {
        if (r.tier === 'insights') {
          r._entity = (await store.getEntity(String(r.id)))
            ?? (typeof store.findByLegacyId === 'function' ? await store.findByLegacyId({ system: 'A', id: String(r.id) }) : null)
            ?? undefined;
        } else if (r.tier === 'kg_entities') {
          if (!byPoint) { r._lookupFailed = true; return; }
          const id = byPoint.get(String(r.id));
          if (id) r._entity = (await store.getEntity(id)) ?? undefined;
        }
      } catch { r._lookupFailed = true; /* an error is not evidence of absence */ }
    }));
    return true;
  }
}
