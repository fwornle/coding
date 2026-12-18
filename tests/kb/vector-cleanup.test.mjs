// lib/kb/vector-cleanup.mjs — a deleted entity's Qdrant points go with it.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pointsOfDeletedEntity, removeDeletedEntityPoints } from '../../lib/kb/vector-cleanup.mjs';
import { keyToUuid } from '../../lib/kb/access.mjs';

const ID = '01a2843d-a1cc-7e3a-84d8-af4e8953c640';
const LEGACY = 'f99161d9-3d10-4231-8c1f-3fa974e24fc8';

test('an insight: its class collection by km id and legacy id, plus kg_entities', () => {
  assert.deepEqual(pointsOfDeletedEntity({ id: ID, entity: { entityType: 'Insight', legacyId: { system: 'A', id: LEGACY } } }), [
    { collection: 'kg_entities', ids: [keyToUuid(ID)] },
    { collection: 'insights', ids: [ID, LEGACY] },
  ]);
});

test('digests and observations map to their collections; other classes only to kg_entities', () => {
  assert.equal(pointsOfDeletedEntity({ id: ID, entity: { ontologyClass: 'Digest' } })[1].collection, 'digests');
  assert.equal(pointsOfDeletedEntity({ id: ID, entity: { entityType: 'Observation' } })[1].collection, 'observations');
  assert.deepEqual(pointsOfDeletedEntity({ id: ID, entity: { entityType: 'Component' } }), [{ collection: 'kg_entities', ids: [keyToUuid(ID)] }]);
  assert.deepEqual(pointsOfDeletedEntity({ id: ID }), [{ collection: 'kg_entities', ids: [keyToUuid(ID)] }], 'an event without the entity still cleans kg_entities');
});

test('deletes each collection\'s points; skips ids Qdrant would reject', async () => {
  const calls = [];
  const qdrant = { delete: async (collection, req) => { calls.push([collection, req]); } };
  const failed = await removeDeletedEntityPoints(qdrant, { id: ID, entity: { entityType: 'Insight', legacyId: { id: 'Topic Name Not A Uuid' } } });
  assert.equal(failed, 0);
  assert.deepEqual(calls, [
    ['kg_entities', { points: [keyToUuid(ID)], wait: true }],
    ['insights', { points: [ID], wait: true }],
  ]);
});

test('a down index never throws; a missing collection is not a failure', async () => {
  const logs = [];
  const down = { delete: async () => { throw new Error('connect ECONNREFUSED'); } };
  assert.equal(await removeDeletedEntityPoints(down, { id: ID, entity: { entityType: 'Insight' } }, { log: (m) => logs.push(m) }), 2);
  assert.match(logs[0], /kg_entities: removing points of deleted/);
  const missing = { delete: async () => { throw new Error("Collection `insights` doesn't exist!"); } };
  assert.equal(await removeDeletedEntityPoints(missing, { id: ID, entity: { entityType: 'Insight' } }, { log: () => {} }), 0);
});
