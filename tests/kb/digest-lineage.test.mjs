// Digest → Observation lineage backfill (lib/kb/digest-lineage.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { linkAllDigestsToObservations, planDigestLinks, prepareDigest, prepareObservation } from '../../lib/kb/digest-lineage.mjs';

const obs = (id, at, text, project = 'coding') => ({ id, createdAt: at, description: text, metadata: { project } });
const dig = (id, at, theme, n, project = 'coding') => ({
  id, createdAt: at, description: theme, metadata: { project, theme, date: at.slice(0, 10), observation_ids: Array(n).fill('gone') },
});

function fakeStore(entities, relations = []) {
  return {
    relations,
    async findByOntologyClass(c) { return entities.filter((e) => e.cls === c); },
    async findRelations({ type }) { return relations.filter((r) => r.type === type); },
    async addRelation(r) { relations.push(r); },
  };
}

const O = [
  obs('o1', '2026-07-01T09:00:00Z', 'fix sqlite corruption in observations db'),
  obs('o2', '2026-07-01T09:10:00Z', 'rebuild timeline cards renderer'),
  obs('o3', '2026-07-01T09:20:00Z', 'sqlite wal checkpoint corruption repaired'),
  obs('o4', '2026-07-01T12:00:00Z', 'sqlite corruption later than the digest'),
  obs('o5', '2026-07-01T09:30:00Z', 'sqlite corruption', 'other-project'),
];

test('matches by text, same project and day, never after the digest, at most `cited` sources', () => {
  const { plan } = planDigestLinks(
    [prepareDigest(dig('d', '2026-07-01T10:00:00Z', 'SQLite corruption in observations db', 2))],
    O.map(prepareObservation), new Map(),
  );
  assert.deepEqual(plan.get('d').map((g) => g.id).sort(), ['o1', 'o3']);
});

test('an observation goes to one digest only; already-claimed ones are skipped', () => {
  const { plan } = planDigestLinks(
    [prepareDigest(dig('d1', '2026-07-01T10:00:00Z', 'sqlite corruption', 5)), prepareDigest(dig('d2', '2026-07-01T10:00:00Z', 'sqlite corruption', 5))],
    O.map(prepareObservation), new Map([['dk', new Set(['o3'])]]),
  );
  const all = [...plan.values()].flat().map((g) => g.id);
  assert.equal(new Set(all).size, all.length);
  assert.ok(!all.includes('o3'));
});

test('dry run writes nothing; apply writes inferred edges; digests with edges are left alone', async () => {
  const ents = [...O.map((o) => ({ ...o, cls: 'Observation' })), { ...dig('d', '2026-07-01T10:00:00Z', 'sqlite corruption observations', 2), cls: 'Digest' },
    { ...dig('dk', '2026-07-01T10:00:00Z', 'timeline cards renderer', 1), cls: 'Digest' }];
  const store = fakeStore(ents, [{ from: 'dk', to: 'o2', type: 'derived_from' }]);
  const dry = await linkAllDigestsToObservations(store);
  assert.equal(dry.dryRun, true);
  assert.equal(store.relations.length, 1);
  assert.equal(dry.validation.precision, 1);
  const done = await linkAllDigestsToObservations(store, { dryRun: false });
  assert.equal(done.added, 2);
  assert.ok(store.relations.slice(1).every((r) => r.from === 'd' && r.metadata.inferred === true));
  const again = await linkAllDigestsToObservations(store, { dryRun: false });
  assert.equal(again.added, 0);
});
