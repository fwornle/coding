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
