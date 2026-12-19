/**
 * Tell a real sleep apart from a stalled event loop.
 *
 * The coordinator used to call any tick gap over 3x TICK_MS a "wake from
 * sleep" and force an immediate network re-probe. On 2026-12-19, with the
 * battery nearly empty, it logged a "wake" every minute (gaps 17–106s) while
 * pmset recorded no sleep at all: the host was throttled, the coordinator's own
 * event loop was starving, and every forced probe piled more work onto it
 * (pollNetworkStatus timed out after 15s, over and over).
 *
 * The two cases differ in one clock. process.hrtime is mach absolute time on
 * macOS and CLOCK_MONOTONIC on Linux: neither counts while the machine sleeps.
 * The wall clock does. So
 *   - sleep: the wall clock jumps, the monotonic clock barely moves
 *   - stall: both jump by the same amount — the process was awake, just not run
 *
 * Pure; the caller supplies both gaps.
 */

/** Wall time unaccounted for by the monotonic clock before it counts as sleep. */
export const SLEEP_MIN_UNACCOUNTED_MS = 5_000;

/**
 * @param {object} p
 * @param {number} p.wallGapMs  Date.now() delta since the previous tick
 * @param {number} p.monoGapMs  process.hrtime delta since the previous tick, in ms
 * @param {number} p.tickMs     the scheduled tick interval
 * @returns {{ kind: 'normal'|'sleep'|'stall', sleptMs: number }}
 *   sleep — the host slept for about sleptMs; re-probe the network now
 *   stall — the host was awake but this process did not run (CPU starvation,
 *           low-power throttling); forcing more work now only makes it worse
 */
export function classifyTickGap({ wallGapMs, monoGapMs, tickMs }) {
  const sleptMs = Math.max(0, wallGapMs - monoGapMs);
  if (sleptMs >= SLEEP_MIN_UNACCOUNTED_MS) return { kind: 'sleep', sleptMs };
  if (wallGapMs > tickMs * 3) return { kind: 'stall', sleptMs };
  return { kind: 'normal', sleptMs };
}
