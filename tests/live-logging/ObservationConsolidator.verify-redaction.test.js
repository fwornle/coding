/**
 * verifyInsight persists codeVerification.searchRoots WITHOUT the account name.
 *
 * The roots are absolute checkout paths (`/Users/<account>/Agentic/…`). Until
 * 2026-12-11 they were stored raw on every verified insight and from there
 * reached the committed kb export.
 */

let ObservationConsolidator;
beforeAll(async () => {
  ({ ObservationConsolidator } = await import('../../src/live-logging/ObservationConsolidator.js'));
});

test('persisted searchRoots carry no account name', async () => {
  const c = Object.create(ObservationConsolidator.prototype);
  const merges = [];
  c._kmStore = { mergeAttributes: async (id, attrs) => merges.push(attrs) };
  c._extractCodeClaims = () => [];
  c._verifyCodeClaims = () => [];
  const home = process.env.HOME;
  const roots = [`${home}/Agentic/coding`, '/Users/Q999999/Agentic/_work/x'];

  const res = await c.verifyInsight({ id: 'i1', summary: 's', _entity: { id: 'e1', metadata: {} } }, { roots });

  const stored = merges[0].metadata.codeVerification.searchRoots;
  const account = home.split('/').pop();
  expect(stored).toHaveLength(2);
  expect(JSON.stringify(stored)).not.toContain(account);
  expect(JSON.stringify(stored)).not.toContain('Q999999');
  expect(stored[1]).toBe('/Users/<USER_ID_REDACTED>/Agentic/_work/x');
  expect(res.searchRoots).toEqual(stored);
});
