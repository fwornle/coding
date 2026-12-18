/**
 * An exact same-project topic match wins over a 'facet' embedding verdict.
 *
 * On 2026-12-17 the consolidator synthesized "Windows CI Test Cleanup (EBUSY on
 * Open SQLite Handles)" a second time, 27 minutes after the first. The
 * embedding search returned a weaker sibling as a 'facet' (the real twin was
 * not indexed yet — embeddings are published fire-and-forget), and because the
 * exact-topic check only ran when there was no embedding match at all, the
 * facet branch inserted a second insight under the identical name, with no
 * edges. `_resolveInsightMatch` now folds that entry into the twin.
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

const TOPIC = 'Windows CI Test Cleanup (EBUSY on Open SQLite Handles)';
const twin = { id: 'km-twin', metadata: { topic: TOPIC, project: 'glass' } };
const sibling = { id: 'km-sibling', metadata: { topic: 'Glass Routing Telemetry Tests', project: 'glass' } };
const otherProject = { id: 'km-other', metadata: { topic: TOPIC, project: 'coding' } };

function consolidatorOver(insights, byLegacy = {}) {
  const c = Object.create(ObservationConsolidator.prototype);
  c._toLegacyInsightRow = (e) => ({ id: e.id, topic: e.metadata.topic, project: e.metadata.project });
  const store = {
    findByLegacyId: async ({ id }) => byLegacy[id] ?? null,
    findByOntologyClass: async () => insights,
  };
  return { c, store };
}

test('a facet verdict yields to an exact same-project topic twin', async () => {
  const { c, store } = consolidatorOver([twin, sibling], { 'legacy-sibling': sibling });
  const entry = { topic: TOPIC, _similarMatch: { id: 'legacy-sibling', verdict: 'facet' } };
  const r = await c._resolveInsightMatch(entry, 'glass', store, [twin, sibling]);
  expect(r.verdict).toBe('merge');
  expect(r.existingEntity.id).toBe('km-twin');
});

test('the twin is found by a re-scan when the loaded set does not have it yet', async () => {
  const { c, store } = consolidatorOver([twin, sibling], { 'legacy-sibling': sibling });
  const entry = { topic: TOPIC, _similarMatch: { id: 'legacy-sibling', verdict: 'facet' } };
  const r = await c._resolveInsightMatch(entry, 'glass', store, [sibling]);
  expect(r.existingEntity.id).toBe('km-twin');
});

test('a facet without a same-topic twin stays a facet', async () => {
  const { c, store } = consolidatorOver([sibling], { 'legacy-sibling': sibling });
  const entry = { topic: TOPIC, _similarMatch: { id: 'legacy-sibling', verdict: 'facet' } };
  const r = await c._resolveInsightMatch(entry, 'glass', store, [sibling]);
  expect(r.verdict).toBe('facet');
  expect(r.existingEntity.id).toBe('km-sibling');
});

test('a same-topic insight in another project is not a twin', async () => {
  const { c, store } = consolidatorOver([otherProject]);
  const r = await c._resolveInsightMatch({ topic: TOPIC }, 'glass', store, [otherProject]);
  expect(r).toEqual({ existing: null, existingEntity: null, verdict: null });
});

test('an embedding merge is kept as it is', async () => {
  const { c, store } = consolidatorOver([twin, sibling], { 'legacy-sibling': sibling });
  const entry = { topic: TOPIC, _similarMatch: { id: 'legacy-sibling', verdict: 'merge' } };
  const r = await c._resolveInsightMatch(entry, 'glass', store, [twin, sibling]);
  expect(r.verdict).toBe('merge');
  expect(r.existingEntity.id).toBe('km-sibling');
});
