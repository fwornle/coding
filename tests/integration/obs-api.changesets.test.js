/**
 * KM roadmap P1: obs-api with KM_CHANGESETS=1.
 *
 * Writes made through obs-api's endpoints become changesets decided by
 * config/curation-policy.yaml; /api/v1/changesets lists and reviews them.
 */

import { mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

process.env.OBSERVATIONS_API_NO_AUTOSTART = '1';
process.env.KM_CHANGESETS = '1';
// Held changesets are journaled; never into the user's real data home.
process.env.KM_CHANGESET_JOURNAL_DIR = mkdtempSync(path.join(tmpdir(), 'obs-api-changesets-journal-'));

describe('obs-api changesets (KM_CHANGESETS=1)', () => {
  let dataDir;
  let kmStore;
  let server;
  let baseUrl;
  let obsId;
  let mintEntityId;

  beforeAll(async () => {
    const km = await import('@fwornle/km-core');
    mintEntityId = km.mintEntityId;
    dataDir = mkdtempSync(path.join(tmpdir(), 'obs-api-changesets-'));
    mkdirSync(path.join(dataDir, 'leveldb'), { recursive: true });
    kmStore = new km.GraphKMStore({
      dbPath: path.join(dataDir, 'leveldb'),
      exportDir: path.join(dataDir, 'exports'),
      ontologyDir: km.defaultOntologyDir(),
    });
    await kmStore.open();
    obsId = await kmStore.putEntity(
      { name: 'obs-1', entityType: 'Observation', ontologyClass: 'Observation', description: 'x', metadata: { project: 'p' } },
      { skipOntologyCheck: true },
    );

    const obsApi = await import('../../scripts/observations-api-server.mjs');
    obsApi._testHooks.setKMStoreForTest(kmStore);
    obsApi._testHooks.mountV1RoutesForTest();
    server = await new Promise((resolve, reject) => {
      const s = obsApi._testHooks.app.listen(0, '127.0.0.1', () => resolve(s));
      s.on('error', reject);
    });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  }, 60_000);

  afterAll(async () => {
    try { if (server) await new Promise((r) => server.close(() => r())); } catch { /* best-effort */ }
    try { if (kmStore) await kmStore.close(); } catch { /* best-effort */ }
    try { if (dataDir) rmSync(dataDir, { recursive: true, force: true }); } catch { /* best-effort */ }
  });

  const post = (url, body, headers = {}) => fetch(`${baseUrl}${url}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });

  test('a dashboard delete is a human changeset, applied', async () => {
    const res = await post('/api/observations/delete', { ids: [obsId] });
    expect(res.status).toBe(200);
    expect(await kmStore.getEntity(obsId)).toBeUndefined();

    const list = await (await fetch(`${baseUrl}/api/v1/changesets?source=human`)).json();
    expect(list.success).toBe(true);
    expect(list.data[0]).toMatchObject({
      source: 'human',
      kind: 'delete',
      status: 'applied',
      rationale: 'observation delete requested',
      provenance: { provider: 'obs-api' },
    });
  });

  test('an agent proposal is held until accepted', async () => {
    const id = mintEntityId();
    const sub = await post('/api/v1/changesets', {
      source: 'agent',
      kind: 'add',
      ops: [{ type: 'putEntity', entity: { id, name: 'Proposed insight', entityType: 'Insight' }, skipOntologyCheck: true }],
      provenance: { provider: 'claude', model: 'opus', runId: 's1', timestamp: new Date().toISOString() },
      rationale: 'the KB had nothing on this',
      evidence: [{ kind: 'session', ref: 'lsl:2026-12-12#42' }],
    });
    expect(sub.status).toBe(201);
    const cs = (await sub.json()).data;
    expect(cs.status).toBe('held');
    expect(cs.decision.reason).toBe('untrusted proposer');
    expect(await kmStore.getEntity(id)).toBeUndefined();

    const summary = (await (await fetch(`${baseUrl}/api/v1/changesets/summary`)).json()).data;
    expect(summary).toMatchObject({ kb: 'coding', held: 1 });

    const acc = await post(`/api/v1/changesets/${cs.id}/accept`, { by: 'frank' });
    expect(acc.status).toBe(200);
    expect((await kmStore.getEntity(id))?.name).toBe('Proposed insight');
  });
});
