// lib/kb/curation.mjs — the coding KB's curation gate for obs-api and scripts.

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GraphKMStore } from '@fwornle/km-core';

// Never journal into the real data home.
process.env.KM_CHANGESET_JOURNAL_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-curation-journal-'));
import {
  loadCurationPolicy,
  createCurationGate,
  labelledStore,
  migrationStore,
  changesetsEnabled,
  evidenceCounter,
  similarityScorer,
} from '../../lib/kb/curation.mjs';

describe('lib/kb/curation', () => {
  let dir;
  let store;

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-curation-'));
    store = new GraphKMStore({ dbPath: path.join(dir, 'db'), exportDir: path.join(dir, 'ex'), debounceMs: 0 });
    await store.open();
  });

  afterEach(async () => {
    await store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('the shipped policy holds ontology changesets from any source, even a wave run (P6)', async () => {
    const { evaluatePolicy } = await import('@fwornle/km-core');
    const p = loadCurationPolicy();
    for (const source of ['wave-analysis', 'agent', 'consolidation', 'observation']) {
      const r = await evaluatePolicy(p, { source, kind: 'ontology', ops: [], ontologyOps: [] });
      assert.equal(r.action, 'hold', `${source} ontology → ${r.action} (${r.reason})`);
    }
  });

  test('the shipped policy loads', () => {
    const p = loadCurationPolicy();
    assert.equal(p.kb, 'coding');
    assert.equal(p.default, 'hold');
    assert.ok(p.rules.length > 5);
  });

  test('a script write becomes an applied migration changeset', async () => {
    const s = migrationStore(store, 'backfill-test');
    const id = await s.putEntity({ name: 'x', entityType: 'Insight' }, { skipOntologyCheck: true });
    assert.equal((await store.getEntity(id))?.name, 'x');
    const gate = createCurationGate(store);
    const [cs] = await gate.list();
    assert.equal(cs.source, 'migration');
    assert.equal(cs.status, 'applied');
    assert.equal(cs.provenance.provider, 'backfill-test');
    assert.match(cs.groupId, /^backfill-test-/);
    assert.equal(migrationStore(store, 'backfill-test'), s, 'cached per store');
  });

  test('KM_CHANGESETS=0 writes directly', async () => {
    assert.equal(changesetsEnabled({ KM_CHANGESETS: '0' }), false);
    const gate = createCurationGate(store);
    const s = labelledStore(store, gate, { source: 'agent' }, { env: { KM_CHANGESETS: '0' } });
    const id = await s.putEntity({ name: 'direct', entityType: 'Insight' }, { skipOntologyCheck: true });
    assert.ok(await store.getEntity(id), 'agent writes would be held; with the gate off they are not');
    assert.deepEqual(await gate.list(), []);
  });

  async function digestOn(date, legacy) {
    return store.putEntity({
      name: `digest ${date} ${legacy ?? ''}`,
      entityType: 'Digest',
      metadata: { date },
      ...(legacy ? { legacyId: { system: 'A', id: legacy } } : {}),
    }, { skipOntologyCheck: true });
  }

  test('evidenceCounter: distinct days among a new insight\'s digests; unknown when there are none', async () => {
    const d1 = await digestOn('2026-12-17', 'leg-a');
    const d2 = await digestOn('2026-12-17');
    const d3 = await digestOn('2026-12-18');
    const count = evidenceCounter(store);
    const put = (digest_ids, extra = {}) => ({ ops: [{ type: 'putEntity', entity: { name: 'i', entityType: 'Insight', metadata: { digest_ids }, ...extra } }] });
    assert.equal(await count(put(['leg-a', d2])), 1, 'two digests, one day (legacy id and km id both resolve)');
    assert.equal(await count(put([d1, d3])), 2);
    assert.ok(Number.isNaN(await count(put([]))), 'no digest ids');
    assert.ok(Number.isNaN(await count(put(['missing']))), 'none resolve');
    assert.ok(Number.isNaN(await count({ ops: [{ type: 'putEntity', entity: { name: 'd', entityType: 'Digest' } }] })), 'not an insight');
    const existing = await store.putEntity({ name: 'old', entityType: 'Insight' }, { skipOntologyCheck: true });
    assert.ok(Number.isNaN(await count(put([d1], { id: existing }))), 'an upsert of an existing insight is not new');
  });

  test('the shipped policy holds a new consolidation insight whose sources span one day', async () => {
    const day1a = await digestOn('2026-12-17');
    const day1b = await digestOn('2026-12-17');
    const day2 = await digestOn('2026-12-18');
    const gate = createCurationGate(store, { evidence: evidenceCounter(store) });
    const s = labelledStore(store, gate, { source: 'consolidation' });
    const thin = await s.putEntity({ name: 'one session', entityType: 'Insight', metadata: { digest_ids: [day1a, day1b] } }, { skipOntologyCheck: true });
    assert.equal(s.lastChangeset.status, 'held');
    assert.match(s.lastChangeset.decision.reason, /thin evidence/);
    assert.equal(await store.getEntity(thin), undefined);
    const backed = await s.putEntity({ name: 'two days', entityType: 'Insight', metadata: { digest_ids: [day1a, day2] } }, { skipOntologyCheck: true });
    assert.equal(s.lastChangeset.status, 'applied');
    assert.ok(await store.getEntity(backed));
    await s.mergeAttributes(backed, { description: 'refreshed from one more digest' });
    assert.equal(s.lastChangeset.status, 'applied', 'a merge into an existing insight is an update, never thin');
  });

  test('a broken policy leaves the gate off instead of holding everything', async () => {
    const bad = path.join(dir, 'policy.yaml');
    fs.writeFileSync(bad, 'kb: x\nrules:\n  - action: maybe\n');
    assert.equal(createCurationGate(store, { policyPath: bad, label: 'test' }), null);
  });

  test('a test double passes through untouched', () => {
    const fake = { addRelation: async () => {} };
    assert.equal(migrationStore(fake, 'x'), fake);
  });
});

describe('similarityScorer', () => {
  const cs = (ops) => ({ ops });
  const put = (name, description, id) => ({ type: 'putEntity', entity: { id, name, entityType: 'Insight', description } });

  test('best match over the new entities', async () => {
    const score = similarityScorer({
      embed: async (t) => t.length,
      search: async (v) => [{ id: 'a', score: v > 10 ? 0.95 : 0.4 }, { id: 'b', score: 0.2 }],
    });
    assert.deepEqual(await score(cs([put('short', '')])), { score: 0.4, match: 'a' });
    assert.deepEqual(await score(cs([put('short', ''), put('a much longer name', 'and text')])), { score: 0.95, match: 'a' });
  });

  test('NaN when there is nothing to compare or the lookup fails (the rule is skipped)', async () => {
    const failing = similarityScorer({ embed: async () => { throw new Error('index down'); }, search: async () => [] });
    assert.ok(Number.isNaN((await failing(cs([put('x', 'y')]))).score));
    const empty = similarityScorer({ embed: async () => 1, search: async () => [] });
    assert.deepEqual(Object.keys(await empty(cs([{ type: 'deleteEntity', id: 'z' }]))), ['score']);
    assert.ok(Number.isNaN((await empty(cs([{ type: 'deleteEntity', id: 'z' }]))).score));
  });

  test('a gate with the scorer holds a near-duplicate consolidation insight', async () => {
    const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-curation-sim-'));
    const s2 = new GraphKMStore({ dbPath: path.join(dir2, 'db'), exportDir: path.join(dir2, 'ex'), debounceMs: 0 });
    await s2.open();
    try {
      // The shipped policy no longer holds near-duplicates; a policy with the
      // rule still does, and records what the insight duplicates.
      const policyPath = path.join(dir2, 'policy.yaml');
      fs.writeFileSync(policyPath, [
        'kb: test',
        'default: apply',
        'rules:',
        '  - source: consolidation',
        '    kind: add',
        '    nearDuplicateAbove: 0.9',
        '    action: hold',
        '    reason: near-duplicate of an existing insight',
      ].join('\n'));
      const gate = createCurationGate(s2, { policyPath, similarity: similarityScorer({ embed: async () => 1, search: async () => [{ id: 'old', score: 0.93 }] }) });
      const w = labelledStore(s2, gate, { source: 'consolidation' });
      const id = await w.putEntity({ name: 'same insight again', entityType: 'Insight' }, { skipOntologyCheck: true });
      assert.equal(await s2.getEntity(id), undefined);
      assert.equal(w.lastChangeset.status, 'held');
      assert.equal(w.lastChangeset.decision.reason, 'near-duplicate of an existing insight');
      assert.equal(w.lastChangeset.decision.similarTo, 'old');
    } finally {
      await s2.close();
      fs.rmSync(dir2, { recursive: true, force: true });
    }
  });
});

describe('ObservationWriter.writeInsight behind the gate', () => {
  test('a held insight is held whole: no entity, no edges, reported as held', async () => {
    const { ObservationWriter } = await import('../../src/live-logging/ObservationWriter.js');
    const dir3 = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-curation-insight-'));
    const s3 = new GraphKMStore({ dbPath: path.join(dir3, 'db'), exportDir: path.join(dir3, 'ex'), debounceMs: 0 });
    await s3.open();
    try {
      const target = await s3.putEntity({ name: 'SomeComponent', entityType: 'Component' }, { skipOntologyCheck: true });
      const gate = createCurationGate(s3);
      // `agent` is always held by the shipped policy.
      const writer = new ObservationWriter({ kmStore: labelledStore(s3, gate, { source: 'agent' }) });
      const row = { id: 'held-1', topic: 'Held Topic', summary: 'held summary', created_at: '2026-12-12T00:00:00Z', metadata: { project: 'coding' } };
      const out = await writer.writeInsight(row, { mentionsTargetIds: [target] });
      assert.equal(out.held, true);
      assert.equal(await s3.getEntity(out.mintedId), undefined);
      assert.deepEqual(await s3.findRelations({ to: target }), []);
      const [cs] = await gate.list({ status: 'held' });
      assert.ok(cs.ops.some((o) => o.type === 'putEntity'));
      assert.ok(cs.ops.some((o) => o.type === 'addRelation' && o.relation.type === 'mentions'));

      await gate.accept(cs.id, 'test');
      assert.ok(await s3.getEntity(out.mintedId));
      assert.equal((await s3.findRelations({ from: out.mintedId, type: 'mentions' })).length, 1);
    } finally {
      await s3.close();
      fs.rmSync(dir3, { recursive: true, force: true });
    }
  });
});

describe('journal location', () => {
  test('tests journal into a temp dir; the default is next to the graph exports', async () => {
    const { changesetJournalDir } = await import('../../lib/kb/curation.mjs');
    assert.ok(changesetJournalDir().startsWith(os.tmpdir()) || changesetJournalDir().includes('kb-curation-journal-'));
    assert.match(changesetJournalDir({}), /kb[\/\\]knowledge-graph[\/\\]changesets$/);
  });
});
