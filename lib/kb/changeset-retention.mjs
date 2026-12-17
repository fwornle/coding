// lib/kb/changeset-retention.mjs — how long finished changesets are kept.
//
// Every gated write leaves a changeset record carrying its ops and the undo
// before-image (~12 KB for a consolidation update). They are what revert works
// from, and nothing else needs them once a change has settled; kept forever they
// made every changeset list and summary parse the whole set (246 MB, ~1.5 s
// per call at 20k records).
//
// Pruned after KM_CHANGESET_RETENTION_DAYS (default 7): applied, discarded,
// failed and reverted changesets. Kept regardless:
//   - held and proposed: open work (km-core never compacts them);
//   - accepted and rejected: human review decisions — lib/kb/trust.mjs derives
//     trust from them, and they are few.
// A pruned changeset can no longer be reverted.
//
// Pruning rows does not shrink the Dolt database on disk: history still holds
// them. scripts/kb-squash-history.mjs gives that space back.

export const PRUNED_STATUSES = Object.freeze(['applied', 'discarded', 'failed', 'reverted']);
export const DEFAULT_RETENTION_DAYS = 7;

/**
 * Retention in days from the environment: a positive number, or null when
 * pruning is off (`0`, `off`, `false`). Anything unparsable falls back to the
 * default rather than switching pruning off by accident.
 */
export function changesetRetentionDays(env = process.env) {
  const raw = String(env.KM_CHANGESET_RETENTION_DAYS ?? '').trim().toLowerCase();
  if (raw === '') return DEFAULT_RETENTION_DAYS;
  if (raw === '0' || raw === 'off' || raw === 'false') return null;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_RETENTION_DAYS;
}

/**
 * Prune finished changesets older than `days` through the gate (which also
 * removes their journal files).
 *
 * @param {{ compact: Function }} gate a km-core CurationGate
 * @param {{ days: number, dryRun?: boolean }} opts
 * @returns {Promise<{ days: number, dryRun: boolean, statuses: string[], removed: number, ms: number }>}
 */
export async function pruneChangesets(gate, { days, dryRun = false } = {}) {
  if (!gate || typeof gate.compact !== 'function') throw new Error('pruneChangesets: no curation gate');
  if (!(Number(days) > 0)) throw new Error(`pruneChangesets: days must be > 0, got ${days}`);
  const t0 = Date.now();
  const removed = await gate.compact(Number(days), { statuses: [...PRUNED_STATUSES], dryRun });
  return { days: Number(days), dryRun, statuses: [...PRUNED_STATUSES], removed, ms: Date.now() - t0 };
}
