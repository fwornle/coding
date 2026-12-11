/**
 * ObservationWriter — file lists are redacted on EVERY store path.
 *
 * Tool calls report absolute paths (`/Users/<account>/…`). writeObservation
 * redacts its whole metadata JSON, but the in-place updates copied the file
 * lists raw: until 2026-12-11 re-observed, promoted and artifact-patched rows
 * showed the account name in the dashboard's Artifacts column.
 */

let ObservationWriter;
beforeAll(async () => {
  ({ ObservationWriter } = await import('../../src/live-logging/ObservationWriter.js'));
});

const ACCOUNT = 'Q999999';
const ABS = `/Users/${ACCOUNT}/Agentic/_work/wt/x/scripts/a.mjs`;
const ABS_READ = `/Users/${ACCOUNT}/Agentic/coding/src/b.js`;

function writerWith(store, { summary = 'Intent: x\nArtifacts: none\nResult: y', redactor = 'fake' } = {}) {
  const w = Object.create(ObservationWriter.prototype);
  w._kmStore = store;
  w._ensureKmStore = async () => store;
  w.summarize = async () => ({ summary, llm: null });
  w._redactor = redactor === 'fake'
    ? { redact: (t) => t.replaceAll(ACCOUNT, '<USER_ID_REDACTED>') }
    : redactor;
  return w;
}

const leaks = (v) => JSON.stringify(v).includes(ACCOUNT);

test('reobserveInPlace stores redacted modifiedFiles and readFiles', async () => {
  const puts = [];
  const w = writerWith({ putEntity: async (e) => puts.push(e) });
  const res = await w.reobserveInPlace(
    { id: 'o1', metadata: {} },
    [{ role: 'user', content: 'do it' }, { role: 'assistant', content: 'done' }],
    { modifiedFiles: [ABS], readFiles: [ABS_READ] },
  );
  expect(res.updated).toBe(true);
  expect(puts[0].metadata.modifiedFiles).toEqual(['/Users/<USER_ID_REDACTED>/Agentic/_work/wt/x/scripts/a.mjs']);
  expect(leaks(puts[0])).toBe(false);
});

test('_promoteProgressSnapshot stores redacted file lists', async () => {
  const puts = [];
  const store = {
    findByLegacyId: async () => ({ id: 'o2', metadata: { kind: 'progress' } }),
    putEntity: async (e) => puts.push(e),
  };
  const w = writerWith(store);
  expect(await w._promoteProgressSnapshot({ id: 'o2' }, `Intent: x\nArtifacts: edited ${ABS}`, { modifiedFiles: [ABS], readFiles: [ABS_READ] })).toBe(true);
  expect(leaks(puts[0])).toBe(false);
});

test('_maybePatchArtifacts stores redacted file lists', async () => {
  const puts = [];
  const store = {
    findByLegacyId: async () => ({ id: 'o3', description: 'Artifacts: none', metadata: { summary: 'Artifacts: none' } }),
    putEntity: async (e) => puts.push(e),
  };
  const w = writerWith(store);
  expect(await w._maybePatchArtifacts({ id: 'o3', summary: 'Intent: x\nArtifacts: none' }, { modifiedFiles: [ABS], readFiles: [ABS_READ] })).toBe(true);
  expect(puts[0].metadata.modifiedFiles).toHaveLength(1);
  expect(leaks(puts[0])).toBe(false);
});

test('redactFiles fails closed without a redactor', () => {
  const w = writerWith({}, { redactor: null });
  expect(() => w.redactFiles([ABS])).toThrow(/refusing to store unredacted/);
  expect(w.redactFiles(undefined)).toBeUndefined();
});
