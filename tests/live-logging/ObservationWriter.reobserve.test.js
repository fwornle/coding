/**
 * ObservationWriter.reobserveInPlace — repair a row written from a fragment.
 *
 * Until 2026-12-11 a long turn was observed after its first tool calls (and a
 * turn with a skill or image was cut in two). scripts/reobserve-misobserved-turns.mjs
 * re-summarises such a row from the whole turn. It must update the SAME entity:
 * digests cite observations by id, so a delete-and-recreate would orphan them.
 */

let ObservationWriter;
beforeAll(async () => {
  ({ ObservationWriter } = await import('../../src/live-logging/ObservationWriter.js'));
});

function writerWith(store, summary) {
  const w = Object.create(ObservationWriter.prototype);
  w._ensureKmStore = async () => store;
  w.summarize = async () => ({ summary, llm: { model: 'm', provider: 'p', tokens: { total: 1 }, latencyMs: 1 } });
  w._redact = (t) => t;
  w._redactJson = (v) => v;
  return w;
}

const entity = () => ({
  id: 'obs-1',
  description: 'Intent: implement it\nApproach: ran grep\nArtifacts: none\nResult: unknown',
  metadata: {
    createdAt: '2026-12-11T15:48:15.617Z', turnKey: 't1', digested_at: '2026-12-11T16:00:00Z',
    toolCallCount: 1, quality: 'low', summary: 'Intent: implement it\nArtifacts: none', agent: 'claude',
  },
});

test('updates the same entity: id, createdAt and digest mark stay; summary, files, count, quality change', async () => {
  const puts = [];
  const store = { putEntity: async (e) => { puts.push(e); return e.id; } };
  const summary = 'Intent: Implement the three installer improvements\nApproach: new libraries, tests, clean-room runs\nArtifacts: edited install.sh, edited scripts/lib/install-state.sh\nResult: committed on a branch';
  const w = writerWith(store, summary);
  const res = await w.reobserveInPlace(entity(), [
    { id: 't1-user', role: 'user', content: 'yes, implement all three on a branch', createdAt: '2026-12-11T15:48:15.617Z' },
    { id: 't1-assistant', role: 'assistant', content: '[Tool calls]\nWrite: install.sh', createdAt: '2026-12-11T15:48:15.617Z' },
  ], { toolCallCount: 90, modifiedFiles: ['install.sh', 'scripts/lib/install-state.sh'], turnKey: 't1' });

  expect(res.updated).toBe(true);
  expect(puts).toHaveLength(1);
  const e = puts[0];
  expect(e.id).toBe('obs-1');
  expect(e.metadata.createdAt).toBe('2026-12-11T15:48:15.617Z');
  expect(e.metadata.digested_at).toBe('2026-12-11T16:00:00Z');
  expect(e.description).toBe(summary);
  expect(e.metadata.summary).toBe(summary);
  expect(e.metadata.toolCallCount).toBe(90);
  expect(e.metadata.modifiedFiles).toEqual(['install.sh', 'scripts/lib/install-state.sh']);
  expect(e.metadata.quality).not.toBe('low');
  expect(e.metadata.reobservedAt).toEqual(expect.any(String));
});

test('no usable summary: nothing is written', async () => {
  const puts = [];
  const w = writerWith({ putEntity: async (e) => puts.push(e) }, null);
  const res = await w.reobserveInPlace(entity(), [{ role: 'user', content: 'x' }, { role: 'assistant', content: 'y' }], {});
  expect(res.updated).toBe(false);
  expect(puts).toHaveLength(0);
});
