/**
 * /history/* (lib/kb/history-routes.mjs + GraphKMStore.commitLog/commitDetail):
 * the contract the timeline app codes against — the success envelope, the
 * limit bounds, the 503/501/400/404 failure shapes — plus a real dolt
 * sql-server (never a mock) proving the dolt_log / dolt_diff_entities /
 * DOLT_DIFF SQL actually runs.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';

import { registerHistoryRoutes } from '../../lib/kb/history-routes.mjs';
import { DoltPersistence, dropDoltDatabase } from '@fwornle/km-core';
import { ensureDoltForTests, testDatabaseName } from '../helpers/dolt-test-server.mjs';

// ── Route contract (fake store — the timeline codes against these shapes) ──

function appWith(store) {
  const app = express();
  registerHistoryRoutes(app, { getStore: () => store });
  return app;
}

async function listen(app) {
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const port = server.address().port;
  const get = async (p) => {
    const body = await new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port, path: p }, (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(data) }));
      }).on('error', reject);
    });
    return body;
  };
  return { port, server, get };
}

function fakeStore(entries) {
  const store = {
    versioned: true,
    lastArgs: null,
    commitLog: async (from, to, limit, includeEmpty, offset) => {
      store.lastArgs = { from, to, limit, includeEmpty, offset };
      return entries;
    },
    commitDetail: async (hash) => (hash === 'a'.repeat(32) ? { commit: hash, entities: [] } : null),
    knowledgeTimeline: async (opts) => {
      store.lastTimeline = opts;
      return { items: [{ id: 'o1', kind: 'Observation' }], totals: { Observation: 1, Digest: 0, Insight: 0 } };
    },
    knowledgeTimelineDetail: async (id) => (id === KNOWN_ID ? { id, kind: 'Digest', sources: [], usedBy: [] } : null),
  };
  return store;
}

const KNOWN_ID = '01a28cf4-282e-74b7-a63a-293d12c98f84';

test('GET /history/knowledge passes from/to/kinds/limit and returns totals', async () => {
  const store = fakeStore([]);
  const { server, get } = await listen(appWith(store));
  try {
    const r = await get('/history/knowledge?from=2026-01-01&to=2026-02-01&kinds=Digest,Bogus,Observation&limit=5');
    assert.equal(r.status, 200);
    assert.equal(r.body.success, true);
    assert.equal(r.body.data.length, 1);
    assert.deepEqual(r.body.meta.totals, { Observation: 1, Digest: 0, Insight: 0 });
    assert.deepEqual(store.lastTimeline, { from: '2026-01-01', to: '2026-02-01', kinds: ['Digest', 'Observation'], limit: 5 }, 'unknown kinds are dropped');
    await get('/history/knowledge');
    assert.deepEqual(store.lastTimeline, { from: undefined, to: undefined, kinds: undefined, limit: undefined }, 'default: everything');
  } finally {
    server.close();
  }
});

test('GET /history/entity/:id returns the entity, 400 on a bad id, 404 when unknown', async () => {
  const { server, get } = await listen(appWith(fakeStore([])));
  try {
    const ok = await get(`/history/entity/${KNOWN_ID}`);
    assert.equal(ok.status, 200);
    assert.equal(ok.body.data.id, KNOWN_ID);
    assert.equal((await get('/history/entity/not-an-id')).status, 400);
    assert.equal((await get('/history/entity/01a28cf4-282e-74b7-a63a-000000000000')).status, 404);
  } finally {
    server.close();
  }
});

test('GET /history/events returns the success envelope and clamps the limit', async () => {
  const entries = [
    { commit: 'a'.repeat(32), committer: 'observation', email: '', date: '2026-12-19T07:00:00.000Z', message: 'add: observation', entitiesAdded: 2, entitiesModified: 1, entitiesRemoved: 0 },
    { commit: 'b'.repeat(32), committer: 'km-core', email: '', date: '2026-12-19T06:00:00.000Z', message: 'km-core: 1 write(s)', entitiesAdded: 0, entitiesModified: 3, entitiesRemoved: 1 },
  ];
  const store = fakeStore(entries);
  const { server, get } = await listen(appWith(store));
  try {
    const r = await get('/history/events');
    assert.equal(r.status, 200);
    assert.equal(r.body.success, true);
    assert.deepEqual(r.body.data, entries);
    assert.deepEqual(r.body.meta, { returned: 2, limit: 100, offset: 0, includeEmpty: false });
    assert.equal(store.lastArgs.includeEmpty, false, 'empty housekeeping commits are filtered by default');
    assert.equal(store.lastArgs.limit, 100, 'default limit is 100');

    const big = await get('/history/events?limit=5000');
    assert.equal(big.body.meta.limit, 500, 'limit clamps to 500');
    const tiny = await get('/history/events?limit=-5');
    assert.equal(tiny.body.meta.limit, 1, 'limit clamps to 1');

    const ranged = await get('/history/events?from=2026-12-19T00:00:00Z&to=2026-12-19T08:00:00Z');
    assert.deepEqual(store.lastArgs, { from: '2026-12-19T00:00:00Z', to: '2026-12-19T08:00:00Z', limit: 100, includeEmpty: false, offset: 0 });
    assert.equal(ranged.body.success, true);

    await get('/history/events?offset=250');
    assert.equal(store.lastArgs.offset, 250, 'offset pages through the log');

    const full = await get('/history/events?includeEmpty=1');
    assert.equal(full.body.meta.includeEmpty, true, 'includeEmpty=1 requests the full log');
    assert.equal(store.lastArgs.includeEmpty, true);
  } finally {
    server.close();
  }
});

test('GET /history/events answers 503 without a store and 501 when not versioned', async () => {
  let { server, get } = await listen(appWith(null));
  assert.equal((await get('/history/events')).status, 503);
  server.close();
  ({ server, get } = await listen(appWith({ versioned: false, commitLog: async () => [], commitDetail: async () => null })));
  assert.equal((await get('/history/events')).status, 501);
  server.close();
});

test('GET /history/commit/:hash returns the diff, 400 on a bad hash, 404 on an unknown commit', async () => {
  const { server, get } = await listen(appWith(fakeStore([])));
  try {
    const ok = await get(`/history/commit/${'a'.repeat(32)}`);
    assert.equal(ok.status, 200);
    assert.equal(ok.body.success, true);
    assert.equal(ok.body.data.commit, 'a'.repeat(32));

    assert.equal((await get('/history/commit/not-a-hash')).status, 400);
    assert.equal((await get(`/history/commit/${'c'.repeat(32)}`)).status, 404);
  } finally {
    server.close();
  }
});

// ── Real dolt sql-server: the SQL behind commitLog / commitDetail ──────────

await ensureDoltForTests();
const dolt = await ensureDoltForTests();
const doltUrl = new URL(dolt.url);
const doltConn = {
  host: doltUrl.hostname,
  port: Number(doltUrl.port || 3306),
  user: doltUrl.username || 'root',
  ...(doltUrl.password ? { password: decodeURIComponent(doltUrl.password) } : {}),
};
const database = testDatabaseName('hist');
const exportDir = fs.mkdtempSync(path.join(os.tmpdir(), 'history-routes-'));
const tmpDirs = [exportDir];
let doltDb;

test.after(async () => {
  try {
    await doltDb?.close();
  } catch {
    /* best effort */
  }
  try {
    await dropDoltDatabase({ ...doltConn, database });
  } catch {
    /* best effort */
  }
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
});

const entity = (id, name, desc) => ({ key: id, attributes: { id, name, description: desc, entityType: 'Component', createdBy: { agent: 'test' } } });

test('commitLog lists commits newest first with per-diff-type entity counts', async () => {
  doltDb = new DoltPersistence({ ...doltConn, database, createDatabase: true }, exportDir);
  await doltDb.applyChanges({ upsertEntities: [entity('ent-a', 'Alpha', 'first write')] });
  await doltDb.commit('first write', 'test <t@km-core>');
  await doltDb.applyChanges({ upsertEntities: [entity('ent-a', 'Alpha', 'updated'), entity('ent-b', 'Beta', 'new')] });
  await doltDb.commit('second write', 'test <t@km-core>');
  await doltDb.applyChanges({ deleteEntities: ['ent-b'] });
  await doltDb.commit('third write', 'test <t@km-core>');

  const all = await doltDb.commitLog(undefined, undefined, 100);
  assert.ok(all.length >= 3, 'the schema DDL lands as commits of its own');
  const log = all.filter((e) => e.committer === 'test');
  assert.equal(log.length, 3);
  assert.equal(log[0].message, 'third write', 'newest first');
  assert.deepEqual([log[0].entitiesRemoved, log[0].entitiesModified, log[0].entitiesAdded], [1, 0, 0]);
  assert.deepEqual([log[1].entitiesAdded, log[1].entitiesModified, log[1].entitiesRemoved], [1, 1, 0]);
  assert.deepEqual([log[2].entitiesAdded, log[2].entitiesModified, log[2].entitiesRemoved], [1, 0, 0]);
  for (const e of log) {
    assert.match(e.commit, /^[0-9a-v]{32}$/);
    assert.equal(e.committer, 'test');
    assert.ok(e.date.startsWith('20'));
  }

  const ranged = await doltDb.commitLog(log[1].date, undefined, 10);
  assert.deepEqual(ranged.filter((e) => e.committer === 'test').map((e) => e.message), ['third write', 'second write'], 'from= bounds the range at that commit (inclusive); newest first');
  assert.equal((await doltDb.commitLog(log[2].date, log[0].date, 10)).filter((e) => e.committer === 'test').length, 3);
  const page2 = (await doltDb.commitLog(undefined, undefined, 1, true, 1));
  assert.equal(page2[0].commit, all[1].commit, 'offset skips the newest rows');

  // An empty commit (no pending changes) is part of the full log but
  // filtered out by default.
  await doltDb.query("CALL DOLT_COMMIT('--allow-empty', '-m', 'empty housekeeping', '--author', 'test <t@km-core>')");
  const full = (await doltDb.commitLog(undefined, undefined, 100)).filter((e) => e.committer === 'test');
  assert.equal(full.length, 4, 'the empty commit is in the full log');
  const filtered = (await doltDb.commitLog(undefined, undefined, 100, false)).filter((e) => e.committer === 'test');
  assert.deepEqual(filtered.map((e) => e.message), ['third write', 'second write', 'first write'], 'includeEmpty=false drops commits with no entity diff');
  assert.equal((await doltDb.commitLog(undefined, undefined, 100, false)).length,
    full.filter((e) => e.entitiesAdded + e.entitiesModified + e.entitiesRemoved > 0).length,
    'the filter applies before limit, across all committers');
});

test('commitLog lists added entities and the observations a digest derives from', async () => {
  const obs = (id) => ({ key: id, attributes: { id, name: id, entityType: 'Observation', ontologyClass: 'Observation', createdBy: { agent: 'test' } } });
  await doltDb.applyChanges({ upsertEntities: [obs('obs-1'), obs('obs-2')] });
  await doltDb.commit('observations', 'test <t@km-core>');
  const digest = { key: 'dig-1', attributes: { id: 'dig-1', name: 'Digest one', entityType: 'Digest', ontologyClass: 'Digest', createdBy: { agent: 'test' } } };
  const rel = (to) => ({ from: 'dig-1', type: 'derivedFrom', to, attributes: { from: 'dig-1', to, type: 'derivedFrom' } });
  await doltDb.applyChanges({ upsertEntities: [digest], upsertRelations: [rel('obs-1'), rel('obs-2')] });
  await doltDb.commit('digest', 'test <t@km-core>');

  const log = (await doltDb.commitLog(undefined, undefined, 100, false)).filter((e) => e.committer === 'test');
  const d = log.find((e) => e.message === 'digest');
  assert.deepEqual(d.added.map((a) => [a.id, a.ontologyClass]), [['dig-1', 'Digest']]);
  assert.deepEqual([...d.added[0].derivedFrom].sort(), ['obs-1', 'obs-2']);
  const o = log.find((e) => e.message === 'observations');
  assert.deepEqual(o.added.map((a) => a.id).sort(), ['obs-1', 'obs-2']);
  assert.equal(o.added[0].derivedFrom, undefined, 'only digests carry derivedFrom');

  // Retention deletes the digest and its relations later; the commit that
  // added it still reports its sources.
  await doltDb.applyChanges({ deleteEntities: ['dig-1'] });
  await doltDb.commit('retention', 'test <t@km-core>');
  const after = (await doltDb.commitLog(undefined, undefined, 100, false)).find((e) => e.message === 'digest');
  assert.deepEqual([...after.added[0].derivedFrom].sort(), ['obs-1', 'obs-2'], 'read from the commit, not the current table');
});

test('knowledgeTimeline lists observations, digests and insights at their own dates with sources', async () => {
  const ent = (id, cls, createdAt, extra = {}) => ({
    key: id,
    attributes: { id, name: extra.name ?? id, entityType: cls, ontologyClass: cls, createdAt, createdBy: { agent: 'test' }, ...extra },
  });
  const rel = (from, type, to) => ({ from, type, to, attributes: { from, to, type } });
  await doltDb.applyChanges({
    upsertEntities: [
      ent('t-obs', 'Observation', '2026-03-01T10:00:00.000Z', { description: 'Intent: Fix the parser\nApproach: x', metadata: { agent: 'claude', project: 'p', messages: ['secret'] } }),
      ent('t-dig', 'Digest', '2026-03-01T18:00:00.000Z', { name: 'Parser work', legacyId: { system: 'A', id: 'legacy-dig' }, metadata: { theme: 'Parser hardening', agents: ['pi'] } }),
      ent('t-ins', 'Insight', '2026-03-05T09:00:00.000Z', { name: 'Parsers need fuzzing' }),
    ],
    upsertRelations: [rel('t-dig', 'derivedFrom', 't-obs'), rel('t-ins', 'synthesizedFrom', 't-dig')],
  });
  await doltDb.commit('timeline fixtures', 'test <t@km-core>');

  const { items, totals } = await doltDb.knowledgeTimeline({ from: '2026-03-01', to: '2026-03-31' });
  assert.deepEqual(items.map((i) => [i.id, i.kind, i.date]), [
    ['t-obs', 'Observation', '2026-03-01T10:00:00.000Z'],
    ['t-dig', 'Digest', '2026-03-01T18:00:00.000Z'],
    ['t-ins', 'Insight', '2026-03-05T09:00:00.000Z'],
  ], 'entity dates, oldest first — not the commit date');
  assert.deepEqual(totals, { Observation: 1, Digest: 1, Insight: 1 });
  const [o, d, i] = items;
  assert.equal(o.title, 'Fix the parser', 'an observation is titled by its Intent line');
  assert.equal(o.agent, 'claude');
  assert.equal(d.title, 'Parser hardening', 'a digest by its theme');
  assert.equal(d.agent, 'pi');
  assert.deepEqual(d.sources, ['t-obs']);
  assert.deepEqual(i.sources, ['t-dig']);
  assert.ok(!JSON.stringify(items).includes('secret'), 'messages never leave');

  assert.deepEqual((await doltDb.knowledgeTimeline({ from: '2026-03-01', to: '2026-03-31', kinds: ['Digest'] })).items.map((x) => x.id), ['t-dig']);
  assert.deepEqual((await doltDb.knowledgeTimeline({ from: '2026-03-01', to: '2026-03-31', limit: 1 })).items.map((x) => x.id), ['t-ins'], 'limit keeps the newest');

  const detail = await doltDb.knowledgeTimelineDetail('t-obs');
  assert.deepEqual(detail.usedBy.map((u) => [u.id, u.kind, u.title]), [['t-dig', 'Digest', 'Parser hardening']]);
  assert.ok(!JSON.stringify(detail).includes('secret'));
  assert.equal(await doltDb.knowledgeTimelineDetail('missing'), null);
  const byLegacy = await doltDb.knowledgeTimelineDetail('legacy-dig');
  assert.equal(byLegacy.id, 't-dig', 'a legacy id (the dashboard lists digests by theirs) resolves to the graph id');
  assert.deepEqual(byLegacy.sources.map((x) => x.id ?? x), ['t-obs']);
});

test('commitDetail returns the sanitized entity diff and the other tables counts', async () => {
  const log = (await doltDb.commitLog(undefined, undefined, 100, false)).filter((e) => e.committer === 'test');
  const second = log.find((e) => e.message === 'second write');
  const detail = await doltDb.commitDetail(second.commit);
  assert.equal(detail.commit, second.commit);
  assert.equal(detail.committer, 'test');
  assert.deepEqual(detail.entities.map((e) => e.id).sort(), ['ent-a', 'ent-b']);
  const a = detail.entities.find((e) => e.id === 'ent-a');
  assert.equal(a.change, 'modified');
  assert.equal(a.name, 'Alpha');
  assert.equal(a.description, 'updated', 'state at the commit, not the current one');
  assert.equal(detail.entities.find((e) => e.id === 'ent-b').change, 'added');
  assert.equal(detail.relationsChanged, 0);
  assert.equal(detail.recordsChanged, 0);

  const removed = await doltDb.commitDetail(log.find((e) => e.message === 'third write').commit);
  assert.deepEqual(removed.entities, [
    { id: 'ent-b', name: 'Beta', change: 'removed', ontologyClass: null, description: 'new', info: {} },
  ]);

  await assert.rejects(() => doltDb.commitDetail('c'.repeat(32)), /not found in dolt_log/);
});
