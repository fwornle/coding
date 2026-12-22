/**
 * isDigested — an observation counts as digested under either marker. The
 * consolidator stamps `digested_at`; the cold-store import carries the
 * archive's `digestedAt`. Reading only the first re-digested that history.
 */
describe('isDigested', () => {
  let isDigested;
  beforeAll(async () => {
    ({ isDigested } = await import('../../src/live-logging/ObservationConsolidator.js'));
  });

  test('the consolidator marker counts', () => {
    expect(isDigested({ digested_at: '2026-12-01T00:00:00.000Z' })).toBe(true);
  });
  test('the archive marker counts', () => {
    expect(isDigested({ digestedAt: '2026-06-05T07:42:23.564Z' })).toBe(true);
  });
  test('an explicit null or no marker is undigested', () => {
    expect(isDigested({ digestedAt: null })).toBe(false);
    expect(isDigested({})).toBe(false);
    expect(isDigested(undefined)).toBe(false);
  });
});

describe('isSynthesisCandidate', () => {
  let isSynthesisCandidate;
  const nowMs = Date.parse('2026-12-22T12:00:00Z');
  beforeAll(async () => {
    ({ isSynthesisCandidate } = await import('../../src/live-logging/ObservationConsolidator.js'));
  });

  test('a recent live digest is a candidate', () => {
    expect(isSynthesisCandidate({ metadata: { date: '2026-12-20' } }, { nowMs, maxAgeDays: 14 })).toBe(true);
  });
  test('an archived digest never is', () => {
    expect(isSynthesisCandidate({ metadata: { date: '2026-12-21', archivedAt: '2026-12-22T00:00:00Z' } }, { nowMs, maxAgeDays: 14 })).toBe(false);
  });
  test('history outside the window is not', () => {
    expect(isSynthesisCandidate({ metadata: { date: '2026-09-02' } }, { nowMs, maxAgeDays: 14 })).toBe(false);
  });
  test('a window of 0 admits all history', () => {
    expect(isSynthesisCandidate({ metadata: { date: '2026-02-01' } }, { nowMs, maxAgeDays: 0 })).toBe(true);
  });
});
