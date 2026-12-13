/**
 * tests/integration/retrieval-service.trust-rerank.km-core.test.js
 *
 * KM roadmap P5 — retrieval ranks by km-core trust. Replaces the Phase 44
 * Plan 18 freshness rerank (insights only, 0.3 + 0.7·verificationRatio):
 * verification is now one of trust's components and kg_entities are ranked
 * too. A tmpdir GraphKMStore with seeded insights; `_applyTrustRerank` is
 * called directly on synthetic fused results (no Qdrant / no fastembed).
 *
 *   1. rrfScore × (0.5 + 0.5·trust), trust = computeTrust when none stored
 *   2. stored metadata.trust wins; resolved items carry cite + source
 *   3. kg_entities resolve via their md5 point id; others pass through
 *   4. T-44-18-02 perf gate: 20 ids ≤ 50ms
 */

import { mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// Suppress retrieval-service stderr chatter during the test run.
const origStderrWrite = process.stderr.write.bind(process.stderr);
let _quietStderr = false;
process.stderr.write = function quietWrap(chunk, ...rest) {
  if (
    _quietStderr &&
    typeof chunk === 'string' &&
    chunk.startsWith('[RetrievalService]')
  ) {
    return true;
  }
  return origStderrWrite(chunk, ...rest);
};

describe('RetrievalService trust rerank → km-core (KM roadmap P5)', () => {
  let dataDir;
  let kmStore;
  let svc;
  let GraphKMStore;
  let defaultOntologyDir;
  let RetrievalService;
  let computeTrust;
  let pointIdOf;

  beforeAll(async () => {
    _quietStderr = true;
    const kmCore = await import('@fwornle/km-core');
    GraphKMStore = kmCore.GraphKMStore;
    defaultOntologyDir = kmCore.defaultOntologyDir;
    computeTrust = kmCore.computeTrust;
    ({ pointIdOf } = await import('../../src/retrieval/entity-resolver.js'));
    const svcModule = await import('../../src/retrieval/retrieval-service.js');
    RetrievalService = svcModule.RetrievalService;

    dataDir = mkdtempSync(path.join(tmpdir(), 'rerank-test-'));
    const kmDbPath = path.join(dataDir, 'km', 'leveldb');
    const kmExportDir = path.join(dataDir, 'km', 'exports');
    mkdirSync(kmDbPath, { recursive: true });
    mkdirSync(kmExportDir, { recursive: true });

    const ontologyDir = defaultOntologyDir();
    kmStore = new GraphKMStore({
      dbPath: kmDbPath,
      exportDir: kmExportDir,
      ontologyDir,
    });
    await kmStore.open();

    // Seed 5 insight entities directly (skipOntologyCheck path — trusted
    // bulk-import; matches the legacy-ingest write semantics for testing).
    // legacyId.system='A' matches the legacy-ingest adapter contract.
    const baseTs = '2026-06-05T00:00:00.000Z';
    const seedInsight = async (legacyId, ratio) => {
      const metadata = {};
      if (ratio !== null) {
        metadata.codeVerification = { verificationRatio: ratio };
      }
      await kmStore.putEntity(
        {
          name: `insight-${legacyId}`,
          entityType: 'Insight',
          ontologyClass: 'Insight',
          layer: 'pattern',
          description: `Insight ${legacyId}`,
          metadata: {
            ...metadata,
            topic: `topic-${legacyId}`,
            summary: `summary-${legacyId}`,
            createdAt: baseTs,
          },
          legacyId: { system: 'A', id: legacyId },
          createdAt: baseTs,
          updatedAt: baseTs,
          validFrom: baseTs,
        },
        { skipOntologyCheck: true }
      );
    };

    await seedInsight('ins-a', 1.0); // no penalty
    await seedInsight('ins-b', 0.5); // mild penalty: 0.3 + 0.7*0.5 = 0.65
    await seedInsight('ins-c', 0.0); // heavy penalty: 0.3
    await seedInsight('ins-d', null); // codeVerification absent — no penalty
    // ins-e: metadata present but no codeVerification key
    await kmStore.putEntity(
      {
        name: 'insight-ins-e',
        entityType: 'Insight',
        ontologyClass: 'Insight',
        layer: 'pattern',
        description: 'Insight e',
        metadata: { topic: 'topic-ins-e', summary: 'summary-ins-e', createdAt: baseTs },
        legacyId: { system: 'A', id: 'ins-e' },
        createdAt: baseTs,
        updatedAt: baseTs,
        validFrom: baseTs,
      },
      { skipOntologyCheck: true }
    );

    svc = new RetrievalService({
      kmStoreGetter: () => kmStore,
    });
  }, 30000);

  afterAll(async () => {
    try {
      if (kmStore) await kmStore.close();
    } catch { /* best-effort */ }
    try {
      if (dataDir) rmSync(dataDir, { recursive: true, force: true });
    } catch { /* best-effort */ }
    _quietStderr = false;
    process.stderr.write = origStderrWrite;
  });

  function makeResult(id, score = 100) {
    return { id, tier: 'insights', rrfScore: score };
  }

  const entityOf = (legacyId) => kmStore.findByLegacyId({ system: 'A', id: legacyId });

  test('1. rrfScore scales by 0.5 + 0.5·trust; verification orders a > b > c', async () => {
    const results = [makeResult('ins-a'), makeResult('ins-b'), makeResult('ins-c')];
    await svc._applyTrustRerank(results);
    for (const r of results) {
      const t = computeTrust(await entityOf(r.id)).score;
      expect(r._trust).toBeCloseTo(t, 3);
      expect(r.rrfScore).toBeCloseTo(100 * (0.5 + 0.5 * t), 3);
    }
    const [a, b, c] = results.map((r) => r.rrfScore);
    expect(a).toBeGreaterThan(b);
    expect(b).toBeGreaterThan(c);
  });

  test('2. stored metadata.trust is used as is; resolved items carry a cite and source', async () => {
    const e = await entityOf('ins-d');
    const trust = { ...computeTrust(e), score: 0.9 };
    await kmStore.mergeAttributes(e.id, { metadata: { ...e.metadata, trust } });
    const results = [makeResult('ins-d')];
    await svc._applyTrustRerank(results);
    expect(results[0]._trust).toBe(0.9);
    expect(results[0].rrfScore).toBeCloseTo(95, 5);
    expect(results[0].cite).toBe(`kb://coding/Insight/${e.id}`);
    expect(typeof results[0].citeSource).toBe('string');
  });

  test('3. kg_entities resolve through their point id; unknown ids and other tiers pass through', async () => {
    const e = await entityOf('ins-e');
    const results = [
      { id: pointIdOf(e.id), tier: 'kg_entities', rrfScore: 100 },
      { id: 'obs-x', tier: 'observations', rrfScore: 100 },
      { id: 'ins-zzz-unknown', tier: 'insights', rrfScore: 100 },
    ];
    await svc._applyTrustRerank(results);
    expect(results[0].cite).toBe(`kb://coding/Insight/${e.id}`);
    expect(results[1].rrfScore).toBe(100);
    expect(results[1].cite).toBeUndefined();
    expect(results[2].rrfScore).toBe(100);
    expect(results[2]._trust).toBeUndefined();
    expect(results[2]._stale).toBe(true); // the store does not hold it
    expect(results[1]._stale).toBeUndefined(); // other tiers are never judged stale
  });

  test('4. T-44-18-02 perf gate — 20-id rerank lookup ≤ 50ms', async () => {
    const baseTs = '2026-06-05T00:00:00.000Z';
    for (let i = 0; i < 15; i++) {
      await kmStore.putEntity(
        {
          name: `insight-ins-p${i}`,
          entityType: 'Insight',
          ontologyClass: 'Insight',
          layer: 'pattern',
          description: `Insight p${i}`,
          metadata: {
            topic: `topic-ins-p${i}`,
            summary: `summary-ins-p${i}`,
            codeVerification: { verificationRatio: 0.5 },
            createdAt: baseTs,
          },
          legacyId: { system: 'A', id: `ins-p${i}` },
          createdAt: baseTs,
          updatedAt: baseTs,
          validFrom: baseTs,
        },
        { skipOntologyCheck: true }
      );
    }

    const results = [];
    for (const id of ['ins-a', 'ins-b', 'ins-c', 'ins-d', 'ins-e']) {
      results.push(makeResult(id, 100));
    }
    for (let i = 0; i < 15; i++) {
      results.push(makeResult(`ins-p${i}`, 100));
    }
    expect(results.length).toBe(20);

    const t0 = performance.now();
    await svc._applyTrustRerank(results);
    const dt = performance.now() - t0;

    // Sanity check — every entry was resolved and scaled by its trust.
    const pZero = results.find((r) => r.id === 'ins-p0');
    expect(pZero.rrfScore).toBeCloseTo(100 * (0.5 + 0.5 * pZero._trust), 5);

    // Perf gate.
    expect(dt).toBeLessThanOrEqual(50);
  }, 30000);
});
