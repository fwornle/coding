/**
 * obs-api snapshots on Dolt (Dolt plan Step 8h): obs-api's own /api/v1 routes,
 * mounted on a Dolt-backed store, create a snapshot as a Dolt tag and restore
 * it on the running server — no restart, the same process shows the tagged
 * state, and /api/v1/stats reports the tag as the active snapshot.
 *
 * Real dolt sql-server (tests/helpers/dolt-test-server.mjs), never a mock.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

process.env.OBSERVATIONS_API_NO_AUTOSTART = '1';

describe('obs-api snapshots on a Dolt store', () => {
  let dataDir;
  let kmStore;
  let server;
  let baseUrl;
  let conn;
  let dropDoltDatabase;

  const insight = (name) => ({
    name,
    entityType: 'Insight',
    ontologyClass: 'Insight',
    description: name,
    metadata: { topic: name },
  });

  beforeAll(async () => {
    const { ensureDoltForTests, testDatabaseName } = await import('../helpers/dolt-test-server.mjs');
    await ensureDoltForTests();
    const { doltConnection } = await import('../../lib/paths/index.mjs');
    const km = await import('@fwornle/km-core');
    dropDoltDatabase = km.dropDoltDatabase;
    conn = doltConnection(testDatabaseName('obsapi'));
    dataDir = mkdtempSync(path.join(tmpdir(), 'obs-api-dolt-snapshots-'));
    const dolt = { ...conn, createDatabase: true, commitDebounceMs: 0 };
    const exportDir = path.join(dataDir, 'exports');
    const ontologyDir = km.defaultOntologyDir();
    kmStore = new km.GraphKMStore({ dolt, exportDir, ontologyDir });
    await kmStore.open();
    await kmStore.putEntity(insight('before-snapshot'), { skipOntologyCheck: true });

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
    try { if (conn) await dropDoltDatabase(conn); } catch { /* best-effort */ }
    try { if (dataDir) rmSync(dataDir, { recursive: true, force: true }); } catch { /* best-effort */ }
  });

  const post = (url, body) => fetch(`${baseUrl}${url}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

  const entityNames = async () => {
    const res = await fetch(`${baseUrl}/api/v1/entities?limit=100`);
    expect(res.status).toBe(200);
    return (await res.json()).data.map((e) => e.name).sort();
  };

  test('create → mutate → restore puts the running store back, with no restart', async () => {
    expect(kmStore.versioned).toBe(true);

    const created = await post('/api/v1/snapshots', { label: 'cutover' });
    expect(created.status).toBe(201);
    const snap = (await created.json()).data;
    expect(snap.id).toMatch(/^snapshot\/cutover-/);
    expect(snap.commit_sha).toMatch(/^[0-9a-v]{32}$/);

    await kmStore.putEntity(insight('after-snapshot'), { skipOntologyCheck: true });
    expect(await entityNames()).toEqual(['after-snapshot', 'before-snapshot']);

    const id = encodeURIComponent(snap.id);
    const unconfirmed = await post(`/api/v1/snapshots/${id}/restore`, {});
    expect(unconfirmed.status).toBe(400);
    expect(await entityNames()).toEqual(['after-snapshot', 'before-snapshot']);

    const restored = await post(`/api/v1/snapshots/${id}/restore`, { confirmDestructive: true });
    expect(restored.status).toBe(200);
    const body = (await restored.json()).data;
    expect(body.restored).toBe(true);
    expect(body).not.toHaveProperty('restartRequired');
    expect(body).not.toHaveProperty('restartCommand');

    // The same server (same process, same store object) shows the tagged state.
    expect(await entityNames()).toEqual(['before-snapshot']);

    const stats = await fetch(`${baseUrl}/api/v1/stats`);
    expect(stats.status).toBe(200);
    const active = (await stats.json()).data.activeSnapshot;
    expect(active).not.toBeNull();
    expect(active.hash).toBe(snap.commit_sha);
  }, 60_000);
});
