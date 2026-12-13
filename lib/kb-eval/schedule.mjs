/**
 * When the KB evaluation gate runs (KM roadmap P4), as pure functions over
 * the changeset list, so `kb-eval.mjs auto` stays a thin loop.
 *
 * Units the gate judges as a whole — and reverts as a whole on HOLD:
 *   - one run: changesets of a grouped source, applied, sharing a groupId —
 *     coding: wave-analysis (wave-analysis-<jobId>); OKB: rca
 *     (rca-<run>-<jobId>, one RCA import), judged since P6 (km-core 0.2 undo)
 *   - one bulk accept of more than `minBatch` changesets (review.batch,
 *     stamped by POST /changesets/accept-bulk)
 * A unit is judged once it has been quiet for `quietMs` (a run still writing
 * would be judged half-done). Units older than `state.since` — the moment the
 * gate was first switched on — are history and are never judged.
 * Plus a weekly run of both sets, which only records.
 */

export const DEFAULTS = { quietMs: 15 * 60_000, minBatch: 50, weeklyMs: 7 * 24 * 3600_000 };

const when = (cs) => cs.appliedAt ?? cs.review?.at ?? cs.createdAt ?? '';

/**
 * @param {object[]} changesets  applied + accepted changesets
 * @param {{since?: string, gated?: Record<string, object>}} state
 * @returns {Array<{key: string, kind: 'group'|'batch', id: string, size: number, last: string}>} oldest first
 */
export function pendingUnits(changesets, state = {}, { now = Date.now(), quietMs = DEFAULTS.quietMs, minBatch = DEFAULTS.minBatch, groupSources = ['wave-analysis'], keyPrefix = '' } = {}) {
  const units = new Map();
  const add = (kind, id, cs) => {
    const key = `${keyPrefix}${kind}:${id}`;
    const u = units.get(key) ?? { key, kind, id, size: 0, last: '' };
    u.size++;
    if (when(cs) > u.last) u.last = when(cs);
    units.set(key, u);
  };
  for (const cs of changesets) {
    if (groupSources.includes(cs.source) && cs.groupId && (cs.status === 'applied' || cs.status === 'accepted')) add('group', cs.groupId, cs);
    if (cs.status === 'accepted' && cs.review?.batch) add('batch', cs.review.batch, cs);
  }
  const since = state.since ?? '';
  const gated = state.gated ?? {};
  return [...units.values()]
    .filter((u) => (u.kind === 'group' || u.size > minBatch)
      && u.last > since
      && !gated[u.key]
      && now - Date.parse(u.last) >= quietMs)
    .sort((a, b) => a.last.localeCompare(b.last));
}

export const weeklyDue = (state = {}, { now = Date.now(), weeklyMs = DEFAULTS.weeklyMs } = {}) =>
  !state.weeklyAt || now - Date.parse(state.weeklyAt) >= weeklyMs;
