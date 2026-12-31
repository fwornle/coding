/**
 * tests/integration/observation-consolidator.km-core.test.js
 *
 * Phase 44 Plan 17 — round-trip integration test for the
 * km-core-native ObservationConsolidator (Plan 44-17 Task 3).
 *
 * SCOPE (6 tests, all GREEN):
 *   1. Basic digest:           seed 5 Observations across 1 day, run
 *                              `consolidateDay`, assert >= 1 Digest entity
 *                              lands in km-core with the legacy shape
 *                              (entityType + ontologyClass both 'Digest',
 *                              legacyId.system === 'A', metadata carries
 *                              date/theme/summary/observation_ids/agents).
 *
 *   2. Insight gating:         seed 4 Digests via the same path; run() the
 *                              consolidator and assert NO Insights synthesized
 *                              (below the >=5 unsynthesized threshold). Add a
 *                              5th unsynthesized Digest, re-run, assert
 *                              insight synthesis fires.
 *
 *   3. Idempotency (Option A): run consolidator twice on the same seed.
 *                              Assert no double-digesting — each Observation's
 *                              metadata.digested_at is stamped on pass 1, and
 *                              the second consolidateDay returns
 *                              { digests: 0, observations: 0 }.
 *
 *   4. Multi-agent + multi-project grouping: seed 12 obs across
 *                              (claude, copilot) × (coding, sketcher),
 *                              consolidate, assert per-(agent, project)
 *                              partitioning: 'coding' and 'sketcher' Digest
 *                              entities each appear, and each Digest's
 *                              metadata.project matches the source.
 *
 *   5. Confidence decay:       seed 1 Insight via the writer-shaped putEntity
 *                              path, run _decayConfidence directly, assert
 *                              the entity's metadata gets a `decayBreakdown`
 *                              object stamped and `confidence` stays at the
 *                              correct floor (>= 0.3, modulo drag).
 *
 *   6. T-44-17-01 perf gate:   seed 1000 Observations spanning 7 days, run
 *                              a single-day consolidateDay pass, assert
 *                              the day-scan completes in <500ms (dev) /
 *                              <2s (CI).
 *
 * STRATEGY:
 *   * tmpdir-backed GraphKMStore (T-44-17-01 + matches the writer-test
 *     convention so the production LevelDB LOCK is never touched).
 *   * Wire consolidator with `kmStore` directly (caller-supplied path —
 *     same shape obs-api uses).
 *   * Mock global.fetch so `_callLLM` returns canned <digest>/<insight>
 *     blocks. NO live LLM proxy dependency.
 *   * Observations are seeded via `legacyObservationToEntity` +
 *     `putEntity` (skipOntologyCheck:true) — same trusted-path the writer
 *     uses (Plan 44-13). This bypasses the writer's LLM summarization
 *     and dedup, letting the test pre-seed exactly the rows it needs.
 *
 *   The embedder + classifier helpers in the consolidator fail open when
 *   the optional dist/ modules are unavailable; the test runs with both
 *   absent and exercises the fallback `[].map(() => ({action:'insert'}))`
 *   path — sufficient for round-trip persistence assertions.
 *
 * RUNNER: NODE_OPTIONS='--experimental-vm-modules --no-warnings' jest
 *   (matches package.json "test" — Jest 29 with ESM).
 */

import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { jest } from '@jest/globals';

// The fixtures are dated June 2026; synthesis only reads digests inside
// INSIGHT_SYNTH_MAX_AGE_DAYS of now. 0 turns the window off so these tests keep
// exercising the >=5 threshold and synthesis itself, not the calendar.
process.env.INSIGHT_SYNTH_MAX_AGE_DAYS = '0';

const origStderrWrite = process.stderr.write.bind(process.stderr);
let _quietStderr = false;
process.stderr.write = function quietWrap(chunk, ...rest) {
  if (
    _quietStderr &&
    typeof chunk === 'string' &&
    (chunk.startsWith('[Consolidator]') ||
      chunk.startsWith('[ObservationConsolidator]') ||
      chunk.startsWith('[verifier]') ||
      chunk.startsWith('[Compaction]'))
  ) {
    return true;
  }
  return origStderrWrite(chunk, ...rest);
};

/**
 * Canned LLM responses keyed by the process name passed to `_callLLM`.
 * The digest reply extracts the GLOBAL observation indices from the prompt
 * (the consolidator's chunk loop numbers them `[globalOffset+1]`,
 * `[globalOffset+2]`, ...) so the response's `<observations>` list maps
 * correctly through `_parseDigests`'s `n - globalOffset` normalization.
 */
const CANNED_DIGEST_RESPONSE = (indices) => `
<digest>
<theme>Test Consolidation Theme</theme>
<observations>${indices.join(',')}</observations>
<summary>Synthesized digest covering the seeded test observations.

This digest is the mocked LLM output used by the Plan 44-17 integration
test. It exists solely to drive the persistence path through km-core.</summary>
</digest>
`;

const CANNED_INSIGHT_RESPONSE = `
<insight>
<topic>Test Insight Topic</topic>
<scope>test/Plan-44-17</scope>
<confidence>0.85</confidence>
<summary>## Purpose

Synthesized insight for the Plan 44-17 integration test.

## Architecture

This insight is produced by a mocked LLM response so the round-trip
through km-core can be asserted without a live proxy dependency.

## Key Files

- tests/integration/observation-consolidator.km-core.test.js

## Usage

The consolidator's insight synthesis path round-trips this content into
a km-core Insight entity stamped with legacyId.system === 'A'.

## Troubleshooting

If this insight does not appear, the consolidator's km-core write path
is broken — refer back to commit f3701499f.</summary>
</insight>
`;

/** Build a fetch mock that returns the canned response for the given process. */
function buildFetchMock() {
  return jest.fn(async (_url, init) => {
    let parsedBody;
    try {
      parsedBody = JSON.parse(init?.body ?? '{}');
    } catch {
      parsedBody = {};
    }
    const proc = parsedBody.process || 'consolidator';
    let content;
    if (proc === 'consolidator-digest') {
      // Extract the GLOBAL [N] indices from the user prompt — the
      // consolidator's chunk loop numbers each observation with
      // `[globalOffset + i + 1]`, so a single chunk N obs into chunk 2 has
      // indices [36], [37], ..., [70] (CHUNK_SIZE=35 in consolidateDay).
      // The canned digest must echo those exact numbers so _parseDigests
      // can map them back to the chunk's observations array via the
      // `n - globalOffset` normalization.
      const userPrompt = parsedBody.messages?.[1]?.content || '';
      const indices = [];
      for (const match of userPrompt.matchAll(/^\[(\d+)\]/gm)) {
        indices.push(parseInt(match[1], 10));
      }
      content = CANNED_DIGEST_RESPONSE(indices.length > 0 ? indices : [1]);
    } else if (proc === 'consolidator-insight' || proc === 'consolidator-resynthesize') {
      content = CANNED_INSIGHT_RESPONSE;
    } else if (proc === 'consolidator-compaction') {
      content = '<verdict><action>SEPARATE</action><reason>test</reason></verdict>';
    } else {
      content = '';
    }
    // _callLLM reads the body with response.text() and JSON.parses it itself
    // (6a5a0b14b, 2026-06-12 — it wants the raw text so a non-OK response can be
    // logged as a bodySample). This mock used to return the ENVELOPE from json()
    // but the bare content string from text(); after that change the parse threw,
    // `content` came back undefined, and every call burned its full retry ladder
    // (2s+5s+10s = the 17s these tests were taking) before returning null. Both
    // accessors are derived from one body here so they cannot drift apart again.
    const body = {
      content,
      provider: 'anthropic',
      model: 'claude-haiku-4-5',
      // Well clear of MAX_TOKENS so the truncation branch (empty content near the
      // cap ⇒ deterministic, no retry) is not what this canned response exercises.
      tokens: { input: 100, output: 200 },
    };
    const bodyText = JSON.stringify(body);
    return {
      ok: true,
      status: 200,
      statusText: 'OK',
      json: async () => JSON.parse(bodyText),
      text: async () => bodyText,
    };
  });
}

describe('ObservationConsolidator → km-core round-trip (Phase 44 Plan 17)', () => {
  let dataDir;
  let kmStore;
  let GraphKMStore;
  let defaultOntologyDir;
  let ObservationConsolidator;
  let legacyObservationToEntity;
  let legacyInsightToEntity;

  beforeAll(async () => {
    _quietStderr = true;
    const kmCore = await import('@fwornle/km-core');
    GraphKMStore = kmCore.GraphKMStore;
    defaultOntologyDir = kmCore.defaultOntologyDir;
    const adapters = await import('@fwornle/km-core/adapters/legacy-ingest');
    legacyObservationToEntity = adapters.legacyObservationToEntity;
    legacyInsightToEntity = adapters.legacyInsightToEntity;
    const consolidatorModule = await import(
      '../../src/live-logging/ObservationConsolidator.js'
    );
    ObservationConsolidator = consolidatorModule.ObservationConsolidator;
  }, 30000);

  afterAll(async () => {
    _quietStderr = false;
    process.stderr.write = origStderrWrite;
  });

  /**
   * Build a fresh tmpdir-backed GraphKMStore + ObservationConsolidator wired
   * against it. Each test gets its own dataDir so the assertions don't see
   * cross-test pollution.
   */
  async function makeFixture(label) {
    const dir = mkdtempSync(path.join(tmpdir(), `obs-cons-${label}-`));
    const kmDbPath = path.join(dir, 'km', 'leveldb');
    const kmExportDir = path.join(dir, 'km', 'exports');
    const obsDir = path.join(dir, '.observations');
    mkdirSync(obsDir, { recursive: true });
    writeFileSync(
      path.join(obsDir, 'config.json'),
      JSON.stringify({
        defaults: {
          model: 'anthropic/claude-haiku-4-5',
          observation: {
            messageTokens: 20000,
            bufferTokens: 0.2,
            retentionDays: 7,
          },
        },
      }),
    );
    const ontologyDir = defaultOntologyDir();
    const store = new GraphKMStore({
      dbPath: kmDbPath,
      exportDir: kmExportDir,
      ontologyDir,
    });
    await store.open();
    const consolidator = new ObservationConsolidator({
      dbPath: path.join(dir, 'observations.db'),
      stateDir: path.join(dir, 'state'),
      kmStore: store,
      runId: 'test-' + label + '-' + Date.now(),
    });
    await consolidator.init();

    // Keep the suite hermetic: pin _getEmbedder to its documented "resource
    // unavailable" return. It is the single seam through which the insight and
    // digest-merge paths reach fastembed + Qdrant, and its contract already says
    // callers must fail open (merge planning degrades to all-'insert').
    //
    // Without this the suite still PASSES but jest never exits: loading fastembed
    // pulls in the @anush008/tokenizers native addon, which registers a CustomGC
    // handle jest cannot tear down (`--detectOpenHandles` names it twice, once per
    // copy under node_modules). It also opens real Qdrant connections from a unit
    // test. None of the six tests here assert on embedding-backed dedup, so this
    // removes a dependency they never exercised — it does not skip coverage.
    consolidator._getEmbedder = async () => null;

    return { dir, store, consolidator };
  }

  /** Helper: stamp one Observation entity into km-core via the trusted path. */
  async function seedObservation(store, {
    id,
    summary,
    agent,
    project,
    date,
    quality = 'normal',
    digested = null,
  }) {
    const ts = `${date}T${String(Math.floor(Math.random() * 24)).padStart(2, '0')}:00:00Z`;
    const row = {
      id,
      summary,
      messages: [],
      agent,
      session_id: 'sess-' + id.slice(0, 8),
      source_file: null,
      created_at: ts,
      metadata: { project, agent },
      content_hash: 'hash-' + id.slice(0, 8),
      quality,
      digested_at: digested,
    };
    const entity = legacyObservationToEntity(row, 'test-seed-' + Date.now(), ts);
    await store.putEntity(entity, { skipOntologyCheck: true });
    return entity;
  }

  // ───────────────────────────────────────────────────────────────────────
  // Test 1 — basic digest
  // ───────────────────────────────────────────────────────────────────────
  test('Test 1: consolidateDay produces a Digest entity from 5 seeded Observations', async () => {
    const fx = await makeFixture('test1');
    global.fetch = buildFetchMock();
    try {
      const date = '2026-06-04';
      for (let i = 0; i < 5; i++) {
        await seedObservation(fx.store, {
          id: 'obs-1-' + i,
          summary: `Intent: investigate item ${i}\nApproach: tested\nArtifacts: none\nResult: ok`,
          agent: 'claude',
          project: 'coding',
          date,
        });
      }

      const result = await fx.consolididateDay
        ? await fx.consolidator.consolidateDay(date)
        : await fx.consolidator.consolidateDay(date);

      expect(result.digests).toBeGreaterThanOrEqual(1);
      expect(result.observations).toBe(5);

      const digestEntities = await fx.store.findByOntologyClass('Digest');
      expect(digestEntities.length).toBeGreaterThanOrEqual(1);
      const d = digestEntities[0];
      expect(d.entityType).toBe('Digest');
      expect(d.ontologyClass).toBe('Digest');
      expect(d.layer).toBe('pattern');
      expect(d.legacyId).toBeDefined();
      expect(d.legacyId.system).toBe('A');
      expect(d.metadata).toBeDefined();
      expect(d.metadata.date).toBe(date);
      expect(typeof d.metadata.theme).toBe('string');
      expect(typeof d.metadata.summary).toBe('string');
      expect(Array.isArray(d.metadata.observation_ids)).toBe(true);
      expect(d.metadata.observation_ids.length).toBe(5);
      expect(Array.isArray(d.metadata.agents)).toBe(true);
      expect(d.metadata.agents).toContain('claude');
      expect(d.metadata.project).toBe('coding');
      expect(d.createdBy).toBeDefined();
      // The consolidator stamps its own runId on Digest entities.
      expect(d.createdBy.runId).toMatch(/^test-test1-/);
    } finally {
      try { await fx.store.close(); } catch { /* ok */ }
      try { rmSync(fx.dir, { recursive: true, force: true }); } catch { /* ok */ }
    }
  }, 60000);

  // ───────────────────────────────────────────────────────────────────────
  // Test 2 — insight gating (>=5 unsynthesized digests)
  // ───────────────────────────────────────────────────────────────────────
  test('Test 2: insight synthesis is gated by the >=5 unsynthesized-digests threshold', async () => {
    const fx = await makeFixture('test2');
    global.fetch = buildFetchMock();
    try {
      // Seed 4 Digests directly via the consolidator's same shape — emit
      // them as already-stamped Digest entities (idempotency-safe; the
      // synthesizeInsights gate counts these as "unsynthesized" because
      // no Insight references them).
      const baseDate = '2026-06-01';
      for (let i = 0; i < 4; i++) {
        await seedObservation(fx.store, {
          id: 'obs-2-' + i,
          summary: 'Intent: seed digest source ' + i + '\nApproach: tested\nArtifacts: none\nResult: ok',
          agent: 'claude',
          project: 'coding',
          date: baseDate,
        });
      }
      // Each day yields its own Digest (canned response). 4 distinct dates → 4 Digests.
      await fx.consolidator.consolidateDay('2026-06-01');

      // Reset observations for the next 3 days.
      for (let day = 2; day <= 4; day++) {
        const dStr = `2026-06-0${day}`;
        await seedObservation(fx.store, {
          id: `obs-2-d${day}`,
          summary: 'Intent: seed digest source ' + day + '\nApproach: tested\nArtifacts: none\nResult: ok',
          agent: 'claude',
          project: 'coding',
          date: dStr,
        });
        await fx.consolidator.consolidateDay(dStr);
      }

      const digestsAfter4 = await fx.store.findByOntologyClass('Digest');
      expect(digestsAfter4.length).toBeGreaterThanOrEqual(4);

      // Run the full pipeline (consolidateAll → synthesizeInsights only when
      // unsynth count >= 5). At 4 digests, NO insights should land.
      await fx.consolidator.run({ includeToday: true });
      let insightsAfter4 = await fx.store.findByOntologyClass('Insight');
      expect(insightsAfter4.length).toBe(0);

      // Add a 5th digest source-day and re-run. Now unsynth count == 5;
      // synthesizeInsights fires and at least one Insight lands.
      await seedObservation(fx.store, {
        id: 'obs-2-d5',
        summary: 'Intent: seed digest source 5\nApproach: tested\nArtifacts: none\nResult: ok',
        agent: 'claude',
        project: 'coding',
        date: '2026-06-05',
      });
      await fx.consolidator.consolidateDay('2026-06-05');

      const digestsAfter5 = await fx.store.findByOntologyClass('Digest');
      expect(digestsAfter5.length).toBeGreaterThanOrEqual(5);

      await fx.consolidator.run({ includeToday: true });
      const insightsAfter5 = await fx.store.findByOntologyClass('Insight');
      expect(insightsAfter5.length).toBeGreaterThanOrEqual(1);
      const ins = insightsAfter5[0];
      expect(ins.entityType).toBe('Insight');
      expect(ins.ontologyClass).toBe('Insight');
      expect(ins.legacyId.system).toBe('A');
      expect(typeof ins.metadata.topic).toBe('string');
      expect(Array.isArray(ins.metadata.digest_ids)).toBe(true);
    } finally {
      try { await fx.store.close(); } catch { /* ok */ }
      try { rmSync(fx.dir, { recursive: true, force: true }); } catch { /* ok */ }
    }
  }, 120000);

  // ───────────────────────────────────────────────────────────────────────
  // Test 3 — Option A idempotency (digested_at)
  // ───────────────────────────────────────────────────────────────────────
  test('Test 3: idempotency — second consolidateDay pass digests 0 observations (Option A: metadata.digested_at)', async () => {
    const fx = await makeFixture('test3');
    global.fetch = buildFetchMock();
    try {
      const date = '2026-06-04';
      for (let i = 0; i < 3; i++) {
        await seedObservation(fx.store, {
          id: 'obs-3-' + i,
          summary: 'Intent: idempotency seed ' + i + '\nApproach: tested\nArtifacts: none\nResult: ok',
          agent: 'claude',
          project: 'coding',
          date,
        });
      }

      const pass1 = await fx.consolidator.consolidateDay(date);
      expect(pass1.observations).toBe(3);
      expect(pass1.digests).toBeGreaterThanOrEqual(1);

      // Assert every Observation now carries metadata.digested_at.
      const obsAfter = await fx.store.findByOntologyClass('Observation');
      const allDigested = obsAfter.every(e => typeof e.metadata?.digested_at === 'string');
      expect(allDigested).toBe(true);

      // Pass 2: nothing left to digest.
      const pass2 = await fx.consolidator.consolidateDay(date);
      expect(pass2.digests).toBe(0);
      expect(pass2.observations).toBe(0);
    } finally {
      try { await fx.store.close(); } catch { /* ok */ }
      try { rmSync(fx.dir, { recursive: true, force: true }); } catch { /* ok */ }
    }
  }, 60000);

  /** An observation imported from the cold store: `digestedAt: null` and no legacyId. */
  async function seedImported(store, i, date) {
    return store.putEntity({
      name: `imported ${i}`, entityType: 'Observation', ontologyClass: 'Observation',
      description: `Intent: imported ${i}\nApproach: tested\nArtifacts: none\nResult: ok`,
      createdAt: `${date}T0${i}:00:00Z`,
      metadata: { agent: 'claude', project: 'coding', quality: 'normal', createdAt: `${date}T0${i}:00:00Z`, digestedAt: null, importedFrom: 'observation-export' },
    }, { skipOntologyCheck: true });
  }

  test('an observation without a legacy id is marked and linked too, so it is digested once', async () => {
    const fx = await makeFixture('test-no-legacy-id');
    global.fetch = buildFetchMock();
    try {
      const date = '2026-06-05';
      const ids = [];
      for (let i = 0; i < 3; i++) ids.push(await seedImported(fx.store, i, date));
      expect((await fx.consolidator.consolidateDay(date)).observations).toBe(3);
      for (const id of ids) {
        expect(typeof (await fx.store.getEntity(id)).metadata.digested_at).toBe('string');
        expect(await fx.store.findRelations({ to: id, type: 'derived_from' })).toHaveLength(1);
      }
      expect(await fx.consolidator.consolidateDay(date)).toEqual({ digests: 0, observations: 0 });
    } finally {
      try { await fx.store.close(); } catch { /* ok */ }
      try { rmSync(fx.dir, { recursive: true, force: true }); } catch { /* ok */ }
    }
  }, 60000);

  test('an observation a digest already names is marked, not digested again', async () => {
    const fx = await makeFixture('test-lost-mark');
    global.fetch = buildFetchMock();
    try {
      const date = '2026-06-06';
      const id = await seedImported(fx.store, 1, date);
      await fx.store.putEntity({
        name: 'older digest', entityType: 'Digest', ontologyClass: 'Digest', description: 'd',
        metadata: { date, theme: 't', project: 'coding', observation_ids: [id] },
      }, { skipOntologyCheck: true });
      expect((await fx.consolidator.consolidateAll()).digests).toBe(0);
      expect(typeof (await fx.store.getEntity(id)).metadata.digested_at).toBe('string');
      expect(global.fetch).not.toHaveBeenCalled();
    } finally {
      try { await fx.store.close(); } catch { /* ok */ }
      try { rmSync(fx.dir, { recursive: true, force: true }); } catch { /* ok */ }
    }
  }, 60000);

  // ───────────────────────────────────────────────────────────────────────
  // Test 4 — multi-agent + multi-project partitioning
  // ───────────────────────────────────────────────────────────────────────
  test('Test 4: per-project partitioning produces separate Digests for coding vs sketcher', async () => {
    const fx = await makeFixture('test4');
    global.fetch = buildFetchMock();
    try {
      const date = '2026-06-04';
      const matrix = [];
      for (const agent of ['claude', 'copilot']) {
        for (const project of ['coding', 'sketcher']) {
          for (let i = 0; i < 3; i++) {
            matrix.push({ agent, project, i });
          }
        }
      }
      for (const cell of matrix) {
        await seedObservation(fx.store, {
          id: `obs-4-${cell.agent}-${cell.project}-${cell.i}`,
          summary: `Intent: ${cell.agent}/${cell.project} item ${cell.i}\nApproach: tested\nArtifacts: none\nResult: ok`,
          agent: cell.agent,
          project: cell.project,
          date,
        });
      }
      expect(matrix.length).toBe(12);

      const result = await fx.consolidator.consolidateDay(date);
      expect(result.observations).toBe(12);
      expect(result.digests).toBeGreaterThanOrEqual(2);  // at least one per project

      const digests = await fx.store.findByOntologyClass('Digest');
      const projects = new Set(digests.map(d => d.metadata?.project));
      expect(projects.has('coding')).toBe(true);
      expect(projects.has('sketcher')).toBe(true);

      // Spot-check that each project's Digest only carries its own
      // observation ids (no cross-project bleed).
      const codingDigests = digests.filter(d => d.metadata?.project === 'coding');
      for (const d of codingDigests) {
        for (const oid of d.metadata.observation_ids) {
          expect(oid.includes('coding')).toBe(true);
        }
      }
      const sketcherDigests = digests.filter(d => d.metadata?.project === 'sketcher');
      for (const d of sketcherDigests) {
        for (const oid of d.metadata.observation_ids) {
          expect(oid.includes('sketcher')).toBe(true);
        }
      }
    } finally {
      try { await fx.store.close(); } catch { /* ok */ }
      try { rmSync(fx.dir, { recursive: true, force: true }); } catch { /* ok */ }
    }
  }, 90000);

  // ───────────────────────────────────────────────────────────────────────
  // Test 5 — confidence decay round-trip
  // ───────────────────────────────────────────────────────────────────────
  test('Test 5: _decayConfidence stamps decayBreakdown on the Insight entity', async () => {
    const fx = await makeFixture('test5');
    try {
      // Seed an Insight that is "old enough" for the emergent-drag floor
      // to NOT fire (weeksOld < 13). decay should leave confidence near
      // base unless churn is detected — which it won't be in a tmpdir.
      const insightId = crypto.randomUUID();
      const ts = '2026-05-15T12:00:00Z';
      const row = {
        id: insightId,
        topic: 'Test decay topic',
        summary: '## Purpose\n\nTest decay round-trip.',
        confidence: 0.9,
        digest_ids: [],
        last_updated: ts,
        created_at: ts,
        metadata: { project: 'coding', baseConfidence: 0.9 },
        project: 'coding',
      };
      const entity = legacyInsightToEntity(row, 'test-seed-5', ts);
      await fx.store.putEntity(entity, { skipOntologyCheck: true });

      await fx.consolidator._decayConfidence();

      const insightsAfter = await fx.store.findByOntologyClass('Insight');
      expect(insightsAfter.length).toBe(1);
      const ins = insightsAfter[0];
      expect(ins.metadata?.decayBreakdown).toBeDefined();
      expect(typeof ins.metadata.decayBreakdown.baseConfidence).toBe('number');
      expect(typeof ins.metadata.decayBreakdown.finalConfidence).toBe('number');
      // Confidence floor: never below 0.3.
      const finalConf =
        typeof ins.metadata.confidence === 'number'
          ? ins.metadata.confidence
          : 0.9;
      expect(finalConf).toBeGreaterThanOrEqual(0.3);
      expect(finalConf).toBeLessThanOrEqual(0.9);
    } finally {
      try { await fx.store.close(); } catch { /* ok */ }
      try { rmSync(fx.dir, { recursive: true, force: true }); } catch { /* ok */ }
    }
  }, 30000);

  test('Test 5b: decay survives insights without last_updated, and writes only what changed', async () => {
    const fx = await makeFixture('test5b');
    try {
      const weeksAgo = (n) => new Date(Date.now() - n * 7 * 86400000).toISOString();
      const put = async (name, createdAt, metadata) => {
        const row = { id: crypto.randomUUID(), topic: name, summary: name, confidence: 0.9, digest_ids: [], last_updated: createdAt, created_at: createdAt, metadata: {}, project: 'coding' };
        const entity = legacyInsightToEntity(row, 'test-seed-5b', createdAt);
        const { last_updated: _l, createdAt: _c, ...rest } = entity.metadata;
        delete entity.validFrom;
        return fx.store.putEntity({ ...entity, createdAt, metadata: { ...rest, confidence: 0.9, baseConfidence: 0.9, ...metadata } }, { skipOntologyCheck: true });
      };
      // 40 weeks without churn: two quarters beyond the 13-week grace, 0.04 off.
      const undated = await put('no last_updated', weeksAgo(40), {});
      const camel = await put('lastUpdated', weeksAgo(40), { lastUpdated: weeksAgo(1) });
      const broken = await put('unreadable last_updated', weeksAgo(40), { last_updated: 'soon' });

      const before = JSON.stringify(await fx.store.getEntity(undated));
      const dry = await fx.consolidator._decayConfidence({ dryRun: true });
      expect(dry.changes.find((c) => c.id === undated).to).toBeCloseTo(0.86, 3);
      expect(JSON.stringify(await fx.store.getEntity(undated))).toBe(before);

      await fx.consolidator._decayConfidence();
      const conf = async (id) => (await fx.store.getEntity(id)).metadata.confidence;
      expect(await conf(undated)).toBeCloseTo(0.86, 3);
      expect(await conf(broken)).toBeCloseTo(0.86, 3);
      expect(await conf(camel)).toBe(0.9);

      const again = await fx.consolidator._decayConfidence();
      expect(again.changes).toEqual([]);
    } finally {
      try { await fx.store.close(); } catch { /* ok */ }
      try { rmSync(fx.dir, { recursive: true, force: true }); } catch { /* ok */ }
    }
  }, 30000);

  test('Test 5c: an insight with no date at all is left alone', async () => {
    const fx = await makeFixture('test5c');
    const entity = { id: 'no-date', name: 'n', ontologyClass: 'Insight', metadata: { confidence: 0.5 } };
    const writes = [];
    fx.consolidator._kmStore = { findByOntologyClass: async () => [entity], batch: async (ops) => writes.push(...ops), getEntity: async () => entity };
    try {
      expect(await fx.consolidator._decayConfidence()).toEqual({ scanned: 0, undated: 1, changes: [] });
      expect(writes).toEqual([]);
    } finally {
      try { await fx.store.close(); } catch { /* ok */ }
      try { rmSync(fx.dir, { recursive: true, force: true }); } catch { /* ok */ }
    }
  }, 30000);

  test('Test 5d: verifyInsights checks in its own process, writes verdicts in one batch and archives the long-stuck', async () => {
    const fx = await makeFixture('test5d');
    try {
      const day = 86400000;
      const put = (name, summary, metadata = {}) => fx.store.putEntity({
        name, entityType: 'Insight', ontologyClass: 'Insight', layer: 'pattern', description: summary,
        metadata: { project: 'coding', summary, ...metadata },
      }, { skipOntologyCheck: true });
      writeFileSync(path.join(fx.dir, 'real-file-for-verify.sh'), 'x');
      const obs = path.join(fx.dir, '.observations', 'observations.db');
      fx.consolidator.dbPath = obs;
      fx.consolidator._resolveProjectRoot = () => fx.dir;
      mkdirSync(path.join(fx.dir, 'lib', 'deep'), { recursive: true });
      writeFileSync(path.join(fx.dir, 'lib', 'deep', 'there.js'), 'x');
      const fresh = await put('fresh', 'Uses `lib/deep/there.js`.');
      const stuck = await put('stuck', 'Uses `lib/deep/gone-for-good.js`.', { codeVerification: { firstZeroAt: new Date(Date.now() - 40 * day).toISOString() } });
      const newlyZero = await put('newly zero', 'Uses `lib/deep/gone-too.js`.');

      let batches = 0;
      const batch = fx.store.batch.bind(fx.store);
      fx.store.batch = (ops) => { batches++; return batch(ops); };
      const res = await fx.consolidator.verifyInsights({ project: 'coding' });

      expect(res).toMatchObject({ scanned: 3, freshCount: 1, staleCount: 2, archivedCount: 1 });
      expect(batches).toBe(1);
      const meta = async (id) => (await fx.store.getEntity(id)).metadata;
      expect((await meta(fresh)).codeVerification.verificationRatio).toBe(1);
      expect((await meta(stuck)).archivedAt).toBeDefined();
      expect((await meta(newlyZero)).archivedAt).toBeUndefined();
      expect((await meta(newlyZero)).codeVerification.firstZeroAt).toBeTruthy();
    } finally {
      try { await fx.store.close(); } catch { /* ok */ }
      try { rmSync(fx.dir, { recursive: true, force: true }); } catch { /* ok */ }
    }
  }, 60000);

  test('Test 5e: an aborted verification ends its process and writes nothing', async () => {
    const { verifyInOwnProcess } = await import('../../src/live-logging/insight-verification.mjs');
    const abort = new AbortController();
    const run = verifyInOwnProcess({ dbPath: '/nonexistent/.observations/x.db', insights: [] }, { signal: abort.signal });
    abort.abort();
    await expect(run).rejects.toThrow('aborted');
  });

  // ───────────────────────────────────────────────────────────────────────
  // Test 6 — T-44-17-01 perf gate
  // ───────────────────────────────────────────────────────────────────────
  test('Test 6: T-44-17-01 perf gate — consolidateDay over 1000 pre-seeded obs completes within budget', async () => {
    const fx = await makeFixture('test6');
    global.fetch = buildFetchMock();
    try {
      // Spread 1000 observations across 7 days; consolidate only day 4
      // to measure the per-day scan cost (not the multi-day loop).
      const days = [
        '2026-05-29',
        '2026-05-30',
        '2026-05-31',
        '2026-06-01',
        '2026-06-02',
        '2026-06-03',
        '2026-06-04',
      ];
      const TARGET_DAY = '2026-06-01';
      const TOTAL = 1000;
      for (let i = 0; i < TOTAL; i++) {
        await seedObservation(fx.store, {
          id: 'obs-6-' + i,
          summary: 'Intent: perf seed ' + i + '\nApproach: tested\nArtifacts: none\nResult: ok',
          agent: 'claude',
          project: 'coding',
          date: days[i % days.length],
        });
      }
      // Sanity: the target day has ~143 obs.
      const targetCount = TOTAL / days.length;

      const t0 = Date.now();
      const result = await fx.consolidator.consolidateDay(TARGET_DAY);
      const elapsedMs = Date.now() - t0;
      // 1000 obs total / 7 days ~= 143 obs in the target day. The scan
      // is O(N_total) (in-memory filter), so ~1k entity iteration plus
      // the canned-LLM round-trip.
      expect(result.observations).toBeGreaterThanOrEqual(Math.floor(targetCount * 0.9));
      const budget = process.env.CI ? 2000 : 500;
      // Log the timing so the test output makes the perf reality visible.
      origStderrWrite(
        `[perf gate T-44-17-01] consolidateDay over 1k obs: ${elapsedMs}ms (budget: ${budget}ms; ${result.observations} obs digested)\n`
      );
      expect(elapsedMs).toBeLessThanOrEqual(budget);
    } finally {
      try { await fx.store.close(); } catch { /* ok */ }
      try { rmSync(fx.dir, { recursive: true, force: true }); } catch { /* ok */ }
    }
  }, 120000);
});
