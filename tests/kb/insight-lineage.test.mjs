// Insight → Digest lineage edges (lib/kb/insight-lineage.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { digestIdsOf, linkInsightToDigests, linkAllInsightsToDigests } from '../../lib/kb/insight-lineage.mjs';

/** In-memory stand-in for the four km-core store calls the module uses. */
function fakeStore({ insights = [], digests = {} } = {}) {
  const relations = [];
  return {
    relations,
    async findByOntologyClass(c) { return c === 'Insight' ? insights : []; },
    async findByLegacyId({ id }) { return digests[id] ? { id: digests[id] } : null; },
    async findRelations({ from, type }) { return relations.filter((r) => r.from === from && r.type === type); },
    async addRelation(r) { relations.push(r); },
  };
}

test('digestIdsOf reads an array or a JSON string, else nothing', () => {
  assert.deepEqual(digestIdsOf({ metadata: { digest_ids: ['a'] } }), ['a']);
  assert.deepEqual(digestIdsOf({ metadata: { digest_ids: '["a","b"]' } }), ['a', 'b']);
  assert.deepEqual(digestIdsOf({ metadata: { digest_ids: 'nope' } }), []);
  assert.deepEqual(digestIdsOf({}), []);
});

test('links each digest in the graph once; skips the rest; second run adds nothing', async () => {
  const store = fakeStore({ digests: { d1: 'km-d1', d2: 'km-d2' } });
  const first = await linkInsightToDigests(store, 'ins', ['d1', 'd2', 'd1', 'gone']);
  assert.deepEqual(first, { added: 2, linked: 0, notInGraph: 1 });
  assert.deepEqual(store.relations.map((r) => [r.from, r.to, r.type]), [
    ['ins', 'km-d1', 'synthesizedFrom'],
    ['ins', 'km-d2', 'synthesizedFrom'],
  ]);
  const again = await linkInsightToDigests(store, 'ins', ['d1', 'd2']);
  assert.deepEqual(again, { added: 0, linked: 2, notInGraph: 0 });
  assert.equal(store.relations.length, 2);
});

test('dry run counts but writes nothing', async () => {
  const store = fakeStore({ digests: { d1: 'km-d1' } });
  const r = await linkInsightToDigests(store, 'ins', ['d1'], { dryRun: true });
  assert.equal(r.added, 1);
  assert.equal(store.relations.length, 0);
});

test('backfill walks every insight and keeps going past a failing one', async () => {
  const store = fakeStore({
    insights: [
      { id: 'i1', metadata: { digest_ids: ['d1'] } },
      { id: 'i2', metadata: { digest_ids: [] } },
      { id: 'boom', metadata: { digest_ids: ['d1'] } },
      { id: 'i3', metadata: { digest_ids: '["d1","old"]' } },
    ],
    digests: { d1: 'km-d1' },
  });
  const findRelations = store.findRelations;
  store.findRelations = async (f) => {
    if (f.from === 'boom') throw new Error('store hiccup');
    return findRelations(f);
  };
  const r = await linkAllInsightsToDigests(store);
  assert.deepEqual(r, { insights: 4, withDigests: 3, added: 2, linked: 0, notInGraph: 1, failed: 1, dryRun: false });
  assert.deepEqual(store.relations.map((x) => x.from), ['i1', 'i3']);
  assert.equal(store.relations[0].metadata.source, 'kb-link-insight-digests');
});
