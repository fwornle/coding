/**
 * A held insight is still homed in its Project (one `about` edge,
 * lib/kb/graph-anchors.mjs).
 *
 * Until 2026-12-14 `_pushInsightToKG` returned as soon as the curation gate
 * held the insight, so the edge was never written. Accepting the insight later
 * put it in the graph with no Project above it (23 floating insights after one
 * bulk accept). The home edge is now written regardless: the gate (km-core >= 0.2.2)
 * folds a write naming a held entity into that entity's changeset, so it lands
 * on accept.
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

function consolidatorWith(writeResult) {
  const c = Object.create(ObservationConsolidator.prototype);
  const relations = [];
  c._kmStore = {
    findByOntologyClass: async (cls) => (cls === 'Project' ? [{ id: 'p-coding', name: 'Coding' }] : []),
    findRelations: async () => [],
    addRelation: async (rel) => { relations.push(rel); return 'r1'; },
  };
  c._classifyInsightByOntology = () => ({ entityClass: 'Insight', confidence: 1 });
  c._ensureProjectAnchor = async () => 'Coding';
  c._resolveInsightParent = async () => null;
  c._ensureObservationWriter = () => ({ writeInsight: async () => writeResult });
  return { c, relations };
}

test('a held insight is still homed in its Project', async () => {
  const { c, relations } = consolidatorWith({ mintedId: 'ins-1', held: true, changesetId: 'cs-1' });
  await c._pushInsightToKG({ topic: 'Weekly Snapshot Tags', summary: 's', project: 'coding' });
  expect(relations).toEqual([
    expect.objectContaining({ from: 'ins-1', to: 'p-coding', type: 'about' }),
  ]);
});

test('an applied insight is homed the same way', async () => {
  const { c, relations } = consolidatorWith({ mintedId: 'ins-2' });
  await c._pushInsightToKG({ topic: 'T', summary: 's', project: 'coding' });
  expect(relations.map((r) => [r.from, r.type])).toEqual([['ins-2', 'about']]);
});
