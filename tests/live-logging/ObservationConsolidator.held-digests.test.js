/**
 * Digests behind a held / rejected insight count as synthesized.
 *
 * A held insight (thin evidence, near-duplicate) is not in the graph, so the
 * "unsynthesized digests" scan, which reads only Insight entities, would
 * re-synthesize its digests on every run: an LLM call and another held
 * proposal each time. `_digestIdsProposedNotApplied` reads them from the gate.
 */
import { jest } from '@jest/globals';

jest.unstable_mockModule('../../src/live-logging/MentionsClassifier.js', () => ({
  loadMentionCandidates: async () => [],
  classifyMentions: async () => ({ ids: [], primaryId: null }),
}));

let ObservationConsolidator;
beforeAll(async () => {
  ({ ObservationConsolidator } = await import('../../src/live-logging/ObservationConsolidator.js'));
});

const put = (entityType, digest_ids) => ({ type: 'putEntity', entity: { name: 'x', entityType, metadata: { digest_ids } } });

test('digest ids of held, rejected and discarded consolidation insights', async () => {
  const c = Object.create(ObservationConsolidator.prototype);
  let asked;
  const gate = {
    list: async (filter) => {
      asked = filter;
      return [
        { status: 'held', ops: [put('Insight', ['d1', 'd2']), { type: 'addRelation', relation: {} }] },
        { status: 'rejected', ops: [put('Insight', ['d3'])] },
        { status: 'held', ops: [put('Digest', ['not-an-insight'])] },
      ];
    },
  };
  const ids = await c._digestIdsProposedNotApplied({ gate });
  expect([...ids].sort()).toEqual(['d1', 'd2', 'd3']);
  expect(asked).toEqual({ status: ['held', 'rejected', 'discarded'], source: 'consolidation' });
});

test('ungated store or a failing lookup: nothing (fail open)', async () => {
  const c = Object.create(ObservationConsolidator.prototype);
  expect((await c._digestIdsProposedNotApplied({ gate: null })).size).toBe(0);
  expect((await c._digestIdsProposedNotApplied({})).size).toBe(0);
  const failing = { gate: { list: async () => { throw new Error('records down'); } } };
  expect((await c._digestIdsProposedNotApplied(failing)).size).toBe(0);
});
