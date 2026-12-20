/**
 * The import plan of scripts/migrate-cold-store-to-dolt.mjs (pure part):
 * which archive rows go into the store, under which ids, with which edges,
 * and which stay out.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseEntityId, relationKey } from '@fwornle/km-core';

import {
  deterministicV7,
  emptyIdHistory,
  foldGraphIds,
  planImport,
  refsOf,
} from '../../scripts/migrate-cold-store-to-dolt.mjs';

const NOW = '2026-12-20T12:00:00.000Z';
const DAY = 86_400_000;
const plus = (s, days) => new Date(Date.parse(s) + days * DAY).toISOString();

const G1 = '01990000-0000-7000-8000-000000000001'; // a km-core-era observation (graph id)
const G2 = '01990000-0000-7000-8000-000000000002';
const ANCHOR = '01990000-0000-7000-8000-0000000000aa';
const LIVE_INSIGHT = '01990000-0000-7000-8000-0000000000bb';

function cold({ observations = [], digests = [], insights = [] } = {}) {
  const m = (rows) => new Map(rows.map((r) => [r.id, r]));
  return { observations: m(observations), digests: m(digests), insights: m(insights), files: [] };
}
function live(over = {}) {
  return { entities: [], tombstones: new Map(), relations: new Set(), anchorId: ANCHOR, ...over };
}
const run = (c, l = live(), h = emptyIdHistory(), includeInsights = new Set()) =>
  planImport({ cold: c, live: l, history: h, includeInsights, now: NOW, runId: 'r' });
const nodeOf = (plan, id) => plan.nodes.find((n) => n.key === id);

test('deterministicV7 is a valid, time-ordered UUIDv7 and stable for a seed', () => {
  const a = deterministicV7('2026-03-01T10:00:00.000Z', 'legacy-a');
  assert.equal(parseEntityId(a), a);
  assert.equal(deterministicV7('2026-03-01T10:00:00.000Z', 'legacy-a'), a);
  assert.notEqual(deterministicV7('2026-03-01T10:00:00.000Z', 'legacy-b'), a);
  assert.ok(deterministicV7('2026-03-01T10:00:00.000Z', 'z') < deterministicV7('2026-03-02T10:00:00.000Z', 'a'));
});

test('a pruned observation is imported; updatedAt = now so it outlives its tombstone', () => {
  const createdAt = '2026-11-01T10:00:00.000Z';
  const plan = run(
    cold({ observations: [{ id: G1, summary: 'Intent: x', agent: 'claude', project: 'coding', quality: 'normal', createdAt }] }),
    live({ tombstones: new Map([[G1, plus(createdAt, 7.05)]]) }),
  );
  const n = nodeOf(plan, G1);
  assert.ok(n, 'imported');
  assert.equal(n.attributes.createdAt, createdAt);
  assert.equal(n.attributes.updatedAt, NOW);
  assert.ok(Date.parse(NOW) > Date.parse(plus(createdAt, 7.05)), 'newer than the tombstone');
  assert.equal(n.attributes.metadata.importedFrom, 'observation-export');
  assert.ok(plan.edges.some((e) => e.key === relationKey(G1, 'capturedBy', ANCHOR)));
});

test('an observation deleted early (a purge, a repair) stays out', () => {
  const createdAt = '2026-11-11T10:00:00.000Z';
  const plan = run(
    cold({ observations: [{ id: G1, summary: 'Intent: x', createdAt }] }),
    live({ tombstones: new Map([[G1, plus(createdAt, 1)]]) }),
  );
  assert.equal(plan.nodes.length, 0);
  assert.equal(plan.report.observations.deliberatelyDeleted.length, 1);
});

test('rows the store already has are left alone (by graph id or legacy id)', () => {
  const plan = run(
    cold({ observations: [
      { id: G1, summary: 'a', createdAt: '2026-12-19T00:00:00.000Z' },
      { id: 'legacy-v4', summary: 'b', createdAt: '2026-03-01T00:00:00.000Z' },
    ] }),
    live({ entities: [
      { id: G1, legacy: null, cls: 'Observation' },
      { id: G2, legacy: 'legacy-v4', cls: 'Observation' },
    ] }),
  );
  assert.equal(plan.nodes.length, 0);
  assert.equal(plan.report.observations.present, 2);
});

test('the v4 SQLite-era copy of an observation the km-core era re-keyed is a duplicate', () => {
  const h = emptyIdHistory();
  foldGraphIds(h, { nodes: [{ key: G1, attributes: { entityType: 'Observation', legacyId: { system: 'A', id: 'legacy-v4' } } }] });
  const createdAt = '2026-05-01T00:00:00.000Z';
  const plan = run(cold({ observations: [
    { id: 'legacy-v4', summary: 'same turn', createdAt },
    { id: G1, summary: 'same turn', createdAt },
  ] }), live(), h);
  assert.deepEqual(plan.nodes.map((n) => n.key), [G1]);
  assert.equal(plan.report.observations.duplicates, 1);
  // and the kept row got its legacy id back from the history
  assert.deepEqual(nodeOf(plan, G1).attributes.legacyId, { system: 'A', id: 'legacy-v4' });
});

test('digests: refs (legacy observation ids, nested copy preferred) become derivedFrom edges', () => {
  const h = emptyIdHistory();
  foldGraphIds(h, { nodes: [{ key: G1, attributes: { ontologyClass: 'Observation', legacyId: { id: 'obs-legacy-1' } } }] });
  const digest = {
    id: 'digest-legacy-1', date: '2026-10-02', theme: 't', summary: 's', project: 'coding',
    createdAt: '2026-10-02T23:00:00.000Z',
    observationIds: [], // stripped by the old exporter
    metadata: { observation_ids: ['obs-legacy-1', 'never-exported'] },
  };
  assert.deepEqual(refsOf(digest), ['obs-legacy-1', 'never-exported']);
  const plan = run(cold({
    observations: [{ id: G1, summary: 'o', createdAt: '2026-10-02T10:00:00.000Z' }],
    digests: [digest],
  }), live(), h);
  const d = plan.nodes.find((n) => n.attributes.entityType === 'Digest');
  assert.equal(parseEntityId(d.key), d.key);
  assert.deepEqual(d.attributes.legacyId, { system: 'A', id: 'digest-legacy-1' });
  assert.ok(plan.edges.some((e) => e.key === relationKey(d.key, 'derivedFrom', G1)));
  assert.equal(plan.report.digests.refsUnresolved, 1);
});

test('a digest reuses the graph id it had, so its old tombstone and edges line up', () => {
  const h = emptyIdHistory();
  foldGraphIds(h, { nodes: [{ key: G2, attributes: { ontologyClass: 'Digest', legacyId: { id: 'dl' }, metadata: { observation_ids: ['x'] } } }] });
  const plan = run(cold({ digests: [{ id: 'dl', date: '2026-10-01', theme: 't', createdAt: '2026-10-01T23:00:00.000Z', observationIds: [] }] }), live(), h);
  assert.equal(plan.nodes[0].key, G2);
  assert.deepEqual(plan.nodes[0].attributes.metadata.observation_ids, ['x'], 'refs recovered from history');
  assert.equal(plan.report.digests.refsRecovered, 1);
});

test('insights are not imported unless listed; the store\'s insights get their lineage edges back', () => {
  const digest = { id: 'dl', date: '2026-10-01', theme: 't', createdAt: '2026-10-01T23:00:00.000Z', observationIds: [] };
  const archiveInsight = { id: G2, topic: 'deleted one', digestIds: ['dl'], project: 'coding' };
  const l = live({ entities: [{ id: LIVE_INSIGHT, legacy: null, cls: 'Insight', digestIds: ['dl', 'gone'] }] });

  const plan = run(cold({ digests: [digest], insights: [archiveInsight] }), l);
  assert.equal(plan.report.insights.imported, 0);
  assert.equal(plan.report.insights.notImported[0].id, G2);
  const d = plan.nodes.find((n) => n.attributes.entityType === 'Digest');
  assert.ok(plan.edges.some((e) => e.key === relationKey(LIVE_INSIGHT, 'synthesizedFrom', d.key)));
  assert.deepEqual(plan.report.insightDigestRefsUnresolved, [{ insight: LIVE_INSIGHT, digest: 'gone' }]);

  const chosen = run(cold({ digests: [digest], insights: [archiveInsight] }), l, emptyIdHistory(), new Set([G2]));
  assert.equal(chosen.report.insights.imported, 1);
  assert.ok(nodeOf(chosen, G2));
});

test('an edge the store already has is not planned again', () => {
  const plan = run(
    cold({ observations: [{ id: G1, summary: 'x', createdAt: '2026-11-01T10:00:00.000Z' }] }),
    live({ relations: new Set([relationKey(G1, 'capturedBy', ANCHOR)]) }),
  );
  assert.equal(plan.edges.length, 0);
  assert.equal(plan.nodes.length, 1);
});

test('re-running finds nothing new: a theme twin of a digest the store has is a duplicate', () => {
  const a = { id: 'dl-a', date: '2026-10-01', theme: 't', project: 'coding', createdAt: '2026-10-01T22:00:00.000Z', observationIds: [] };
  const b = { ...a, id: 'dl-b', createdAt: '2026-10-01T23:00:00.000Z' };
  const first = run(cold({ digests: [a, b] }));
  assert.equal(first.report.digests.imported, 1);
  const imported = first.nodes[0];
  const second = run(cold({ digests: [a, b] }), live({ entities: [{ id: imported.key, legacy: imported.attributes.legacyId.id, cls: 'Digest' }] }));
  assert.equal(second.report.digests.imported, 0);
  assert.equal(second.nodes.length, 0);
});
