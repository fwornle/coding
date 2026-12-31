#!/usr/bin/env node
/**
 * observations-api-server — Host-side HTTP gateway for the km-core knowledge store.
 *
 * Single-owner pattern (mirrors OKB/VKB): this process owns the on-disk km-core
 * GraphKMStore and the dashboard (in coding-services container) and any other
 * client reaches it via HTTP at host.docker.internal:12436. Plan 44-18 finalized
 * the km-core cutover: the legacy SQLite file at .observations/ is no longer
 * read or written by any production code path — see .planning/phases/
 * 44-rest-api-git-snapshots/44-18-AUDIT.md for the migration history.
 *
 * Phase 1 surface (read-only): mirrors system-health-dashboard/server.js handlers.
 *
 *   GET  /health
 *   GET  /ready
 *   GET  /api/observations             ?agent=&from=&to=&project=&q=&quality=&limit=&offset=
 *   GET  /api/observations/projects
 *   GET  /api/digests                  ?date=&from=&to=&q=&project=&limit=&offset=
 *   GET  /api/digests/projects
 *   GET  /api/insights                 ?topic=&q=&project=
 *   GET  /api/insights/projects
 *   GET  /api/projects
 *   GET  /api/consolidation/status
 */

import { summarisedHere } from '../lib/knowledge/summariser.mjs';
import express from 'express';
import { localOnly, listenLocal } from '../lib/network/local-only.mjs';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { repoHistoryDir } from '../lib/history/paths.cjs';
import { ObservationWriter, subscribeObservationWritten } from '../src/live-logging/ObservationWriter.js';
import { ObservationConsolidator } from '../src/live-logging/ObservationConsolidator.js';
import { RetrievalService } from '../src/retrieval/retrieval-service.js';
import { appendCapture } from '../src/retrieval/capture-store.js';
import { cacheDir, evalDir, workflowDir } from '../lib/paths/index.mjs';
import { digestRow, keepObservation, observationIdIndex, observationRow } from '../src/live-logging/history-rows.js';
import { ObservationExporter } from '../src/live-logging/ObservationExporter.js';
import { LslObservationResolver } from '../src/live-logging/LslObservationResolver.js';
// Plan 44-18 — the legacy SQLite handle is gone. ObservationPruner cut to
// km-core in Plan 44-18 Task 2 (no more direct SQLite reads). RetrievalService
// freshness-rerank cut to km-core in Plan 44-18 Task 3; KeywordSearch reads
// the live km-core store too (T8).
// Phase 35 plan 35-04 - pure merge helpers extracted into a sibling module so
// the Jest integration test can import them without dragging in RetrievalService
// and its TS dist deps.  Re-exported below for backwards-compatible discovery.

// config/teams/ read at runtime — the predefined team/project registry the
// unified viewer's Teams / Views rail groups by. Served at GET /api/teams.
import { loadRegistry } from '../lib/teams/registry.mjs';
import { HISTORY_CLASSES, kbLayout } from '../lib/kb/layout.mjs';
import { createIndexScheduler } from '../lib/kb/embed-index.mjs';
import { removeDeletedEntityPoints } from '../lib/kb/vector-cleanup.mjs';
import { recordEndpoint } from '../lib/kb/obs-api-endpoint.mjs';
import { parseTeams, projectsOfTeams, teamPredicate, projectOf, retrievalScope } from '../lib/teams/scope.mjs';
import { discoveredProjects } from '../lib/teams/discover.mjs';
import { createRequire as _createRequireT6 } from 'node:module';

const _teamsConfigT6 = _createRequireT6(import.meta.url)('../lib/teams/config.cjs');

// Phase 44 plan 07 — km-core canonical /api/v1 surface (root-barrel imports).
// The legacy versioned-prefix-removed orphan-draft mount + the orphan-draft
// router factory were REPLACED in this plan per CONTEXT R-4 hard cutover.
// createKmCoreRouter (Plan 44-06) is the canonical 15-endpoint factory and
// the observation-view reshapers (Plan 44-05) feed the typed views at
// /api/coding/{observations,digests,insights}.
import {
  GraphKMStore,
  createKmCoreRouter,
  insightToLegacy,
  defaultOntologyDir,
  SnapshotManager,
  mergeEntities,
  mintEntityId,
} from '@fwornle/km-core';
import { applyVocabularyMigration, loadKbTrees, planVocabularyMigration } from '../lib/kb/relation-vocabulary.mjs';
import { changesetsEnabled, createCurationGate as createKbCurationGate, evidenceCounter, labelledStore, similarityScorer } from '../lib/kb/curation.mjs';
import { changesetRetentionDays, pruneChangesets } from '../lib/kb/changeset-retention.mjs';
import { digestIdsOf, linkAllInsightsToDigests } from '../lib/kb/insight-lineage.mjs';
import { linkAllDigestsToObservations } from '../lib/kb/digest-lineage.mjs';
import { Router } from 'express';
// Phase 44 Plan 14 — shared Artifacts-patch mutator used by both
// `/patch-artifacts/recent` and `/patch-artifacts/historical`. Single
// source of truth for the regex + meta merge.
import { patchArtifactsInPlace, setArtifactsInPlace } from './lib/artifacts-patch-util.mjs';
import { relabelColdStore, pruneColdStore, validRelabelProject } from './lib/observation-relabel.mjs';
// Experiment API (27 endpoints) — re-homed here from vkb-server so retiring
// VKB does not take the Experiments feature with it. These handlers use the
// DEDICATED experiment database via openExperimentStore(), not the knowledge
// graph this process owns, so the two stores stay independent.
import { ExperimentApi } from '../lib/experiments/experiment-api.mjs';
import { runProjectUsageInWorker } from '../lib/usage/project-usage.mjs';
import UserHashGenerator from '../src/live-logging/user-hash-generator.js';
import { registerKgbenchRoutes } from '../lib/experiments/kgbench-routes.mjs';
import { auditGraph } from '../lib/knowledge/structural-anchors.mjs';
import { homeChangesetArtifacts } from '../lib/kb/graph-anchors.mjs';
import { registerClusterRoutes } from '../lib/cluster/cluster-routes.mjs';
import { registerHistoryRoutes } from '../lib/kb/history-routes.mjs';
import { loadFeatures } from '../lib/features/index.mjs';
// One derivation, two drivers — the CLI at scripts/enrich-entity-sources.mjs
// drives these same pure helpers over HTTP. Importing is side-effect-free: the
// script's main() is behind an argv guard.
import {
  buildEnrichmentPlan,
  readInsightDocIndex,
  mergeEnrichment,
} from './enrich-entity-sources.mjs';
import {
  doltConnection, graphExportsDir, observationExportDir, ensureDataHome, tokenUsageDb,
} from '../lib/paths/index.mjs';
import { resolveScope, isPlaceholderScope } from '../lib/scope/index.mjs';
import { createEventLoopWatch } from '../lib/runtime/event-loop-watch.mjs';

// One thread serves every route: a synchronous job that runs for seconds makes
// /health time out and the dashboard's proxy answer 502. This names what was
// running when the loop was blocked for 1 s or more (lib/runtime/event-loop-watch.mjs);
// the stats are on /health as `eventLoop`.
const _loopWatch = createEventLoopWatch({
  thresholdMs: Number(process.env.OBS_API_STALL_MS || 1000),
  log: (line) => process.stderr.write(`[obs-api] ${line}\n`),
});

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

// launchd hands this process no shell environment, so CODING_REPO — which
// several downstream modules read to locate the repo — arrives unset. The
// modules then fall back to the CONTAINER path (/coding), which does not
// exist on the host. GraphifyGraph.resolveGraphPath() resolved graph.json to
// a graph.json under /coding, so the first in-process
// wave-analysis run logged "graph.json not found" and CodeGraphAgent skipped
// indexing entirely: the run proceeded with no code graph at all and nothing
// failed loudly. REPO_ROOT is derived from this file's own location, so it is
// correct on host and in container alike.
// Only fill the gap — an explicitly exported CODING_REPO still wins.
if (!process.env.CODING_REPO) {
  process.env.CODING_REPO = REPO_ROOT;
}
// The code graph is in the data home; semantic-analysis runs in this process and asks for it here.
process.env.GRAPHIFY_OUT ||= path.join(cacheDir('graphify'), 'graphify-out');
const PORT = parseInt(process.env.OBSERVATIONS_API_PORT || '12436', 10);
// Heartbeat path stays under `.observations/` (a sibling of the now-archived
// SQLite file) — directory is preserved post-archive for consolidation
// heartbeat + config.json. Derived directly from REPO_ROOT now that the
// `DB_PATH` constant has been removed (Plan 44-18 Task 5 cleanup commit).
const HEARTBEAT_PATH = path.join(REPO_ROOT, '.observations', 'consolidation-heartbeat.json');

// Single writer that owns the SQLite file. All reads and writes go through
// this instance — eliminates concurrent openers across the Docker bind-mount
// boundary that previously caused WAL/SHM corruption.
let _writer = null;
let _writerInit = null; // pending init promise

// LSL observation resolver — runs IN-PROCESS on the single-owner km-core store
// (the standalone launchd job was retired: obs-api is the knowledge graph's
// single writer, so a separate resolver process must not write it). Cadence matches the old
// com.coding.lsl-resolver StartInterval (30 min).
let _lslResolver = null;
let _lslResolverInterval = null;
const LSL_RESOLVE_INTERVAL_MS = 30 * 60 * 1000;  // 30 minutes
const HARD_CAP_LSL = 50;  // rows per sweep (matches LslObservationResolver.HARD_CAP)

// Plan 44-18 Task 5 — the legacy SQLite file `.observations/observations.db`
// has been archived to `.observations/observations.db.archived.2026-06-05`.
// No production code path in this process opens that file anymore: the writer
// is km-core-native (Plan 44-13), the consolidator + insights re-synth are
// km-core-native (Plan 44-17), and pruner + retrieval freshness-rerank are
// km-core-native (Plan 44-18 Tasks 2-3). The `DB_PATH` constant was dropped
// from this file in the Task 5 cleanup commit; ObservationWriter and
// ObservationConsolidator are constructed without an explicit `dbPath` — their
// internal defaults resolve correctly from cwd=REPO_ROOT (launchd cwd, see
// `com.coding.obs-api.plist`) and the path string is only used by those
// classes to derive `projectRoot` for the redactor config lookup. Nothing in
// this process reads or writes the archived SQLite file.

async function ensureWriter() {
  // Phase 44 Plan 14 — readiness predicate switched from `_writer.db`
  // (SQLite handle truthiness, was the only authority before Plan 14)
  // to `_writer._kmStore` (km-core handle truthiness, the canonical
  // write path after Plan 12). Re-entry shares the in-flight init
  // promise so two simultaneous requests don't construct two writers.
  if (_writer && _writer._kmStore) return _writer;
  if (_writerInit) return _writerInit;
  _writerInit = (async () => {
    // Phase 44 Plan 12: share the km-core store between the writer and the
    // typed-view handlers. obs-api opens the store FIRST so the writer
    // doesn't lazy-init a second one (a second writer with its own cached
    // graph). Single source of truth — both
    // /api/coding/* reads and the live writer share one GraphKMStore
    // instance.
    const kmStore = await ensureKMStore();
    // Plan 44-18 Task 5 — `dbPath` arg omitted; ObservationWriter defaults to
    // `.observations/observations.db` (now archived) only to derive the
    // redactor's `projectRoot`. The file is never opened.
    const w = new ObservationWriter({ kmStore: writeStore(kmStore, { source: 'observation' }) });
    await w.init();
    _writer = w;
    return w;
  })();
  try {
    return await _writerInit;
  } finally {
    _writerInit = null;
  }
}

// Retrieval service runs in this process (Phase 5: container has zero
// access to the host data store). Qdrant is reachable via localhost:6333
// (port-mapped from coding-qdrant container).
let _retrieval = null;
function ensureRetrieval() {
  if (_retrieval) return _retrieval;
  if (!process.env.QDRANT_URL) {
    process.env.QDRANT_URL = 'http://localhost:6333';
  }
  // Retrieval reads km-core through `kmStoreGetter`: keyword search scans
  // the live store (so injection works with an empty or absent Qdrant),
  // Working Memory and the freshness rerank read entity metadata.
  _retrieval = new RetrievalService({
    kmStoreGetter: () => (_kmStoreReady ? _kmStore : null),
  });
  // Eager init warms fastembed; fire-and-forget so startup isn't blocked.
  _retrieval.initialize().catch((err) => {
    process.stderr.write(`[obs-api] retrieval init failed (lazy retry on first request): ${err.message}\n`);
  });
  return _retrieval;
}


/**
 * Run one LSL-resolution sweep on the shared km-core store. Best-effort: the
 * LLM proxy may be down (resolver swallows per-row proxy errors and reports
 * them in `failed`), so a sweep never throws into the timer. When any row was
 * updated, the cold-store export + staleness clock are refreshed so the
 * dashboard surfaces the rewritten summaries.
 */
async function runLslResolveSweep(opts = {}) {
  const kmStore = await ensureKMStore();
  if (!kmStore) return { candidates: 0, processed: 0, updated: 0, skipped: 0, failed: 0 };
  if (!_lslResolver) {
    _lslResolver = new LslObservationResolver({ kmStore: writeStore(kmStore, { source: 'observation', kind: 'update', rationale: 'LSL resolution' }), project: 'coding' });
  }
  const result = await _lslResolver.resolve(opts);
  if (result.updated > 0 || result.skipped > 0) {
    // Stamped/rewritten rows changed km-core — refresh the cold store + clock.
    scheduleExport();
    _stalenessCache.invalidate();
  }
  return result;
}

/**
 * Lazy-init the in-process LSL resolver sweep: run one
 * pass on boot (recovering whatever accumulated while obs-api was down), then
 * a 30-min interval. unref()'d so it never holds the event loop open.
 */
async function ensureLslResolver() {
  const kmStore = await ensureKMStore();
  if (!kmStore) return null;
  if (_lslResolverInterval) return _lslResolver;
  try {
    const r = await runLslResolveSweep({ limit: HARD_CAP_LSL });
    process.stderr.write(`[obs-api] initial LSL resolve: ${JSON.stringify(r)}\n`);
  } catch (err) {
    process.stderr.write(`[obs-api] initial LSL resolve failed: ${err.message}\n`);
  }
  _lslResolverInterval = setInterval(() => {
    _loopWatch.activity('LSL resolve sweep', () => runLslResolveSweep({ limit: HARD_CAP_LSL })).catch((err) => {
      process.stderr.write(`[obs-api] periodic LSL resolve failed: ${err.message}\n`);
    });
  }, LSL_RESOLVE_INTERVAL_MS);
  _lslResolverInterval.unref?.();
  return _lslResolver;
}

// 2026-06-12: km-core-backed ObservationExporter wiring. Plan 44-18 archived
// the legacy SQLite file but left the exporter pointed at it, so the cold
// store at .data/observation-export/ froze on Jun 5 and the dashboard's
// /api/coding/observations view fell ~7 days behind km-core. The fix is in
// ObservationExporter.js (now reads via `kmStore.graph`); this wires a
// debounced trigger on each successful write so the cold store stays fresh.
//
// Cadence: 30s debounce — coalesces bursts (e.g. a sweep flushing 40
// observations in 5 seconds runs the exporter exactly once instead of 40
// times). Errors are best-effort and logged; nothing in the write hot path
// is blocked.
let _exporter = null;
let _exportTimer = null;
const EXPORT_DEBOUNCE_MS = 30_000;
function ensureExporter() {
  if (_exporter) return _exporter;
  // Imported in-process (NO_AUTOSTART: the integration tests) the store is a
  // tmpdir fixture, but the export targets are the REAL data home and the real
  // repos' learning checkouts. 2026-10-14: one run of the legacy-endpoints
  // suite exported its 1005 fixture rows ("Intent: perf0", perf-agent) into
  // both. Only the running daemon exports.
  if (process.env.OBSERVATIONS_API_NO_AUTOSTART === '1') return null;
  if (!_kmStoreReady || !_kmStore) return null;
  _exporter = new ObservationExporter({ kmStore: _kmStore, exportDir: observationExportDir() });
  return _exporter;
}
function scheduleExport() {
  if (_exportTimer) return;
  _exportTimer = setTimeout(() => {
    _exportTimer = null;
    const exporter = ensureExporter();
    if (!exporter) return;
    try {
      _loopWatch.activity('kb export (exportAll)', () => exporter.exportAll());
    } catch (err) {
      process.stderr.write(`[obs-api] ObservationExporter.exportAll failed: ${err.message}\n`);
    }
  }, EXPORT_DEBOUNCE_MS);
  _exportTimer.unref?.();
}

// Phase 44 Plan 14: `getDb()` / `invalidateDb()` / `isCorruptionError()`
// REMOVED. Pre-Plan-14 these wrapped the SQLite handle for the legacy
// /api/observations + /api/digests + /api/insights + /api/projects +
// dashboard COUNT endpoints; all of those endpoints now route through
// km-core via `ensureKMStore()`. The two surviving consolidation handlers
// (/api/consolidation/run + /api/consolidation/status pipeline-stats
// path) construct their own ObservationConsolidator on-demand which
// opens its own SQLite handle — independent of the writer. The
// SQLite-corruption-recovery code paths (was: `if (isCorruptionError(err))
// invalidateDb()`) are obsolete because km-core failures surface as
// JS exceptions with completely different messages; the catch-all
// `res.status(500)` handler suffices.

// Reading the heartbeat doubles as crash-recovery: if the pid that wrote it
// is dead, or the file is older than 15× the 2s heartbeat interval (so the
// worker has clearly stopped bumping it), the heartbeat is stale and we
// actively clean it up. Otherwise the dashboard would render a perpetual
// "Consolidating..." after any obs-api crash or restart, blocking the user
// from triggering a fresh run.
const HEARTBEAT_STALE_MS = 30_000;

function readConsolidationHeartbeat() {
  try {
    if (!fs.existsSync(HEARTBEAT_PATH)) return null;
    const data = JSON.parse(fs.readFileSync(HEARTBEAT_PATH, 'utf8'));
    const now = Date.now();
    const last = new Date(data.lastHeartbeat || 0).getTime();
    const ageMs = now - last;
    const stderrAt = data.lastStderrAt ? new Date(data.lastStderrAt).getTime() : last;
    const stderrAgeMs = now - stderrAt;
    let alive = false;
    try { process.kill(data.pid, 0); alive = true; } catch { /* dead */ }

    // Stale-heartbeat recovery. Two failure modes the live writer can leave
    // behind: (1) the obs-api process that owned the run died (alive=false),
    // (2) the in-process worker is still in this process but stopped bumping
    // — usually because the consolidation thread is hung on a wedged LLM call
    // or DB lock. Either way, the dashboard should NOT keep showing
    // "Consolidating..." indefinitely. Clean up the file so a fresh run can
    // be triggered, and report inflight=null upstream.
    if (!alive || ageMs > HEARTBEAT_STALE_MS) {
      try { fs.unlinkSync(HEARTBEAT_PATH); } catch { /* may already be gone */ }
      process.stderr.write(
        `[obs-api] cleared stale consolidation heartbeat (pid=${data.pid}, alive=${alive}, ageMs=${ageMs})\n`
      );
      return null;
    }

    return {
      pid: data.pid,
      alive,
      startedAt: data.startedAt,
      lastHeartbeat: data.lastHeartbeat,
      ageMs,
      lastStderrAt: data.lastStderrAt,
      stderrAgeMs,
      lastMessage: data.lastMessage,
      args: data.args,
    };
  } catch {
    return null;
  }
}

// ── Consolidation runner state ─────────────────────────────────────────────
//
// The consolidator runs IN-PROCESS here (single-owner pattern). Plan 44-17
// cut its persistence path to km-core; before that it opened its own
// better-sqlite3 connection. The single-owner pattern survives the cutover:
// km-core's GraphKMStore is shared between writer + consolidator + retrieval
// via `ensureKMStore()` so all three see the same in-memory graph and
// Dolt-backed persistence.

let _consolidationPromise = null;
let _consolidationStartedAt = null;
// F1: async consolidation — POST /api/consolidation/run returns 202 immediately
// and the frontend polls /api/consolidation/status. We track the last completed
// run so the polling loop can detect "just finished" and surface the result.
let _lastConsolidationJobId = null;     // monotonic counter, surfaced in 202 + status
let _lastConsolidationResult = null;    // { digests, observations, days, ... } from runConsolidation
let _lastConsolidationError = null;     // { message } if last run threw
let _lastConsolidationFinishedAt = null; // ISO timestamp, set in the finally of runConsolidation
let _consolidationJobCounter = 0;       // bump on each new run start
let _consolidationArgs = null;

// Phase 44 Plan 14 fix: cache the pipeline-stats consolidator at module scope
// so the dashboard's polling of /api/consolidation/status (default ~10s)
// doesn't construct a fresh consolidator + open a fresh SQLite handle on
// every call. Per-request construction caused ~360 `[Consolidator] Database
// initialized` log lines/hour without any resource leak (handles were closed
// in finally), just noise. Deferred-to-44-15 scope is unchanged: the
// consolidator still owns its own SQLite handle; only the obs-api caching
// strategy moves.
let _pipelineStatsConsolidator = null;
let _pipelineStatsConsolidatorInit = null;
let _heartbeatInterval = null;
let _lastStderrLine = '';
let _lastStderrAt = null;
// Abort controller for any in-flight LLM HTTP call the consolidator makes.
// Aborted in shutdown() so the proxy can kill its spawned claude CLI children
// instead of leaving them orphaned past obs-api's exit.
let _consolidationAbort = null;
let _shuttingDown = false;

// ── Phase 44 Plan 14 (T-44-14-06) — staleness-timestamp cache ─────────────
//
// The three staleness timestamps (lastObservationAt/lastDigestAt/
// lastInsightAt) drive the dashboard's [📚] statusline badge and are
// polled at the same cadence as /api/consolidation/status (~5s). Without
// caching, each poll would O(N)-scan all entities of each class. The cache
// is per-process, 5s TTL, manually invalidated on writer publish so a
// fresh ETM observation surfaces within one poll cycle.
//
// Acceptance gate (T-44-14-06 mitigation): dashboard statusline stays
// GREEN through 100 consecutive /api/consolidation/status polls.
const STALENESS_TTL_MS = 5_000;
const _stalenessCache = {
  ts: 0,
  value: null,  // { lastObservationAt, lastDigestAt, lastInsightAt }
  invalidate() {
    this.ts = 0;
    this.value = null;
  },
  async get(store) {
    const now = Date.now();
    if (this.value && now - this.ts < STALENESS_TTL_MS) return this.value;
    const [lastObservationAt, lastDigestAt, lastInsightAt] = await Promise.all([
      store.lastModifiedByClass('Observation'),
      store.lastModifiedByClass('Digest'),
      store.lastModifiedByClass('Insight'),
    ]);
    this.value = { lastObservationAt, lastDigestAt, lastInsightAt };
    this.ts = now;
    return this.value;
  },
};

// Keep-alive threshold: how long real stderr can be silent before _bumpHeartbeat
// refreshes _lastStderrAt anyway. The consolidator's insight stage logs once
// per chunk start, then sleeps inside a single LLM call for 1-3 min — during
// which the dashboard's "stuck" rule (stderrAgeMs > 60s) would otherwise fire
// a false-positive red banner. A genuinely wedged JS event loop cannot fire
// this timer, so lastHeartbeat going stale is the real wedge signal (caught
// by the obs-api stale-heartbeat sweep — readConsolidationHeartbeat).
const STDERR_KEEPALIVE_MS = 30_000;

function _bumpHeartbeat() {
  if (!_consolidationStartedAt) return;
  try {
    const now = new Date();
    const lastReal = _lastStderrAt ? new Date(_lastStderrAt).getTime() : 0;
    if (now.getTime() - lastReal > STDERR_KEEPALIVE_MS) {
      _lastStderrAt = now.toISOString();
    }
    fs.mkdirSync(path.dirname(HEARTBEAT_PATH), { recursive: true });
    fs.writeFileSync(HEARTBEAT_PATH, JSON.stringify({
      pid: process.pid,
      startedAt: _consolidationStartedAt,
      lastHeartbeat: now.toISOString(),
      lastStderrAt: _lastStderrAt || _consolidationStartedAt,
      lastMessage: _lastStderrLine.slice(0, 240),
      args: _consolidationArgs || [],
    }));
  } catch { /* best-effort */ }
}

function _clearHeartbeat() {
  if (_heartbeatInterval) {
    clearInterval(_heartbeatInterval);
    _heartbeatInterval = null;
  }
  try { fs.unlinkSync(HEARTBEAT_PATH); } catch { /* may not exist */ }
}

/**
 * Run a consolidation pipeline. Coalesces concurrent triggers — if a run is
 * already in flight, returns the same promise so all callers see the same
 * outcome (matches the dashboard's prior _activeConsolidation semantics).
 *
 * @param {{ date?: string, includeToday?: boolean, insightsOnly?: boolean }} options
 */
function runConsolidation(options = {}) {
  if (_consolidationPromise) return _consolidationPromise;
  // The relation-vocabulary route refuses to start beside a consolidation; this
  // is the other half, so the coordinator's auto-trigger cannot start one beside
  // a running migration either.
  if (_vocabJob?.state === 'running') {
    return Promise.reject(new Error('relation-vocabulary migration in flight — consolidation deferred'));
  }

  const args = options.date
    ? ['--date', options.date]
    : options.insightsOnly
    ? ['--insights']
    : ['--include-today'];

  _consolidationStartedAt = new Date().toISOString();
  _consolidationArgs = args;
  _lastStderrLine = 'starting…';
  _lastStderrAt = _consolidationStartedAt;
  // F1: bump jobId on each new run start so the frontend can detect a fresh
  // completion (lastJobId increments + lastFinishedAt advances).
  _consolidationJobCounter += 1;
  _lastConsolidationJobId = _consolidationJobCounter;

  _bumpHeartbeat();
  _heartbeatInterval = setInterval(_bumpHeartbeat, 2000);
  _heartbeatInterval.unref?.();

  // Capture consolidator log output so the heartbeat reflects real activity.
  // The consolidator emits to process.stderr; tap it via a passthrough.
  const origStderrWrite = process.stderr.write.bind(process.stderr);
  let stderrTapped = true;
  process.stderr.write = (chunk, ...rest) => {
    try {
      const s = typeof chunk === 'string' ? chunk : chunk?.toString?.('utf8');
      if (s) {
        const line = s.trim().split('\n').filter(Boolean).pop();
        if (line) {
          _lastStderrLine = line;
          _lastStderrAt = new Date().toISOString();
        }
      }
    } catch { /* ignore */ }
    return origStderrWrite(chunk, ...rest);
  };

  _consolidationAbort = new AbortController();
  _consolidationPromise = (async () => {
    // Phase 44 Plan 17: consolidator is km-core-native. Share obs-api's
    // GraphKMStore instance so reads + writes go through the same store
    // the writer + typed-view handlers use (single-owner pattern from
    // ObservationWriter Plan 44-13).
    const kmStore = await ensureKMStore();
    // Plan 44-18 Task 5 — `dbPath` arg omitted; ObservationConsolidator
    // defaults to `.observations/observations.db` (now archived) only to
    // derive `projectRoot`. The file is never opened.
    const consolidator = new ObservationConsolidator({
      abortSignal: _consolidationAbort.signal,
      kmStore: writeStore(kmStore, { source: 'consolidation' }),
    });
    try {
      await consolidator.init();
      let result;
      if (options.insightsOnly) {
        result = await consolidator.synthesizeInsights();
      } else if (options.date) {
        result = await consolidator.consolidateDay(options.date);
      } else {
        result = await consolidator.run({ includeToday: options.includeToday !== false });
      }
      // F1: capture for /api/consolidation/status. Don't reset to null on the
      // next run start — the polling frontend reads lastFinishedAt to decide
      // "is this a NEW completion since I last looked?".
      _lastConsolidationResult = result;
      _lastConsolidationError = null;
      return { ok: true, ...result };
    } catch (err) {
      _lastConsolidationError = { message: err?.message || String(err) };
      _lastConsolidationResult = null;
      throw err;
    } finally {
      _lastConsolidationFinishedAt = new Date().toISOString();
      try { consolidator.close(); } catch { /* best-effort */ }
      if (stderrTapped) {
        process.stderr.write = origStderrWrite;
        stderrTapped = false;
      }
      _clearHeartbeat();
      _consolidationStartedAt = null;
      _consolidationArgs = null;
      _consolidationPromise = null;
      _consolidationAbort = null;
    }
  })();

  return _consolidationPromise;
}

// ── Insight compaction runner ──────────────────────────────────────────────
// Periodic corpus-wide compaction (cluster → MERGE / FACET / SEPARATE).
// Runs IN-PROCESS for the same reason the consolidator and the LSL resolver
// do: obs-api is the knowledge graph's SINGLE writer, so a standalone CLI must
// not write the store while obs-api runs. scripts/compact-insights.mjs used to build
// its own ObservationConsolidator with no kmStore and threw on every
// invocation ("km-core not configured"), which is why the corpus has never
// once been compacted. That script is now a thin client of this route.
let _compactionPromise = null;
let _compactionStartedAt = null;
let _compactionJobCounter = 0;
let _lastCompactionJobId = null;
let _lastCompactionResult = null;
let _lastCompactionError = null;
let _lastCompactionFinishedAt = null;

function runCompaction(options = {}) {
  if (_compactionPromise) return _compactionPromise;

  _compactionStartedAt = new Date().toISOString();
  _compactionJobCounter += 1;
  _lastCompactionJobId = _compactionJobCounter;

  _compactionPromise = (async () => {
    const kmStore = await ensureKMStore();
    const consolidator = new ObservationConsolidator({ kmStore: writeStore(kmStore, { source: 'consolidation' }) });
    try {
      await consolidator.init();
      const result = await consolidator.compactInsights({
        project: options.project || 'coding',
        dryRun: options.dryRun !== false,
        clustersOnly: !!options.clustersOnly,
        ...(Number(options.maxClusterSize) > 0
          ? { maxClusterSize: Number(options.maxClusterSize) }
          : {}),
      });
      _lastCompactionResult = result;
      _lastCompactionError = null;
      return { ok: true, ...result };
    } catch (err) {
      _lastCompactionError = { message: err?.message || String(err) };
      _lastCompactionResult = null;
      throw err;
    } finally {
      _lastCompactionFinishedAt = new Date().toISOString();
      try { consolidator.close(); } catch { /* best-effort */ }
      _compactionStartedAt = null;
      _compactionPromise = null;
    }
  })();

  return _compactionPromise;
}

// ── Parent-description synthesis runner (stage 5) ──────────────────────────
// Gives every hierarchy parent a description synthesised FROM ITS CHILDREN,
// replacing wave-controller's `observations[0]` verbatim copy. In-process for
// the same reason as the consolidator and compaction: obs-api is the
// knowledge graph's single writer.
let _parentSynthPromise = null;
let _parentSynthStartedAt = null;
let _parentSynthJobCounter = 0;
let _lastParentSynthJobId = null;
let _lastParentSynthResult = null;
let _lastParentSynthError = null;
let _lastParentSynthFinishedAt = null;

function runParentSynthesis(options = {}) {
  if (_parentSynthPromise) return _parentSynthPromise;

  _parentSynthStartedAt = new Date().toISOString();
  _parentSynthJobCounter += 1;
  _lastParentSynthJobId = _parentSynthJobCounter;

  _parentSynthPromise = (async () => {
    const kmStore = await ensureKMStore();
    const consolidator = new ObservationConsolidator({ kmStore: writeStore(kmStore, { source: 'consolidation' }) });
    try {
      await consolidator.init();
      const result = await consolidator.synthesizeParentDescriptions({
        dryRun: options.dryRun !== false,          // opt IN to writes, like compaction
        onlyDirty: !!options.onlyDirty,
        ...(Number(options.limit) > 0 ? { limit: Number(options.limit) } : {}),
        ...(Array.isArray(options.classes) && options.classes.length ? { classes: options.classes } : {}),
      });
      _lastParentSynthResult = result;
      _lastParentSynthError = null;
      return { ok: true, ...result };
    } catch (err) {
      _lastParentSynthError = { message: err?.message || String(err) };
      _lastParentSynthResult = null;
      throw err;
    } finally {
      _lastParentSynthFinishedAt = new Date().toISOString();
      try { consolidator.close(); } catch { /* best-effort */ }
      _parentSynthStartedAt = null;
      _parentSynthPromise = null;
    }
  })();

  return _parentSynthPromise;
}

// ── Source-enrichment runner ────────────────────────────────────────────────
//
// Fills `metadata.sourceRefs[]` and `metadata.occurrences[]` — two arrays the
// unified viewer reads in five places and that NO writer has ever populated
// (0 of 2795 rows on 2026-09-27). See scripts/enrich-entity-sources.mjs for
// where the values come from and why each derivation is deterministic.
//
// IN-PROCESS, not a spawned child: this process is the knowledge graph's
// single writer. A child would be a second writer. Same reason
// the consolidator, compaction, roll-up and parent-synthesis runners all live
// here.
//
// The PLAN is pure and shared with the CLI; only the WRITE seam differs —
// `mergeAttributes` here, an HTTP PUT there.
const INSIGHTS_DOC_DIR = path.join(REPO_ROOT, 'knowledge-management', 'insights');

/**
 * Read the graph into the wire-ish shapes the pure planner expects.
 *
 * Walks Graphology directly (as composeViewerStats does) rather than paging the
 * REST surface: this process IS the store, and a self-HTTP round trip of 2.8k
 * entities + 19k relations to reach data already in memory would be absurd.
 *
 * ⚠ SUPERSEDED ROWS ARE EXCLUDED, and must be. The raw graph holds retired
 * history that `store.iterate()` / `findByOntologyClass()` — and therefore
 * `GET /api/v1/entities`, and therefore the viewer — filter out by
 * `validUntil <= now` (GraphKMStore.isActive, Phase 39 D-34). Walking the graph
 * without that filter made this route see 3011 entities where the CLI saw 2799
 * and plan 1242 enrichments against the CLI's 1033: the two drivers of the same
 * derivation would have written different row sets, and 209 of the difference
 * were retired rows no consumer can render. Predicate duplicated here rather
 * than imported because it is private to the store.
 */
function isActiveForEnrichment(entity, nowMs) {
  if (entity.validUntil === undefined || entity.validUntil === null) return true;
  return new Date(entity.validUntil).getTime() > nowMs;
}

function readGraphForEnrichment(store) {
  const graph = store.graph;
  const entities = [];
  const relations = [];
  const nowMs = Date.now();
  graph.forEachNode((id, attrs) => {
    if (!isActiveForEnrichment(attrs, nowMs)) return;
    entities.push({ ...attrs, id });
  });
  graph.forEachEdge((key, attrs, source, target) => {
    relations.push({ key, source, target, attributes: attrs });
  });
  return { entities, relations };
}

/** Compute the plan without touching anything. Cheap — pure, in-memory. */
async function previewSourceEnrichment(options = {}) {
  const store = await ensureKMStore();
  const { entities, relations } = readGraphForEnrichment(store);
  const docIndex = readInsightDocIndex(INSIGHTS_DOC_DIR);
  const { planned, counts } = buildEnrichmentPlan({
    entities,
    relations,
    docIndex,
    only: options.only || 'both',
    force: !!options.force,
  });
  return { planned, counts, docCount: docIndex.size, entityCount: entities.length };
}

let _enrichPromise = null;
let _enrichStartedAt = null;
let _enrichJobCounter = 0;
let _lastEnrichJobId = null;
let _lastEnrichResult = null;
let _lastEnrichError = null;
let _lastEnrichFinishedAt = null;
let _enrichProgress = null;

function runSourceEnrichment(options = {}) {
  if (_enrichPromise) return _enrichPromise;

  _enrichStartedAt = new Date().toISOString();
  _enrichJobCounter += 1;
  _lastEnrichJobId = _enrichJobCounter;
  // dryRun UNLESS the caller explicitly says false — the CLI convention every
  // other write route here follows, and the thing that keeps a stray click out
  // of the store.
  const dryRun = options.dryRun !== false;

  _enrichPromise = (async () => {
    try {
      const { planned, counts, docCount, entityCount } = await previewSourceEnrichment(options);
      _enrichProgress = { done: 0, total: planned.length, dryRun };

      if (dryRun) {
        const result = {
          dryRun: true, written: 0, planned: planned.length,
          counts, docCount, entityCount, failures: [],
        };
        _lastEnrichResult = result;
        _lastEnrichError = null;
        return { ok: true, ...result };
      }

      const store = await ensureWriteStore({ source: 'migration', kind: 'update', rationale: 'source enrichment' });
      let written = 0;
      const failures = [];
      for (const item of planned) {
        const metadata = mergeEnrichment(item.entity.metadata, item);
        try {
          await store.mergeAttributes(item.entity.id, {
            metadata,
            updatedAt: new Date().toISOString(),
          });
          written++;
        } catch (err) {
          failures.push({
            id: item.entity.id,
            name: item.entity.name,
            error: err?.message || String(err),
          });
        }
        _enrichProgress = { done: written, total: planned.length, dryRun };
      }

      const result = {
        dryRun: false, written, planned: planned.length,
        counts, docCount, entityCount,
        failures: failures.slice(0, 20),
        failureCount: failures.length,
      };
      _lastEnrichResult = result;
      _lastEnrichError = null;
      return { ok: true, ...result };
    } catch (err) {
      _lastEnrichError = { message: err?.message || String(err) };
      _lastEnrichResult = null;
      throw err;
    } finally {
      _lastEnrichFinishedAt = new Date().toISOString();
      _enrichStartedAt = null;
      _enrichPromise = null;
      _enrichProgress = null;
    }
  })();

  return _enrichPromise;
}

// The SCHEDULED pass is dirty-only and capped.
//
// Dirty-only is what makes it affordable: a full pass is 338 calls / 3.3M
// tokens, while only ~22 parents have a changed child on a normal day. It is
// also self-gating for AFK — parents go dirty because consolidation wrote
// insights, so an idle machine produces no dirty parents and therefore no LLM
// calls, without needing the coordinator's HID check in here.
//
// The cap exists for exactly one case: the FIRST tick after deploy, when no
// parent has `rolledUpAt` and all 282 are dirty at once. Without it that lands
// as a 338-call burst at whatever hour the interval happens to fire. Run the
// one-off backfill deliberately instead; the schedule then only sees the delta.
const PARENT_SYNTH_INTERVAL_MS = Number(process.env.PARENT_SYNTH_INTERVAL_MS || 6 * 60 * 60 * 1000);
const PARENT_SYNTH_MAX_PER_TICK = Number(process.env.PARENT_SYNTH_MAX_PER_TICK || 25);
const PARENT_SYNTH_ENABLED = process.env.PARENT_SYNTH_SCHEDULED !== 'off';
let _parentSynthInterval = null;

function scheduleParentSynthesis() {
  if (_parentSynthInterval || !PARENT_SYNTH_ENABLED) return;
  const tick = async () => {
    // Never contend with a pass that is also writing Insight/parent rows.
    if (_shuttingDown || _consolidationPromise || _compactionPromise || _rollUpPromise) return;
    try {
      const r = await _loopWatch.activity('parent synthesis', () => runParentSynthesis({
        dryRun: false, onlyDirty: true, limit: PARENT_SYNTH_MAX_PER_TICK,
      }));
      if (r.selected > 0) {
        process.stderr.write(`[obs-api] scheduled parent synthesis: ${JSON.stringify(r)}\n`);
      }
    } catch (err) {
      process.stderr.write(`[obs-api] scheduled parent synthesis failed: ${err.message}\n`);
    }
  };
  _parentSynthInterval = setInterval(() => { tick().catch(() => {}); }, PARENT_SYNTH_INTERVAL_MS);
  _parentSynthInterval.unref?.();
  process.stderr.write(
    `[obs-api] parent synthesis scheduled every ${Math.round(PARENT_SYNTH_INTERVAL_MS / 60000)}min, ` +
      `max ${PARENT_SYNTH_MAX_PER_TICK} parents/tick\n`,
  );
}

// ── Changeset retention ────────────────────────────────────────────────────
//
// Finished changesets are pruned after KM_CHANGESET_RETENTION_DAYS (default 7;
// 0/off disables the schedule, the route still works). First run 10 minutes
// after the store opens, so startup's own writes settle; then every 6 hours.
// Idempotent, so a restart only moves the next run.
const CHANGESET_PRUNE_INTERVAL_MS = Number(process.env.CHANGESET_PRUNE_INTERVAL_MS || 6 * 60 * 60 * 1000);
const CHANGESET_PRUNE_FIRST_MS = 10 * 60 * 1000;
let _changesetPruneTimer = null;
let _changesetPrunePromise = null;

async function runChangesetPrune({ days, dryRun = false }) {
  _changesetPrunePromise = pruneChangesets(_curationGate, { days, dryRun });
  try {
    const r = await _changesetPrunePromise;
    if (r.removed || dryRun) {
      process.stderr.write(`[obs-api] changeset prune${dryRun ? ' (dry run)' : ''}: ${r.removed} older than ${r.days}d (${r.statuses.join('/')}) in ${r.ms}ms\n`);
    }
    return r;
  } finally {
    _changesetPrunePromise = null;
  }
}

function scheduleChangesetPrune() {
  const days = changesetRetentionDays();
  if (_changesetPruneTimer || !days || !_curationGate) return;
  const tick = async () => {
    if (_shuttingDown || _changesetPrunePromise || _compactionPromise) return;
    try {
      await _loopWatch.activity('changeset prune', () => runChangesetPrune({ days }));
    } catch (err) {
      process.stderr.write(`[obs-api] scheduled changeset prune failed: ${err.message}\n`);
    }
  };
  _changesetPruneTimer = setTimeout(() => {
    tick().catch(() => {});
    _changesetPruneTimer = setInterval(() => { tick().catch(() => {}); }, CHANGESET_PRUNE_INTERVAL_MS);
    _changesetPruneTimer.unref?.();
  }, CHANGESET_PRUNE_FIRST_MS);
  _changesetPruneTimer.unref?.();
  process.stderr.write(`[obs-api] changeset prune scheduled: keep ${days}d, every ${Math.round(CHANGESET_PRUNE_INTERVAL_MS / 3600000)}h\n`);
}

// ── Insight roll-up runner ─────────────────────────────────────────────────
// Hierarchical abstraction: many granular Detail insights -> few
// SubComponent-level insights, children archived (reversible), never deleted.
// In-process for the same single-owner reason as consolidation + compaction.
let _rollUpPromise = null;
let _rollUpStartedAt = null;
let _rollUpJobCounter = 0;
let _lastRollUpJobId = null;
let _lastRollUpResult = null;
let _lastRollUpError = null;
let _lastRollUpFinishedAt = null;

function runRollUp(options = {}) {
  if (_rollUpPromise) return _rollUpPromise;
  _rollUpStartedAt = new Date().toISOString();
  _rollUpJobCounter += 1;
  _lastRollUpJobId = _rollUpJobCounter;

  _rollUpPromise = (async () => {
    const kmStore = await ensureKMStore();
    const consolidator = new ObservationConsolidator({ kmStore: writeStore(kmStore, { source: 'consolidation' }) });
    try {
      await consolidator.init();
      const result = await consolidator.rollUpInsights({
        project: options.project || 'coding',
        ...(options.sourceClass ? { sourceClass: String(options.sourceClass) } : {}),
        dryRun: options.dryRun !== false,
        planOnly: !!options.planOnly,
        ...(options.strategy ? { strategy: String(options.strategy) } : {}),
        ...(Number(options.chunkSize) > 0 ? { chunkSize: Number(options.chunkSize) } : {}),
        ...(Number(options.maxGroups) > 0 ? { maxGroups: Number(options.maxGroups) } : {}),
        ...(Number(options.minGroupSize) > 0 ? { minGroupSize: Number(options.minGroupSize) } : {}),
        ...(Number(options.maxGroupSize) > 0 ? { maxGroupSize: Number(options.maxGroupSize) } : {}),
      });
      _lastRollUpResult = result;
      _lastRollUpError = null;
      return { ok: true, ...result };
    } catch (err) {
      _lastRollUpError = { message: err?.message || String(err) };
      _lastRollUpResult = null;
      throw err;
    } finally {
      _lastRollUpFinishedAt = new Date().toISOString();
      try { consolidator.close(); } catch { /* best-effort */ }
      _rollUpStartedAt = null;
      _rollUpPromise = null;
    }
  })();
  return _rollUpPromise;
}

const app = express();
_loopWatch.start();
app.use(_loopWatch.track());
// Host + Origin allow-lists instead of wildcard CORS (lib/network/local-only.mjs).
app.use(localOnly());
app.use(express.json({ limit: '1mb' }));

app.get('/health', (_req, res) => {
  // Phase 44 Plan 14 — readiness switched from `_writer.db` (SQLite
  // handle) to `_writer._kmStore` (km-core handle, canonical write path).
  // Plan 44-18 Task 5 — `dbPath` + `dbExists` fields dropped: the legacy
  // SQLite file has been archived to `.observations/observations.db.archived.2026-06-05`
  // and is no longer the runtime store. Health now reports km-core readiness
  // only. The dashboard's health view consumes `status`/`role`.
  res.json({
    status: _writer && _writer._kmStore ? 'ok' : 'starting',
    port: PORT,
    role: 'single-owner-rw',
    eventLoop: _loopWatch.stats(),
    // stage 'warm' = serving, older history still loading in the background.
    hydration: _kmStore ? _kmStore.hydration : null,
  });
});

app.get('/ready', (_req, res) => {
  // Phase 44 Plan 14 — same readiness predicate as /health.
  if (!_writer || !_writer._kmStore) return res.status(503).json({ ready: false });
  res.json({ ready: true });
});

/**
 * POST /api/observations/messages — process a chunk of raw messages.
 * Body: { messages: [...], metadata: {...} }
 * Forwards to ObservationWriter.processMessages (LLM summarize + insert).
 */
app.post('/api/observations/messages', async (req, res) => {
  try {
    const { messages, metadata } = req.body || {};
    if (!Array.isArray(messages)) {
      return res.status(400).json({ error: 'messages must be an array' });
    }
    const writer = await ensureWriter();
    const result = await writer.processMessages(messages, metadata || {});
    // Phase 44 Plan 14: a fresh write invalidates the staleness cache so
    // the next /api/consolidation/status poll surfaces the new
    // lastObservationAt within ~5s (T-44-14-06 SLA).
    _stalenessCache.invalidate();
    res.json(result);
  } catch (err) {
    process.stderr.write(`[obs-api] /observations/messages error: ${err.message}\n`);
    res.status(500).json({ error: err.message || 'Failed to process messages' });
  }
});

/**
 * POST /api/observations/patch-artifacts/recent — backfill artifacts on
 * recent observations whose summary still says "Artifacts: none".
 * Body: { agent: string, modifiedFiles: string[] }
 *
 * Phase 44 Plan 14 — cut over from SQLite SELECT+UPDATE to km-core
 * findByOntologyClass + per-entity predicate + putEntity replay. Scope
 * is `agent === req.body.agent && properties.summary matches "Artifacts:
 * none" && properties.createdAt > fourHoursAgoISO`, sorted DESC by
 * createdAt, limited to 10. Shared `patchArtifactsInPlace` from
 * scripts/lib/artifacts-patch-util.mjs handles the mutation; the entity
 * is replayed via `kmStore.putEntity(mutated, { skipOntologyCheck: true })`
 * which preserves id + legacyId + createdAt + provenance verbatim
 * (trusted-path bulk semantics).
 */
app.post('/api/observations/patch-artifacts/recent', async (req, res) => {
  try {
    const { agent, modifiedFiles, turnKey, sessionId } = req.body || {};
    if (!agent || !Array.isArray(modifiedFiles) || modifiedFiles.length === 0) {
      return res.status(400).json({ error: 'agent and non-empty modifiedFiles required' });
    }
    // A file list belongs to ONE turn. Unscoped, this route wrote the same list
    // into every "none" row of the agent in 4h, across projects and sessions:
    // one list ("edited README.md, edited harvest.csv, …") sat on 11 unrelated
    // rows. Now the caller names the turn (turnKey), or at least its session.
    if (!turnKey && !sessionId) {
      return res.status(400).json({ error: 'turnKey or sessionId required — a file list is patched onto its own turn only' });
    }
    const store = await ensureWriteStore({ source: 'observation', kind: 'update', rationale: 'patch artifacts (recent)' });
    if (!store) return res.status(503).json({ error: 'Knowledge graph store not ready' });
    // Callers send ABSOLUTE tool-call paths; the account name must not reach
    // the summary or metadata.modifiedFiles (fails closed, see redactFiles).
    const files = (await ensureWriter()).redactFiles(modifiedFiles);

    const fourHoursAgoISO = new Date(Date.now() - 4 * 60 * 60 * 1000).toISOString();
    const candidates = await store.findByOntologyClass('Observation');
    const filtered = candidates.filter((e) => {
      if ((e.metadata?.agent ?? null) !== agent) return false;
      if (turnKey ? e.metadata?.turnKey !== turnKey : (e.metadata?.sessionId ?? e.metadata?.session_id ?? null) !== sessionId) return false;
      const summary = typeof e.metadata?.summary === 'string'
        ? e.metadata.summary
        : (typeof e.description === 'string' ? e.description : '');
      if (!/Artifacts:\s*none/i.test(summary)) return false;
      const createdAt = typeof e.createdAt === 'string' ? e.createdAt : '';
      return createdAt > fourHoursAgoISO;
    });
    // ORDER BY created_at DESC LIMIT 10 — preserve the legacy contract.
    filtered.sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? ''));
    const targets = filtered.slice(0, 10);

    let patched = 0;
    for (const entity of targets) {
      if (patchArtifactsInPlace(entity, files)) {
        await store.putEntity(entity, { skipOntologyCheck: true });
        patched += 1;
      }
    }
    // Writer publish would invalidate the staleness cache; this is a
    // backfill (not a new write) so we explicitly bump too — the
    // dashboard staleness clock should reflect the patch.
    _stalenessCache.invalidate();
    // The dashboard's list reads the cold export, not this store: without an
    // export a patched row kept showing its old Artifacts line there until some
    // unrelated observation write happened to trigger one.
    if (patched > 0) scheduleExport();
    res.json({ patched });
  } catch (err) {
    process.stderr.write(`[obs-api] /patch-artifacts/recent error: ${err.message}\n`);
    res.status(500).json({ error: err.message || 'Failed to patch recent artifacts' });
  }
});

/**
 * POST /api/observations/reobserve — re-summarise ONE existing observation in
 * place from the messages of its whole turn (scripts/reobserve-misobserved-turns.mjs).
 * Body: { id, messages: [...], metadata: {...} }
 * The row keeps its id, createdAt and digest references; see
 * ObservationWriter.reobserveInPlace.
 */
app.post('/api/observations/reobserve', async (req, res) => {
  try {
    const { id, messages, metadata } = req.body || {};
    if (!id || !Array.isArray(messages) || messages.length < 2) {
      return res.status(400).json({ error: 'id and messages[] (user + assistant) required' });
    }
    const store = await ensureWriteStore({ source: 'observation', kind: 'update', rationale: 'reobserve' });
    if (!store) return res.status(503).json({ error: 'Knowledge graph store not ready' });
    const entity = (await store.findByOntologyClass('Observation'))
      .find((e) => String(e?.id) === String(id) || String(e?.metadata?.legacyId || '') === String(id));
    if (!entity) return res.status(404).json({ error: `no observation ${id}` });
    const writer = await ensureWriter();
    const result = await writer.reobserveInPlace(entity, messages, metadata || {});
    if (result.updated) {
      _stalenessCache.invalidate();
      scheduleExport();
    }
    res.json(result);
  } catch (err) {
    process.stderr.write(`[obs-api] /observations/reobserve error: ${err.message}\n`);
    res.status(500).json({ error: err.message || 'Failed to re-observe' });
  }
});

/**
 * POST /api/observations/patch-artifacts/by-id — set the artifacts of NAMED
 * observations, each with its own file list.
 * Body: { updates: [{ id, modifiedFiles }], dryRun?: boolean }
 *
 * The two endpoints around this one cannot do a re-extraction backfill, and the
 * reason is worth stating because it is not obvious:
 *
 *   /recent     applies ONE file list to every matching row in a 4h window —
 *               right for "the turn just edited these", wrong for a sweep,
 *               where each row's files are its own.
 *   /historical repairs rows whose metadata ALREADY holds modifiedFiles but
 *               whose summary still says "Artifacts: none" — a summary/metadata
 *               desync. It is a no-op when the metadata is empty too, which is
 *               exactly the case when the EXTRACTOR was what missed the files.
 *
 * So a tool that re-derives artifacts from transcripts needs to name a row and
 * hand it that row's own list. It reuses the same `patchArtifactsInPlace` and
 * the same `putEntity(…, { skipOntologyCheck: true })` replay as the other two,
 * so id, legacyId, createdAt and provenance survive verbatim; only the summary
 * line and `metadata.modifiedFiles` (set-union, idempotent) change.
 *
 * `dryRun` reports what WOULD change and writes nothing.
 */
app.post('/api/observations/patch-artifacts/by-id', async (req, res) => {
  try {
    // `replace`: set each row's Artifacts to exactly its list ("none" when
    // empty) — for a re-derivation that is authoritative, including undoing a
    // wrong list. Without it, only "Artifacts: none" rows are filled.
    const { updates, dryRun, replace } = req.body || {};
    if (!Array.isArray(updates) || updates.length === 0) {
      return res.status(400).json({ error: 'non-empty updates[] required' });
    }
    const store = await ensureWriteStore({ source: 'observation', kind: 'update', rationale: 'patch artifacts (by id)' });
    if (!store) return res.status(503).json({ error: 'Knowledge graph store not ready' });

    const writer = await ensureWriter(); // redactFiles: no account name in stored paths

    const byId = new Map();
    for (const e of await store.findByOntologyClass('Observation')) {
      if (e?.id) byId.set(String(e.id), e);
      const legacy = e?.metadata?.legacyId;
      if (legacy) byId.set(String(legacy), e);
    }

    let patched = 0;
    const missing = [];
    for (const u of updates) {
      const entity = byId.get(String(u?.id ?? ''));
      if (!entity) { missing.push(u?.id ?? null); continue; }
      const files = writer.redactFiles(Array.isArray(u.modifiedFiles) ? u.modifiedFiles.filter(Boolean) : []);
      if (replace) {
        // Mutate a copy for a dry run, so it reports exactly what would change.
        const target = dryRun ? JSON.parse(JSON.stringify(entity)) : entity;
        if (setArtifactsInPlace(target, files)) {
          if (!dryRun) await store.putEntity(entity, { skipOntologyCheck: true });
          patched += 1;
        }
        continue;
      }
      if (files.length === 0) continue;
      if (dryRun) {
        // Same predicate patchArtifactsInPlace applies, without mutating.
        const summary = typeof entity.metadata?.summary === 'string'
          ? entity.metadata.summary
          : (typeof entity.description === 'string' ? entity.description : '');
        if (/Artifacts:\s*none/i.test(summary)) patched += 1;
        continue;
      }
      if (patchArtifactsInPlace(entity, files)) {
        await store.putEntity(entity, { skipOntologyCheck: true });
        patched += 1;
      }
    }
    if (!dryRun) _stalenessCache.invalidate();
    // The dashboard reads the cold export — refresh it (see /recent above).
    if (!dryRun && patched > 0) scheduleExport();
    res.json({ patched, requested: updates.length, missing: missing.length, dryRun: !!dryRun });
  } catch (err) {
    process.stderr.write(`[obs-api] /patch-artifacts/by-id error: ${err.message}\n`);
    res.status(500).json({ error: err.message || 'Failed to patch artifacts by id' });
  }
});

/**
 * POST /api/observations/patch-artifacts/historical — one-time pass over
 * up to 500 historical rows: if metadata has modifiedFiles but summary
 * still says "Artifacts: none", fix the summary in place.
 *
 * Phase 44 Plan 14 — cut over from SQLite SELECT+UPDATE to km-core
 * findByOntologyClass + per-entity predicate + per-entity
 * patchArtifactsInPlace + putEntity replay. Each entity's
 * `metadata.modifiedFiles` is the source of truth for the patched files;
 * empty/missing modifiedFiles short-circuits per-entity (the util
 * returns false). T-44-14-02 mitigation: limit 500 + per-entity work
 * bounded; full historical scan completes well within the 2s budget on
 * this machine at the current ~4k-observation scale.
 */
app.post('/api/observations/patch-artifacts/historical', async (_req, res) => {
  try {
    const store = await ensureWriteStore({ source: 'observation', kind: 'update', rationale: 'patch artifacts (historical)' });
    if (!store) return res.status(503).json({ error: 'Knowledge graph store not ready' });

    const candidates = await store.findByOntologyClass('Observation');
    const filtered = candidates.filter((e) => {
      const summary = typeof e.metadata?.summary === 'string'
        ? e.metadata.summary
        : (typeof e.description === 'string' ? e.description : '');
      if (!/Artifacts:\s*none/i.test(summary)) return false;
      const mf = e.metadata?.modifiedFiles;
      return Array.isArray(mf) && mf.length > 0;
    });
    filtered.sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? ''));
    const targets = filtered.slice(0, 500);
    const writer = await ensureWriter(); // redactFiles: no account name in stored paths

    let patched = 0;
    for (const entity of targets) {
      const mf = writer.redactFiles(Array.isArray(entity.metadata?.modifiedFiles)
        ? entity.metadata.modifiedFiles
        : []);
      if (patchArtifactsInPlace(entity, mf)) {
        await store.putEntity(entity, { skipOntologyCheck: true });
        patched += 1;
      }
    }
    _stalenessCache.invalidate();
    if (patched > 0) scheduleExport(); // the dashboard reads the cold export
    res.json({ patched, scanned: targets.length });
  } catch (err) {
    process.stderr.write(`[obs-api] /patch-artifacts/historical error: ${err.message}\n`);
    res.status(500).json({ error: err.message || 'Failed to patch historical artifacts' });
  }
});

/**
 * POST /api/observations/resolve-lsl — manually trigger one LSL-resolution
 * sweep on the shared km-core store (the periodic sweep runs every 30 min;
 * this is for ops + the `scripts/resolve-observations-from-lsl.mjs` CLI).
 *
 * Body (all optional): { mode, since, onlyId, limit, force, dryRun }.
 * Returns the sweep stats { candidates, processed, updated, skipped, failed }.
 */
app.post('/api/observations/resolve-lsl', async (req, res) => {
  try {
    const store = await ensureKMStore();
    if (!store) return res.status(503).json({ error: 'Knowledge graph store not ready' });
    const { mode, since, onlyId, limit, force, dryRun } = req.body || {};
    const result = await runLslResolveSweep({
      mode: mode || 'all',
      since: since || null,
      onlyId: onlyId || null,
      limit: Number.isFinite(limit) ? limit : HARD_CAP_LSL,
      force: force === true,
      dryRun: dryRun === true,
    });
    res.json(result);
  } catch (err) {
    process.stderr.write(`[obs-api] /observations/resolve-lsl error: ${err.message}\n`);
    res.status(500).json({ error: err.message || 'Failed to run LSL resolution' });
  }
});

/**
 * POST /api/observations/export — refresh the cold store from km-core.
 *
 * For OUT-OF-PROCESS writers that mutate observation entities through
 * `/api/v1/entities/:id` (today: `scripts/backfill-raw-observations.mjs`,
 * repairing "[Raw]" rows). km-core's own JSON export follows a graph mutation
 * automatically; the OBSERVATION cold store does not — `scheduleExport()` fires
 * on observation writes, deletes and boot, none of which an entity PUT is.
 *
 * Without this the repair lands in the graph and stays invisible to
 * /api/coding/observations until the next unrelated write — the exact
 * write-succeeds-but-nothing-can-read-it shape that made the [Raw] rows
 * disappear in the first place (2026-09-23).
 *
 * In-process rewriters do not need it: `runLslResolveSweep()` calls
 * `scheduleExport()` directly for the same reason. This is that call, reachable
 * over HTTP. Debounced (30s) like every other trigger, so it is cheap to call
 * once at the end of a batch. Returns 202: the export is scheduled, not done.
 */
/**
 * POST /api/kb/reload — merge every project's knowledge export into the live
 * graph (newest wins, tombstones delete; km-core store/merge.ts).
 *
 * Called after `coding sync` pulled learning repos, so what a teammate pushed
 * is live without restarting obs-api. Re-reads which repos exist first (a
 * clone or a new link adds files). Returns the merge stats.
 */
app.post('/api/kb/reload', async (_req, res) => {
  try {
    const store = await ensureKMStore();
    if (!store) return res.status(503).json({ error: 'Knowledge graph store not ready' });
    KG_LAYOUT.refresh();
    const stats = await store.reloadSources();
    if (stats.added || stats.removed || stats.replaced) {
      scheduleExport();
      _stalenessCache.invalidate();
      // What a teammate pushed was never written here, so never embedded.
      _embedIndex?.schedule('kb reload');
    }
    process.stderr.write(`[obs-api] kb reload: +${stats.added} -${stats.removed} ~${stats.replaced} (${stats.nodes} nodes)\n`);
    res.json(stats);
  } catch (err) {
    process.stderr.write(`[obs-api] /kb/reload error: ${err.message}\n`);
    res.status(500).json({ error: err.message || 'reload failed' });
  }
});

/**
 * POST /api/kb/changesets/prune — drop finished changesets (applied,
 * discarded, failed, reverted) older than `days` (default
 * KM_CHANGESET_RETENTION_DAYS, 7). Body: { days?, dryRun? }. Held, proposed,
 * accepted and rejected ones are kept — lib/kb/changeset-retention.mjs says why.
 * obs-api also runs this itself every CHANGESET_PRUNE_INTERVAL_MS.
 */
app.post('/api/kb/changesets/prune', async (req, res) => {
  try {
    const store = await ensureKMStore();
    if (!store || !_curationGate) return res.status(503).json({ error: 'curation gate not ready' });
    const days = req.body?.days ?? changesetRetentionDays();
    if (!(Number(days) > 0)) return res.status(400).json({ error: 'days must be > 0 (or set KM_CHANGESET_RETENTION_DAYS)' });
    if (_changesetPrunePromise) return res.status(409).json({ error: 'a prune is already running' });
    const r = await runChangesetPrune({ days, dryRun: req.body?.dryRun === true });
    res.json(r);
  } catch (err) {
    process.stderr.write(`[obs-api] /kb/changesets/prune error: ${err.message}\n`);
    res.status(500).json({ error: err.message || 'prune failed' });
  }
});

/**
 * POST /api/kb/entities/delete — delete many entities of one class in one write.
 * Body: { ids (at most 1000), ontologyClass, reason, confirm: true }.
 *
 * For clean-ups of thousands of rows: no changesets (each would keep a copy of what
 * it deleted, which every review-list read loads), so the undo is a snapshot taken
 * before (POST /api/v1/snapshots) and Dolt's history. An id of another class fails
 * the whole request; one that is already gone is skipped.
 */
app.post('/api/kb/entities/delete', async (req, res) => {
  try {
    const { ids, ontologyClass, reason, confirm } = req.body ?? {};
    if (!Array.isArray(ids) || !ids.length || ids.length > 1000 || !ids.every((i) => typeof i === 'string' && i)) {
      return res.status(400).json({ error: 'ids[] required, at most 1000' });
    }
    if (!ontologyClass || typeof reason !== 'string' || reason.trim().length < 10 || confirm !== true) {
      return res.status(400).json({ error: 'ontologyClass, reason (10+ characters) and confirm: true required' });
    }
    const store = await ensureKMStore();
    if (!store) return res.status(503).json({ error: 'Knowledge graph store not ready' });
    await store.whenHydrated();
    const present = [];
    for (const id of new Set(ids)) {
      const e = await store.getEntity(id);
      if (!e) continue;
      if ((e.ontologyClass ?? e.entityType) !== ontologyClass) return res.status(409).json({ error: `${id} is not a ${ontologyClass}`, deleted: 0 });
      present.push(id);
    }
    if (present.length) {
      await store.batch(present.map((id) => ({ type: 'deleteEntity', id, trusted: true })));
      if (store.versioned) await store.commitVersion(`delete ${present.length}x ${ontologyClass}: ${reason.trim().slice(0, 200)}`, 'obs-api');
      process.stderr.write(`[obs-api] deleted ${present.length} ${ontologyClass} entities: ${reason.trim()}\n`);
    }
    res.json({ deleted: present.length, missing: new Set(ids).size - present.length });
  } catch (err) {
    process.stderr.write(`[obs-api] /kb/entities/delete error: ${err.message}\n`);
    res.status(500).json({ error: err.message || 'delete failed' });
  }
});

/**
 * POST /api/kb/trust/recompute — recompute every entity's `metadata.trust`
 * (km-core computeTrust) and store what moved. Derived, so it writes the raw
 * store: no changesets, no updatedAt bump. Body: { dryRun?, ifOlderThanHours? }
 * — the health coordinator asks hourly with ifOlderThanHours 20, which makes
 * it a daily run that survives restarts (state in <data home>/var/kb-trust).
 */
app.post('/api/kb/trust/recompute', async (req, res) => {
  try {
    const store = await ensureKMStore();
    if (!store) return res.status(503).json({ error: 'Knowledge graph store not ready' });
    const { recomputeTrust } = await import('@fwornle/km-core');
    const { trustStateFile } = await import('../lib/kb/trust.mjs');
    const stateFile = trustStateFile();
    const dryRun = req.body?.dryRun === true;
    const olderThan = Number(req.body?.ifOlderThanHours);
    let state = {};
    try { state = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { /* never ran */ }
    if (Number.isFinite(olderThan) && olderThan > 0 && state.lastRunAt
      && Date.now() - Date.parse(state.lastRunAt) < olderThan * 3600_000) {
      return res.json({ skipped: true, lastRunAt: state.lastRunAt, last: state.last ?? null });
    }
    _trustSignalCache = null;
    const signalsFor = await trustSignalsNow();
    const started = Date.now();
    const result = await recomputeTrust(store, { signalsFor, dryRun });
    const out = { ...result, dryRun, ms: Date.now() - started };
    if (!dryRun) {
      if (result.written) scheduleExport();
      fs.mkdirSync(path.dirname(stateFile), { recursive: true });
      fs.writeFileSync(stateFile, JSON.stringify({ lastRunAt: new Date(started).toISOString(), last: out }, null, 2));
    }
    process.stderr.write(`[obs-api] trust recompute${dryRun ? ' (dry run)' : ''}: ${result.written}/${result.scanned} written, ${result.belowFloor} below floor, ${out.ms} ms\n`);
    res.json(out);
  } catch (err) {
    process.stderr.write(`[obs-api] /kb/trust/recompute error: ${err.message}\n`);
    res.status(500).json({ error: err.message || 'trust recompute failed' });
  }
});

/** GET /api/kb/layout — which project's knowledge is written where. */
app.get('/api/kb/layout', (_req, res) => {
  res.json({ mode: KG_LAYOUT.mode, projects: KG_LAYOUT.describe() });
});

app.post('/api/observations/export', async (_req, res) => {
  try {
    const store = await ensureKMStore();
    if (!store) return res.status(503).json({ error: 'Knowledge graph store not ready' });
    scheduleExport();
    _stalenessCache.invalidate();
    res.status(202).json({ scheduled: true, debounceMs: EXPORT_DEBOUNCE_MS });
  } catch (err) {
    process.stderr.write(`[obs-api] /observations/export error: ${err.message}\n`);
    res.status(500).json({ error: err.message || 'Failed to schedule export' });
  }
});

/** The per-repo observation-export slices obs-api may write ('shared' ones are read-only). */
function writableSlices() {
  try {
    return Object.entries(KG_LAYOUT.describe())
      .filter(([, d]) => d && d.kbDir && d.kind !== 'shared')
      .map(([p, d]) => ({ project: p, dir: path.join(d.kbDir, 'observation-export') }));
  } catch {
    return [];
  }
}

/**
 * POST /api/observations/delete — delete observations by km-core entity id.
 *
 * Body: { ids: string[] } — the km-core graph ids (the v7 `019f…` ids the
 * dashboard/cold-store key on, NOT the v4 legacyId returned by the writer);
 * digest and insight ids work too (cold store only).
 * Returns { deleted, coldPruned, slicePruned, notFound, requested }; notFound
 * lists ids in neither km-core nor the cold store. Single-owner store, so deletion must
 * go through obs-api. Triggers a re-export so the cold-store/dashboard drop them.
 */
app.post('/api/observations/delete', async (req, res) => {
  try {
    const store = await ensureWriteStore({ source: 'human', kind: 'delete', rationale: 'observation delete requested' });
    if (!store) return res.status(503).json({ error: 'Knowledge graph store not ready' });
    const ids = Array.isArray(req.body && req.body.ids)
      ? req.body.ids.filter((x) => typeof x === 'string' && x.length > 0)
      : [];
    if (ids.length === 0) return res.status(400).json({ error: 'ids[] required' });
    let deleted = 0;
    const notFound = [];
    for (const id of ids) {
      try { if (await store.deleteEntity(id)) deleted++; else notFound.push(id); }
      catch (err) { process.stderr.write(`[obs-api] /observations/delete ${id} failed: ${err.message}\n`); notFound.push(id); }
    }
    // Also prune the cold store: the exporter's safety-merge PRESERVES rows
    // km-core no longer holds (anti-data-loss), so a km-core delete alone leaves
    // the row on the dashboard forever. All three files (a digest or insight id
    // is accepted too) and every writable per-repo slice, which union-merges
    // and would otherwise keep — and share — the row.
    let coldPruned = 0;
    let slicePruned = 0;
    try {
      const cold = pruneColdStore({ exportDir: observationExportDir(), slices: writableSlices(), ids: new Set(ids) });
      coldPruned = cold.pruned;
      slicePruned = cold.slicePruned;
      for (let i = notFound.length - 1; i >= 0; i--) if (cold.ids.has(notFound[i])) notFound.splice(i, 1);
    } catch (err) {
      process.stderr.write(`[obs-api] /observations/delete cold-store prune failed: ${err.message}\n`);
    }
    if (deleted > 0 || coldPruned > 0 || slicePruned > 0) { scheduleExport(); _stalenessCache.invalidate(); }
    res.json({ deleted, coldPruned, slicePruned, notFound, requested: ids.length });
  } catch (err) {
    process.stderr.write(`[obs-api] /observations/delete error: ${err.message}\n`);
    res.status(500).json({ error: err.message || 'Failed to delete observations' });
  }
});

/**
 * POST /api/observations/relabel — move observations (and digests/insights) to
 * another project.
 *
 * Body: { ids: string[], project: string, reason?: string, dryRun?: boolean }.
 * ids are km-core / cold-store ids (v7). The km-core entity, when the working
 * set still holds it, gets metadata.project = metadata.team = project plus an
 * auditable `attribution` record (previousTeam, reason); the combined cold
 * store is re-labelled in place, and the row leaves any other project's
 * per-repo slice (scripts/lib/observation-relabel.mjs explains why both are
 * needed). Returns { km, cold: {relabelled, previous, slicePruned}, notFound }.
 */
app.post('/api/observations/relabel', async (req, res) => {
  try {
    const body = req.body || {};
    const ids = Array.isArray(body.ids) ? body.ids.filter((x) => typeof x === 'string' && x.length > 0) : [];
    const project = body.project;
    const dryRun = body.dryRun === true;
    if (ids.length === 0) return res.status(400).json({ error: 'ids[] required' });
    if (!validRelabelProject(project)) return res.status(400).json({ error: `invalid project: ${JSON.stringify(project)}` });
    const reason = typeof body.reason === 'string' && body.reason ? body.reason.slice(0, 200) : 'relabel';
    const store = await ensureWriteStore({ source: 'human', kind: 'update', rationale: 'observation relabel requested' });
    if (!store) return res.status(503).json({ error: 'Knowledge graph store not ready' });

    let km = 0;
    const inKm = new Set();
    for (const id of ids) {
      let e = null;
      try { e = await store.getEntity(id); } catch { e = null; }
      if (!e) continue;
      inKm.add(id);
      const md = e.metadata || {};
      if (md.project === project && md.team === project) continue;
      if (!dryRun) {
        e.metadata = {
          ...md,
          project,
          team: project,
          attribution: {
            stampedFrom: 'manual',
            previousTeam: md.team ?? md.project ?? null,
            evidence: [reason],
            repairedBy: 'obs-api relabel',
            repairedAt: new Date().toISOString(),
          },
        };
        await store.putEntity(e, { skipOntologyCheck: true });
      }
      km++;
    }

    const cold = relabelColdStore({ exportDir: observationExportDir(), slices: writableSlices(), ids: new Set(ids), project, dryRun });
    const coldIds = cold.ids;
    const notFound = ids.filter((id) => !inKm.has(id) && !(coldIds && coldIds.has(id)));
    if (!dryRun && (km > 0 || cold.relabelled > 0 || cold.slicePruned > 0)) {
      scheduleExport();
      _stalenessCache.invalidate();
    }
    res.json({ dryRun, project, km, cold: { relabelled: cold.relabelled, previous: cold.previous, slicePruned: cold.slicePruned }, notFound, requested: ids.length });
  } catch (err) {
    process.stderr.write(`[obs-api] /observations/relabel error: ${err.message}\n`);
    res.status(500).json({ error: err.message || 'Failed to relabel observations' });
  }
});

/**
 * POST /api/insights/dedup — one-shot cleanup of duplicate Insight entities.
 *
 * Collapses Insight entities that share a normalized topic down to a single
 * canonical entity, deleting the rest. Root cause was `ObservationWriter.
 * writeInsight` doing a blind putEntity (now fixed to upsert by legacyId), so
 * `_pushInsightToKG` minted a fresh topic-keyed, digest-less Insight every
 * consolidation run. This sweeps up the copies those runs already left behind.
 *
 * Canonical selection per topic group: the entity with the MOST digest_ids
 * (real provenance), tie-broken by a UUID legacyId and oldest createdAt. Only
 * NON-canonical members are deleted, and — for safety — only when they carry
 * zero digest_ids (empty re-syntheses). A duplicate that unexpectedly has its
 * own digest provenance is preserved and reported under `keptWithProvenance`.
 *
 * Body (optional): { project='coding', dryRun=true }.
 */
app.post('/api/insights/dedup', async (req, res) => {
  try {
    const store = await ensureWriteStore({ source: 'human', rationale: 'insight dedup requested' });
    if (!store) return res.status(503).json({ error: 'Knowledge graph store not ready' });
    // project omitted / 'all' / '*' → dedup EVERY project (group key includes
    // the project so a shared topic across projects is never cross-merged).
    const reqProject = req.body && req.body.project;
    const allProjects = !reqProject || reqProject === 'all' || reqProject === '*';
    const project = allProjects ? null : reqProject;
    const dryRun = !(req.body && req.body.dryRun === false); // default DRY-RUN

    const norm = (t) => String(t || '').replace(/\s+/g, ' ').trim().toLowerCase();
    const projOf = (e) => (e.metadata?.project) ?? 'unknown';
    const digestCount = (e) => {
      const d = e.metadata?.digest_ids ?? e.metadata?.digestIds;
      return Array.isArray(d) ? d.length : 0;
    };
    const isUuid = (e) => /^[0-9a-f]{8}-[0-9a-f]{4}-/.test(String(e.legacyId?.id ?? ''));

    const all = (await store.findByOntologyClass('Insight'))
      .filter((e) => allProjects || projOf(e) === project);

    const groups = new Map();
    for (const e of all) {
      const k = projOf(e) + ' ' + norm(e.metadata?.topic ?? e.name);
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(e);
    }

    const toDelete = [];
    const keptWithProvenance = [];
    let groupsWithDups = 0;
    for (const [, members] of groups) {
      if (members.length < 2) continue;
      groupsWithDups++;
      // Canonical = most digests, then UUID legacyId, then oldest.
      members.sort((a, b) =>
        digestCount(b) - digestCount(a) ||
        (isUuid(b) - isUuid(a)) ||
        String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')));
      const [, ...rest] = members;
      for (const dup of rest) {
        if (digestCount(dup) === 0) toDelete.push(dup);
        else keptWithProvenance.push({ id: dup.id, topic: dup.metadata?.topic, digests: digestCount(dup) });
      }
    }

    let deleted = 0;
    if (!dryRun) {
      for (const e of toDelete) {
        try { if (await store.deleteEntity(e.id)) deleted++; }
        catch (err) { process.stderr.write(`[obs-api] insight dedup: delete ${e.id} failed: ${err.message}\n`); }
      }
      if (deleted > 0) { scheduleExport(); _stalenessCache.invalidate(); }
    }

    res.json({
      project: allProjects ? 'all' : project,
      dryRun,
      totalInsights: all.length,
      distinctTopics: groups.size,
      groupsWithDuplicates: groupsWithDups,
      duplicatesToDelete: toDelete.length,
      deleted,
      keptWithProvenance,
      finalCountAfter: all.length - (dryRun ? toDelete.length : deleted),
    });
  } catch (err) {
    process.stderr.write(`[obs-api] /insights/dedup error: ${err.message}\n`);
    res.status(500).json({ error: err.message || 'Failed to dedup insights' });
  }
});

// Phase 44 plan 07 (R-4 hard cutover): the legacy SQLite-backed GET
// /api/observations was REPLACED by /api/coding/observations (mounted
// later in this file). There is no legacy URL fallback per CONTEXT R-4 —
// requests to the old path return 404 from Express's default handler.

// Phase 44 Plan 14 — projects-distinct endpoints cut over from SQLite to
// km-core. Each endpoint iterates findByOntologyClass(class), projects
// the per-entity `metadata.project` (with `properties.metadata.project`
// fallback for legacy shapes), dedupes via Set, and returns sorted.
// Empty-class behavior: findByOntologyClass returns []; the resulting
// JSON is `[]` (matches the prior SQLite handler's `digests LIMIT 0`
// empty-table guard, naturally).

function _extractProject(entity) {
  // Both placement variants survive in production: `metadata.project`
  // (canonical, mirrors legacy-ingest.ts:266) and the row-level
  // `properties.metadata.project` (legacy backfilled rows). Prefer the
  // canonical placement; fall back to the legacy one.
  const m = entity?.metadata ?? {};
  if (typeof m.project === 'string' && m.project.length > 0) return m.project;
  const nested = m.metadata && typeof m.metadata === 'object' ? m.metadata.project : null;
  if (typeof nested === 'string' && nested.length > 0) return nested;
  return null;
}

app.get('/api/observations/projects', async (_req, res) => {
  try {
    const store = await ensureKMStore();
    if (!store) return res.status(503).json({ error: 'Knowledge graph store not ready' });
    const entities = await store.findByOntologyClass('Observation');
    const projects = new Set();
    for (const e of entities) {
      const p = _extractProject(e);
      if (p) projects.add(p);
    }
    res.json([...projects].sort());
  } catch (err) {
    process.stderr.write(`[obs-api] /observations/projects error: ${err.message}\n`);
    res.status(500).json({ error: 'Failed to query projects' });
  }
});

// Phase 44 plan 07 (R-4 hard cutover): the legacy SQLite-backed GET
// /api/digests was REPLACED by /api/coding/digests. Requests to the old
// path return 404.

app.get('/api/digests/projects', async (_req, res) => {
  try {
    const store = await ensureKMStore();
    if (!store) return res.status(503).json({ error: 'Knowledge graph store not ready' });
    const entities = await store.findByOntologyClass('Digest');
    const projects = new Set();
    for (const e of entities) {
      const p = _extractProject(e);
      if (p) projects.add(p);
    }
    res.json([...projects].sort());
  } catch (err) {
    process.stderr.write(`[obs-api] /digests/projects error: ${err.message}\n`);
    res.status(500).json({ error: 'Failed to query digest projects' });
  }
});

// Phase 44 plan 07 (R-4 hard cutover): the legacy SQLite-backed GET
// /api/insights was REPLACED by /api/coding/insights. Requests to the
// old path return 404.

app.get('/api/insights/projects', async (_req, res) => {
  try {
    const store = await ensureKMStore();
    if (!store) return res.status(503).json({ error: 'Knowledge graph store not ready' });
    const entities = await store.findByOntologyClass('Insight');
    const projects = new Set();
    for (const e of entities) {
      const p = _extractProject(e);
      if (p) projects.add(p);
    }
    res.json([...projects].sort());
  } catch (err) {
    process.stderr.write(`[obs-api] /insights/projects error: ${err.message}\n`);
    res.status(500).json({ error: 'Failed to query insight projects' });
  }
});

app.get('/api/projects', async (_req, res) => {
  try {
    const store = await ensureKMStore();
    if (!store) return res.status(503).json({ error: 'Knowledge graph store not ready' });
    // Parallel scan — three findByOntologyClass calls in flight at once.
    // The aggregation is union-dedup across all three classes.
    const [obs, digs, ins] = await Promise.all([
      store.findByOntologyClass('Observation'),
      store.findByOntologyClass('Digest'),
      store.findByOntologyClass('Insight'),
    ]);
    const all = new Set();
    for (const list of [obs, digs, ins]) {
      for (const e of list) {
        const p = _extractProject(e);
        if (p) all.add(p);
      }
    }
    res.json([...all].sort());
  } catch (err) {
    process.stderr.write(`[obs-api] /projects error: ${err.message}\n`);
    res.status(500).json({ error: 'Failed to query projects' });
  }
});

/**
 * GET /api/teams
 *
 * The predefined team/project registry from config/teams/, plus the grouping
 * rules for dynamically created views. The unified viewer's "Teams / Views"
 * rail joins this against the `metadata.team` values it finds in the graph:
 * registry entries render in their own groups (and render even at count 0),
 * everything else is a view.
 *
 * Deliberately NOT on /api/v1: that surface is km-core's graph router, sitting
 * behind a 503-until-hydrated gate and a JSON 404 catch-all. This reads config
 * files and has nothing to do with the store, so it must answer while the
 * graph is still opening.
 *
 * No cache: these are five small files, and re-reading them means an edit shows
 * up on the next page load rather than after a daemon restart.
 *
 * `scope` is this installation's tenant: the team the viewer files an entity
 * under when it carries neither `team` nor `project` (its graph/team-of.ts).
 * null when the install has none — the viewer then shows such entities as
 * untagged rather than guessing a tenant.
 */
function installationScope() {
  // Fail open: this is a display hint, and a malformed ~/.coding/scope must
  // not take the whole registry down with it.
  try {
    const scope = resolveScope();
    return isPlaceholderScope(scope) ? null : scope;
  } catch (err) {
    process.stderr.write(`[obs-api] /teams scope unresolved: ${err.message}\n`);
    return null;
  }
}

app.get('/api/teams', (_req, res) => {
  try {
    const reg = loadRegistry(REPO_ROOT);
    // T6: each team's resolved project ids (lib/teams/scope.mjs) — the same
    // mapping every `?teams=` filter on this server uses, so a client that
    // filters locally cannot disagree with one that asks the server.
    if (Array.isArray(reg.teams)) {
      reg.teams = reg.teams.map((t) => ({
        ...t,
        projects: [...projectsOfTeams([t.id], { codingRoot: REPO_ROOT }).projects].sort(),
      }));
    }
    res.json({ ...reg, scope: installationScope() });
  } catch (err) {
    // loadRegistry is fail-open by construction, so this is belt-and-braces.
    process.stderr.write(`[obs-api] /teams error: ${err.message}\n`);
    res.status(500).json({ error: 'Failed to load team registry' });
  }
});

/**
 * PUT /api/teams/active  { active: string[] } — the viewer's Teams rail writes
 * the user's team selection (`active:` in ~/.coding/teams.yaml), so a choice
 * made there shows in Dashboard → Teams and the other way round.
 *
 * Forwarded to the health coordinator's PUT /teams — the one writer
 * (lib/teams/config.cjs writeUserTeams) — rather than writing here: the
 * viewer only knows this origin, the coordinator owns the file.
 */
app.put('/api/teams/active', async (req, res) => {
  const active = req.body?.active;
  if (!Array.isArray(active) || !active.every((t) => typeof t === 'string')) {
    return res.status(400).json({ error: 'expected { active: string[] }' });
  }
  const base = process.env.HEALTH_COORDINATOR_URL || 'http://127.0.0.1:3034';
  try {
    const r = await fetch(`${base}/teams`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ active }),
      signal: AbortSignal.timeout(10_000),
    });
    const body = await r.json().catch(() => ({}));
    if (!r.ok) return res.status(r.status).json({ error: body.error || `coordinator HTTP ${r.status}` });
    res.json({ active: body.active ?? active });
  } catch (err) {
    process.stderr.write(`[obs-api] /teams/active error: ${err.message}\n`);
    res.status(502).json({ error: 'health coordinator unreachable' });
  }
});

/**
 * The key insight an evidence insight was folded into, or null. Evidence is an
 * old topic insight a key insight was built from (`metadata.evidenceFor`); it
 * stays retrievable on a close match but is not part of the curated KB, so
 * lists, counts and coverage leave it out.
 */
function isEvidenceInsight(meta) {
  const k = meta?.evidenceFor;
  return typeof k === 'string' && k ? k : null;
}

/**
 * Code-verification block for a key insight that has none yet: derived from
 * the build's path check (paths the document names vs. paths missing from the
 * checkout), so the Coverage page can rate it instead of showing it pending.
 */
function pathCheckVerification(meta) {
  const pc = meta?.pathCheck;
  if (!pc || typeof pc.named !== 'number') return null;
  const named = pc.named;
  const missing = typeof pc.missing === 'number' ? pc.missing : 0;
  return {
    totalClaims: named,
    verifiedClaims: named - missing,
    verificationRatio: named > 0 ? (named - missing) / named : null,
    staleClaims: Array.isArray(pc.missingPaths) ? pc.missingPaths : [],
    referencedFiles: [],
    verifiedAt: meta.lastUpdated ?? null,
    source: 'pathCheck',
  };
}

/**
 * GET /api/projects/:project/coverage
 *
 * Per-project truthfulness + coverage summary used by the dashboard's
 * Project Coverage tab.
 *
 * Response shape:
 *   {
 *     project: "coding",
 *     computedAt: "ISO",
 *     insights: { total, fresh, partial, stale, unverified, avgRatio },
 *     coverage: {
 *       filesReferenced: number,           // distinct verified PATH claims
 *       componentsMentioned: string[],     // from working-memory taxonomy
 *       componentsMissing: string[]
 *     },
 *     perInsight: [
 *       { id, topic, confidence, ratio, totalClaims, verifiedClaims, staleClaimCount, lastUpdated, parentTopic, relatedInsightIds, referencedFiles }
 *     ]
 *   }
 */
/**
 * Per-project component taxonomy with search aliases.
 *
 * Working-memory tags are CamelCase identifiers ("LiveLoggingSystem")
 * but insights use natural language ("live logging", "LSL"). Each entry
 * lists the canonical name plus alternate spellings that should count
 * as a mention. Match is case-insensitive substring against
 * topic + summary across all insights in the project.
 */
const PROJECT_COMPONENT_TAXONOMY = {
  coding: [
    { name: 'SemanticAnalysis', aliases: ['semantic analysis', 'semantic-analysis', 'wave-analysis'] },
    { name: 'KnowledgeManagement', aliases: ['knowledge management', 'knowledge graph', 'insight', 'digest', 'okb', 'ukb'] },
    { name: 'ConstraintSystem', aliases: ['constraint', 'constraints'] },
    { name: 'DockerizedServices', aliases: ['docker', 'container', 'compose'] },
    { name: 'CodingPatterns', aliases: ['coding pattern', 'pattern'] },
    { name: 'LiveLoggingSystem', aliases: ['live logging', 'lsl', 'specstory', 'transcript monitor', 'etm'] },
    { name: 'LLMAbstraction', aliases: ['llm proxy', 'llm cli', 'rapid-llm-proxy', 'llmservice'] },
  ],
  'rapid-automations': [
    { name: 'OKB', aliases: ['operational knowledge base', 'okb'] },
    { name: 'OKM', aliases: ['operational-knowledge-management', 'okm'] },
    { name: 'rapid-toolkit', aliases: ['rapid-toolkit', 'rapid toolkit'] },
    { name: 'rapid-agentic-sandbox', aliases: ['rapid-agentic-sandbox', 'sandbox'] },
    { name: 'rapidscribe-meeting', aliases: ['rapidscribe', 'meeting'] },
  ],
  // sketcher: React+VLM whiteboard-image analyzer (`_work/sketcher`).
  // Taxonomy intentionally left undefined until real sketcher insights
  // are synthesized — earlier draft included generic Teams/Tmux
  // components from mislabeled insights that have since been
  // reclassified to their correct projects.
  'onboarding-repro': [
    { name: 'BrandschutzAgent', aliases: ['brandschutz', 'articulate rise', 'fire safety', 'brandschutz-agent'] },
  ],
  daFrankTeam: [
    { name: 'HackathonGame', aliases: ['kraken', 'browser game', 'hackathon', 'spa'] },
  ],
  'ai-transformation-day-hackathon': [
    { name: 'AIKrakenSPA', aliases: ['kraken', 'spa', 'information hub', 'skills marketplace'] },
  ],
};

app.get('/api/projects/:project/coverage', async (req, res) => {
  const { project } = req.params;
  if (!project) return res.status(400).json({ error: 'project required' });
  try {
    const store = await ensureKMStore();
    if (!store) return res.status(503).json({ error: 'Knowledge graph store not ready' });

    // Phase 44 Plan 14 — read source moved from SQLite to km-core. The
    // ratio buckets, taxonomy-match componentsMentioned/Missing math,
    // and perInsight payload shape are UNCHANGED — only the row source
    // moves. legacy-ingest.ts:340-362 stamps topic/summary/confidence/
    // digest_ids/last_updated/project into entity.metadata, so the
    // existing field-extraction code reads from there with no shape
    // drift. Auto-archived insights filtered out by the same
    // `metadata.archivedAt === null` predicate the SQLite handler used.
    const allInsights = await store.findByOntologyClass('Insight');
    // Evidence (topic insights folded into a key insight) is not rated: the
    // key insight it supports stands for it. `?evidence=include` rates all.
    const withEvidence = req.query.evidence === 'include';
    const rows = allInsights
      .filter((e) => _extractProject(e) === project && !e.metadata?.archivedAt)
      .filter((e) => withEvidence || !isEvidenceInsight(e.metadata))
      // ORDER BY last_updated DESC — preserve legacy ordering.
      .sort((a, b) => {
        const al = a.metadata?.last_updated ?? a.updatedAt ?? '';
        const bl = b.metadata?.last_updated ?? b.updatedAt ?? '';
        return String(bl).localeCompare(String(al));
      })
      // Project to the legacy row shape the downstream computation expects.
      // id = km-core UUID key (NOT legacyId?.id, which can be a topic-string or
      // null) so the coverage tile's `/insights#insight-<id>` deep-link matches
      // the insights-list card id and resolves to the right insight.
      .map((e) => ({
        id: e.id,
        topic: e.metadata?.topic ?? e.name,
        confidence: typeof e.metadata?.confidence === 'number' ? e.metadata.confidence : 0.8,
        summary: e.metadata?.summary ?? e.description ?? '',
        digestIds: Array.isArray(e.metadata?.digest_ids) ? e.metadata.digest_ids : [],
        lastUpdated: e.metadata?.last_updated ?? e.updatedAt ?? null,
        createdAt: e.createdAt ?? null,
        project: _extractProject(e),
        metadata: e.metadata ?? {},
      }));

    const perInsight = [];
    const allReferencedFiles = new Set();
    let fresh = 0, partial = 0, stale = 0, unverified = 0, pending = 0, unverifiable = 0;
    let ratioSum = 0, ratioCount = 0;

    for (const r of rows) {
      const metadata = r.metadata && typeof r.metadata === 'object' ? r.metadata : {};
      const cv = metadata.codeVerification || (metadata.keyInsight === true ? pathCheckVerification(metadata) : null);
      const ratio = cv && typeof cv.verificationRatio === 'number' ? cv.verificationRatio : null;

      if (ratio === null) {
        unverified++;
        // Split the gray bucket: never-run vs ran-but-no-claims.
        if (!cv) pending++; else unverifiable++;
      } else {
        ratioSum += ratio;
        ratioCount++;
        if (ratio >= 0.7) fresh++;
        else if (ratio >= 0.5) partial++;
        else stale++;
      }

      const referencedFiles = Array.isArray(cv?.referencedFiles) ? cv.referencedFiles : [];
      for (const f of referencedFiles) allReferencedFiles.add(f);

      // Disambiguate the gray "not yet verified" tile into three states so the
      // UI (and operator) can tell them apart:
      //   'pending'      — the verifier has NOT run on this insight yet
      //                    (no codeVerification block). Actionable: re-verify.
      //   'unverifiable' — verifier ran but the insight makes ZERO repo-file
      //                    claims (totalClaims === 0). Stays gray forever by
      //                    design; nothing to check against the codebase.
      //   'verified'     — has a ratio (fresh/partial/stale band below).
      // 'provenance' (set by the verifier when ratio is low) further splits an
      // insight whose claims DON'T resolve into 'historical' (the paths exist
      // in git history → code was removed) vs 'hallucinated' (paths never in
      // history → invented) vs 'mixed'.
      const verificationState = !cv
        ? 'pending'
        : (cv.totalClaims === 0 ? 'unverifiable' : 'verified');

      perInsight.push({
        id: r.id,
        topic: r.topic,
        confidence: r.confidence,
        ratio,
        verificationState,
        provenance: cv?.provenance ?? null,
        totalClaims: cv?.totalClaims ?? null,
        verifiedClaims: cv?.verifiedClaims ?? null,
        staleClaimCount: Array.isArray(cv?.staleClaims) ? cv.staleClaims.length : 0,
        verifiedAt: cv?.verifiedAt ?? null,
        archivedAt: metadata.archivedAt ?? null,
        lastUpdated: r.lastUpdated,
        parentTopic: metadata.parentTopic ?? null,
        relatedInsightIds: Array.isArray(metadata.relatedInsightIds) ? metadata.relatedInsightIds : [],
        referencedFiles,
      });
    }

    // Component taxonomy match — case-insensitive substring of EITHER the
    // canonical name OR any alias (split-camelCase form) against the union
    // of every insight's topic+summary in the project.
    const taxonomy = PROJECT_COMPONENT_TAXONOMY[project] || [];
    const componentsMentioned = [];
    const componentsMissing = [];
    if (taxonomy.length > 0) {
      const haystack = rows
        .map((r) => `${r.topic} ${r.summary || ''}`)
        .join(' ')
        .toLowerCase();
      for (const c of taxonomy) {
        const probes = [c.name, ...(c.aliases || [])].map((s) => s.toLowerCase());
        if (probes.some((p) => haystack.includes(p))) componentsMentioned.push(c.name);
        else componentsMissing.push(c.name);
      }
    }

    res.json({
      project,
      computedAt: new Date().toISOString(),
      insights: {
        total: rows.length,
        fresh,
        partial,
        stale,
        unverified,
        pending,
        unverifiable,
        avgRatio: ratioCount > 0 ? Number((ratioSum / ratioCount).toFixed(3)) : 1,
      },
      coverage: {
        filesReferenced: allReferencedFiles.size,
        componentsMentioned,
        componentsMissing,
      },
      perInsight,
    });
  } catch (err) {
    process.stderr.write(`[obs-api] /projects/${project}/coverage error: ${err.message}\n`);
    res.status(500).json({ error: 'Failed to compute project coverage' });
  }
});

/**
 * POST /api/insights/:id/resynthesize
 *
 * Regenerates an insight's summary from its source digests, grounded in
 * the current codebase. Mirrors the new content into the VKB graph so the
 * km-core knowledge store stays in sync with SQLite. Called by the
 * Insights page's per-card Update button when the verifier has flagged
 * stale claims.
 *
 * Single-flight: only one re-synthesis at a time per process, since the
 * consolidator opens its own DB handle and an LLM call is in flight.
 * Returns 409 if a re-synthesis (or the bulk consolidation) is already
 * running.
 *
 * Response (200):
 *   { id, topic, summary, confidence, lastUpdated, codeVerification,
 *     kgPushed, preStaleCount, postStaleCount, durationMs }
 */
let _resynthesizeInflight = false;

app.post('/api/insights/:id/resynthesize', async (req, res) => {
  const { id } = req.params;
  if (!id) return res.status(400).json({ error: 'insight id required' });
  if (_consolidationPromise) {
    return res.status(409).json({ error: 'Bulk consolidation in progress; try again when it completes' });
  }
  if (_resynthesizeInflight) {
    return res.status(409).json({ error: 'Another insight re-synthesis is already running; try again shortly' });
  }
  _resynthesizeInflight = true;
  const startedAt = Date.now();

  // Phase 44 Plan 17: share obs-api's km-core store with the resynthesize
  // path (same single-owner pattern as the main consolidator).
  const kmStoreForResynth = await ensureKMStore();
  // Plan 44-18 Task 5 — `dbPath` arg omitted; see note above ensureWriter().
  const consolidator = new ObservationConsolidator({ kmStore: writeStore(kmStoreForResynth, { source: 'consolidation', kind: 'update', rationale: 'insight resynthesis' }) });
  try {
    await consolidator.init();
    // Phase 44 Plan 14 — the dashboard projects `id: entity.legacyId?.id
    // ?? entity.id`. For insights created without a legacyId stamp, that
    // falls back to the km-core entity UUID. resynthesizeInsight() looks
    // up by `findByLegacyId({system:'A', id})`, so a km-core UUID lands
    // as a NOT_FOUND. Normalize by resolving the incoming id against
    // both indexes and rewriting it to the legacy id before delegating.
    let resolvedId = id;
    try {
      const store = await ensureWriteStore({ source: 'consolidation', kind: 'update', rationale: 'insight resynthesis' });
      if (store) {
        const byLegacy = await store.findByLegacyId({ system: 'A', id });
        if (!byLegacy) {
          const byEntity = await store.getEntity(id);
          if (byEntity && byEntity.legacyId?.id) {
            resolvedId = byEntity.legacyId.id;
          } else if (byEntity) {
            // Entity exists but has no legacyId stamp — fall through and
            // let resynthesizeInsight raise NOT_FOUND so the caller sees a
            // clean error with the requested id, not a silent mismatch.
          }
        }
      }
    } catch { /* best-effort; resynthesizeInsight will surface NOT_FOUND */ }
    const updated = await consolidator.resynthesizeInsight(resolvedId);

    // Phase 44 Plan 14 Task 2(g) — mirror the resynthesized fields into
    // the km-core entity via findByLegacyId + putEntity replay. The
    // consolidator owns the LLM call + the SQLite UPDATE (deferred to
    // Plan 44-15); km-core is the canonical going-forward state. The
    // mirror keeps the dashboard read paths at /api/coding/insights in
    // sync with the new summary/topic/confidence/last_updated, while
    // preserving digest_ids + metadata.codeVerification verbatim
    // (T-44-14-03 mitigation: only the four resynthesized fields and
    // a fresh createdBy.runId mutate; everything else is preserved).
    try {
      const store = await ensureWriteStore({ source: 'consolidation', kind: 'update', rationale: 'insight resynthesis' });
      if (store) {
        const entity = await store.findByLegacyId({ system: 'A', id: resolvedId })
          ?? await store.getEntity(resolvedId);
        if (entity) {
          // Mutate ONLY the resynthesized fields. createdBy.runId carries
          // the resynthesis-identifying stamp so downstream provenance
          // queries can distinguish a resynthesized payload from an
          // original synthesis.
          const newRunId = 'insight-resynthesize-' + Date.now();
          entity.metadata = {
            ...(entity.metadata ?? {}),
            summary: updated.summary,
            topic: updated.topic,
            confidence: updated.confidence,
            last_updated: updated.lastUpdated,
          };
          entity.description = updated.summary;
          entity.updatedAt = updated.lastUpdated || entity.updatedAt;
          entity.name = (updated.topic || entity.name || '').slice(0, 80) || entity.name;
          entity.createdBy = {
            ...(entity.createdBy ?? {}),
            provider: entity.createdBy?.provider ?? 'observation-writer',
            model: entity.createdBy?.model ?? 'live-pipeline',
            runId: newRunId,
            timestamp: new Date().toISOString(),
          };
          await store.putEntity(entity, { skipOntologyCheck: true });
          _stalenessCache.invalidate();
        }
      }
    } catch (mirrorErr) {
      // Mirror failure is non-fatal — the consolidator already wrote to
      // SQLite (the deferred source) and the response payload already
      // describes the result. Surface to stderr so the operator can
      // catch a systematic drift.
      process.stderr.write(`[obs-api] /insights/${id}/resynthesize km-core mirror failed: ${mirrorErr.message}\n`);
    }

    // (a) Re-verify the just-resynthesized insight so the Coverage tab reflects
    // the new content immediately instead of keeping a stale (or absent)
    // codeVerification until the next scheduled verify pass. The new summary
    // may have added/removed code claims, changing fresh/stale/unverifiable.
    // Non-fatal: a verify failure must not fail the resynthesis.
    let reVerification = null;
    try {
      const store = await ensureWriteStore({ source: 'consolidation', kind: 'update', rationale: 'insight resynthesis' });
      const entity = store
        ? (await store.findByLegacyId({ system: 'A', id: resolvedId }) ?? await store.getEntity(resolvedId))
        : null;
      if (entity) {
        const verdict = await consolidator.verifyInsight(
          { id: resolvedId, summary: updated.summary, metadata: entity.metadata, _entity: entity },
          { persist: true },
        );
        reVerification = verdict;
        _stalenessCache.invalidate();
      }
    } catch (verErr) {
      process.stderr.write(`[obs-api] /insights/${id}/resynthesize re-verify failed (non-fatal): ${verErr.message}\n`);
    }

    const durationMs = Date.now() - startedAt;
    res.json({ ...updated, reVerification, durationMs });
  } catch (err) {
    process.stderr.write(`[obs-api] /insights/${id}/resynthesize error: ${err.message}\n`);
    if (err.code === 'NOT_FOUND') return res.status(404).json({ error: err.message });
    // NO_SOURCE: both the source digests AND a usable summary are missing.
    // We can no longer fall back to summary-only synthesis. 409 because
    // it's a conflict with current state, not a server error.
    if (err.code === 'NO_SOURCE' || err.code === 'NO_DIGESTS') {
      return res.status(409).json({ error: err.message });
    }
    if (err.code === 'LLM_FAILED' || err.code === 'PARSE_FAILED') {
      return res.status(502).json({ error: err.message });
    }
    res.status(500).json({ error: `Re-synthesis failed: ${err.message}` });
  } finally {
    try { consolidator.close(); } catch { /* best-effort */ }
    _resynthesizeInflight = false;
  }
});

/**
 * POST /api/insights/verify
 *
 * Runs the code-claim verifier across every active insight in `project`
 * (defaults to "coding") and persists `metadata.codeVerification` on each
 * entity. Same code path the cadence-guarded pass inside `consolidator.run()`
 * uses, but exposed so the dashboard's Project Coverage tab can be
 * re-populated on demand after the data has been wiped or never
 * back-filled post-migration.
 *
 * Body: { project?: string, force?: boolean }
 *   - project: project slug (default "coding")
 *   - force:   ignored — this endpoint always runs (the cadence guard is
 *              the consolidator's, not the verifier's).
 *
 * Response: { scanned, freshCount, staleCount, unverifiableCount,
 *             avgRatio, durationMs }
 */
app.post('/api/insights/verify', async (req, res) => {
  if (_consolidationPromise) {
    return res.status(409).json({ error: 'Bulk consolidation in progress; try again when it completes' });
  }
  const project = (req.body && typeof req.body.project === 'string' && req.body.project) || 'coding';
  const startedAt = Date.now();
  const kmStore = await ensureWriteStore({ source: 'verifier', kind: 'update', rationale: 'truthfulness verification' });
  if (!kmStore) return res.status(503).json({ error: 'Knowledge graph store not ready' });
  // Plan 44-18 Task 5 — `dbPath` arg omitted; ObservationConsolidator
  // defaults to `.observations/observations.db` (now archived) only to
  // derive `projectRoot`. The file is never opened. We need init() so the
  // PII redactor is wired (verifyInsight calls _redact on staleClaims).
  const consolidator = new ObservationConsolidator({ kmStore });
  try {
    await consolidator.init();
    const result = await consolidator.verifyInsights({ project, persist: true });
    // Mark the cadence sentinel as done so the next consolidation pass
    // doesn't immediately re-run verification on top of what we just did.
    try { consolidator._markCadenceDone('last-verification', project); } catch { /* non-fatal */ }
    const durationMs = Date.now() - startedAt;
    process.stderr.write(
      `[obs-api] /insights/verify ${project}: ${result.scanned} scanned, ${result.freshCount} fresh, ${result.staleCount} stale, avg ratio ${result.avgRatio}, ${durationMs}ms\n`
    );
    res.json({
      project,
      scanned: result.scanned,
      freshCount: result.freshCount,
      staleCount: result.staleCount,
      unverifiableCount: result.unverifiableCount,
      avgRatio: result.avgRatio,
      durationMs,
    });
  } catch (err) {
    process.stderr.write(`[obs-api] /insights/verify error: ${err.message}\n`);
    res.status(500).json({ error: `Verification failed: ${err.message}` });
  } finally {
    try { consolidator.close(); } catch { /* best-effort */ }
  }
});

// Structured per-item retrieval capture. When /api/retrieve is called with a
// `task_id`, persist the exact injected Insights/Digests/Entities/Observations
// (each with its rrfScore/score) plus the selection `trace`, to a per-run file the
// dashboard reads directly from the shared .data bind mount and renders as scored
// cards + a drop-off funnel.
//
// PER-TURN, APPEND-ONLY. This used to write `<task_id>.json` and OVERWRITE it every
// call. For an interactive session `task_id` is the session UUID (see
// knowledge-injection-hook.js), so a 39-turn session left exactly ONE capture — the
// last turn — and "what was injected at turn 12" was unanswerable. We now append one
// JSONL line per retrieval. The legacy `<task_id>.json` files are NOT migrated; the
// reader falls back to them when no `.jsonl` exists (dashboard server.js
// handleRetrieveCapture). A session that spans the cutover therefore starts its
// jsonl at turn 0 while its legacy single-turn .json is shadowed — accepted, since
// the legacy file carries no turn number to continue from.
const RETRIEVAL_CAPTURES_DIR = evalDir('retrieval-captures');
// Append/format/ordinal logic lives in src/retrieval/capture-store.js — see there for
// the on-disk contract. Kept out of this file so it is testable without standing up
// km-core + express + fastembed.
function writeRetrievalCapture(taskId, result) {
  appendCapture({
    dir: RETRIEVAL_CAPTURES_DIR,
    taskId,
    result,
    log: (m) => process.stderr.write(m),
  });
}

/**
 * POST /api/retrieve — retrieve relevant knowledge for a query.
 * Body: { query: string, budget?: number, threshold?: number, context?: any, task_id?: string,
 *         teams?: string[] | string }
 * Returns: { markdown: string, items?: [...], meta: { ..., teams?, projects? } }
 *
 * T6 team filter: `teams` (body, else `context.teams` — hooks forward
 * CODING_TEAMS), else the default for the session's directory (`context.cwd`):
 * the teams its repo is a member of, else that repo's own project. The
 * dashboard's active selection is a VIEW filter and plays no part. Only
 * knowledge learned in those projects is injected. [] = no filter (a cwd in
 * no repo).
 */
function retrievalTeams(body) {
  // `teams` feature off: only the session's own project is injected, whatever
  // teams the request names. Fails OPEN (teams on) on a broken config, which is
  // what injection did before the feature existed.
  let teamsOn = true;
  try { teamsOn = loadFeatures().features.teams?.enabled !== false; } catch { /* fail open */ }
  return retrievalScope({
    explicit: body?.teams ?? body?.context?.teams,
    cwd: body?.context?.cwd || null,
    teams: teamsOn,
  });
}

app.post('/api/retrieve', async (req, res) => {
  const startMs = Date.now();
  const { query, budget = 1000, threshold = 0.75, context = null, task_id = null, judge = true, candidates = null } = req.body || {};

  if (!query || typeof query !== 'string' || query.trim().length === 0) {
    return res.status(400).json({ error: 'query (string) is required' });
  }
  if (query.length > 500) {
    return res.status(400).json({ error: 'query must be 500 characters or less' });
  }
  const parsedBudget = Number(budget);
  if (Number.isNaN(parsedBudget) || parsedBudget < 100 || parsedBudget > 5000) {
    return res.status(400).json({ error: 'budget must be between 100 and 5000' });
  }
  // Unsaved entities retrieved as if the KB held them (the gap miner's "would this
  // draft be found for its question" check). Read-only: nothing is stored or indexed.
  if (candidates !== null && (!Array.isArray(candidates) || candidates.length > 5
    || candidates.some((c) => !c || typeof c.id !== 'string' || typeof c.entityType !== 'string'))) {
    return res.status(400).json({ error: 'candidates must be an array of at most 5 entities with id and entityType' });
  }

  try {
    await ensureWriter(); // ensure db is open for keyword search
    const scope = retrievalTeams(req.body);
    const teams = scope.teams;
    const projects = scope.projects
      || (teams.length ? [...projectsOfTeams(teams, { codingRoot: REPO_ROOT }).projects] : null);
    const result = await ensureRetrieval().retrieve(query, {
      budget: parsedBudget,
      threshold: Number(threshold) || 0.75,
      context: context || null,
      teams: teams.length ? teams : null,
      projects,
      // Thread the run id so retrieve() can detect an experiment cell ('<exp>--<variant>--rN')
      // and suppress the task-agnostic Working Memory scaffold for it (already read for the
      // Phase-B capture below).
      taskId: task_id,
      // judge:false — skip the LLM relevance judge: the KB evaluation (scripts/kb-eval.mjs)
      // needs the same answer twice, and the judge's 2.5 s fail-open makes it a coin toss.
      judge: judge !== false,
      ...(candidates?.length ? { candidates } : {}),
    });
    result.meta.latency_ms = Date.now() - startMs;
    // Phase B: persist the structured capture keyed by the run id (best-effort).
    // A candidate replay is not a session's retrieval: never captured.
    if (task_id && !candidates?.length) writeRetrievalCapture(task_id, result);
    res.json(result);
  } catch (err) {
    process.stderr.write(`[obs-api] /retrieve error: ${err.message}\n`);
    res.status(500).json({ error: 'Retrieval failed' });
  }
});

// ── Experiment API ─────────────────────────────────────────────────────────
//
// Mounted here rather than on vkb-server (:8080), which is being retired. The
// dashboard proxies /api/experiments/* to this process now.
const _experimentApi = new ExperimentApi({});
_experimentApi.registerRoutes(app);
// kgbench rides along for the same reason — the dashboard's Benchmarks
// sub-tab proxies /api/kgbench/* to whatever hosts the experiment API.
registerKgbenchRoutes(app, {
  repoRoot: () => _experimentApi._repoRoot(),
  coordinatorPost: (seamPath, body) => _experimentApi._coordinatorPost(seamPath, body),
  logger: console,
});
process.stderr.write('[obs-api] /api/experiments + /api/kgbench routes mounted\n');
// KB evaluation gate (KM roadmap P4): baselines, latest run and recent gate
// verdicts for the Performance tab (dashboard proxies /api/kb-eval/*).
app.get('/api/kb-eval/summary', async (_req, res) => {
  try {
    const { kbEvalSummary } = await import('../lib/kb-eval/summary.mjs');
    res.json({ success: true, data: kbEvalSummary({ dir: evalDir('kb-eval'), baselineDir: path.join(REPO_ROOT, 'config', 'kb-eval', 'baselines'), setDir: path.join(REPO_ROOT, 'config', 'kb-eval') }) });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});
// The Cluster tab: polled from here because the nodes are reached from the host, not the container.
registerClusterRoutes(app, {
  log: (line) => process.stderr.write(`[obs-api] ${line}\n`),
  // Per request: the feature's apply tier is `live`. Fails OPEN on a broken
  // config — this only displays, and a tab that silently empties looks like a
  // broken build (CLAUDE.md, fail-open vs fail-closed).
  enabled: () => {
    try { return loadFeatures().features.cluster?.enabled !== false; } catch { return true; }
  },
});
process.stderr.write('[obs-api] /api/cluster + /api/routing routes mounted\n');
// KB commit history (Dolt dolt_log / dolt_diff_entities) for the timeline
// app. Reads through the shared single-owner store; 503 until it is ready.
registerHistoryRoutes(app, {
  getStore: () => (_kmStoreReady ? _kmStore : null),
  log: (line) => process.stderr.write(`[obs-api] ${line}\n`),
});
process.stderr.write('[obs-api] /history routes mounted\n');

// ── Insight documents ──────────────────────────────────────────────────────
//
// The unified viewer used to fetch these straight from the DISCONTINUED VKB
// server on :8080 (`http://localhost:8080/knowledge-management/insights/
// <Name>.md`), which is why every "View Insight Document" link died with that
// host. Serving them here moves them onto the backend the live viewer already
// talks to, and lets the viewer gate the link on the document actually
// existing instead of guessing the URL from the entity name — 67 of the 749
// entities offering the button had no file behind it.
const INSIGHTS_DIR = path.join(REPO_ROOT, 'knowledge-management', 'insights');

/** Reject anything that is not a bare document name (no traversal, no nesting). */
function safeInsightName(raw) {
  const name = String(raw || '').replace(/\.md$/i, '');
  if (!name || name.length > 200) return null;
  if (!/^[A-Za-z0-9._-]+$/.test(name)) return null;
  if (name === '.' || name === '..') return null;
  return name;
}

/**
 * GET /api/insights/docs — names of every insight document that EXISTS.
 *
 * The viewer uses this as an existence index so it only offers a link it can
 * actually open.
 */
app.get('/api/insights/docs', (_req, res) => {
  try {
    const names = fs
      .readdirSync(INSIGHTS_DIR)
      .filter((f) => f.endsWith('.md'))
      .map((f) => f.slice(0, -3));
    res.json({ success: true, data: names, count: names.length });
  } catch (err) {
    process.stderr.write(`[obs-api] /api/insights/docs error: ${err.message}\n`);
    res.json({ success: true, data: [], count: 0 });
  }
});

/**
 * GET /api/insights/doc/images/:file — diagrams referenced BY those documents.
 *
 * The insight markdown carries relative refs (`images/foo-architecture.png`),
 * and the viewer's modal resolves them against the document's own URL. Serving
 * the docs without their images would render every diagram as a broken image,
 * so this route has to sit directly under the doc path for that rebase to
 * land here.
 */
app.get('/api/insights/doc/images/:file', (req, res) => {
  const raw = String(req.params.file || '');
  if (!/^[A-Za-z0-9._-]+\.(png|jpg|jpeg|svg|gif|webp)$/i.test(raw)) {
    return res.status(400).json({ error: 'Invalid image name' });
  }
  const file = path.join(INSIGHTS_DIR, 'images', raw);
  if (!path.resolve(file).startsWith(path.resolve(path.join(INSIGHTS_DIR, 'images')) + path.sep)) {
    return res.status(400).json({ error: 'Invalid image name' });
  }
  res.sendFile(path.resolve(file), (err) => {
    if (err && !res.headersSent) res.status(404).json({ error: 'No such image' });
  });
});

/** GET /api/insights/doc/:name — one document as markdown. */
app.get('/api/insights/doc/:name', (req, res) => {
  const name = safeInsightName(req.params.name);
  if (!name) return res.status(400).json({ error: 'Invalid document name' });
  const file = path.join(INSIGHTS_DIR, `${name}.md`);
  // Defence in depth: the regex already forbids separators, but re-check that
  // the resolved path is still inside the insights directory.
  if (!path.resolve(file).startsWith(path.resolve(INSIGHTS_DIR) + path.sep)) {
    return res.status(400).json({ error: 'Invalid document name' });
  }
  try {
    const body = fs.readFileSync(file, 'utf8');
    res.type('text/markdown').send(body);
  } catch {
    res.status(404).json({ error: `No insight document for '${name}'` });
  }
});

/**
 * POST /api/maintenance/dedupe-entities — merge duplicate-name nodes.
 *
 * Repairs the damage left by the pre-ff144c4 adapter, which minted a NEW node
 * on every storeEntity call. Because storeRelationship resolves its endpoints
 * by name, edges kept landing on the pre-existing node while each run's fresh
 * nodes were born edgeless — on 2026-09-07, `LiveLoggingSystem` was four
 * Component nodes and 155 of 163 orphans shared a name with another node.
 * The adapter now upserts, so this is a one-time repair of the backlog rather
 * than a recurring sweep — but it stays available because any writer that
 * bypasses the adapter (km-core's own POST /api/v1/entities mints too) can
 * reintroduce a duplicate.
 *
 * Runs in-process because the km-core store is single-owner-rw and this
 * process holds the lock — the same reason consolidation and wave-analysis
 * run here.
 *
 * SURVIVOR RULE: oldest by createdAt, tie-broken on id. This MUST match
 * km-core-adapter's findEntityByName, or a merge would consolidate onto one
 * node while subsequent writes bind to another.
 *
 * Body: { dryRun?: boolean (default TRUE), entityTypes?: string[], limit?: number }
 * Returns { dryRun, groups, merged, edgesRewired, skipped, errors, plan }.
 */
app.post('/api/maintenance/dedupe-entities', async (req, res) => {
  try {
    const store = await ensureWriteStore({ source: 'human', rationale: 'entity dedupe requested' });
    if (!store) return res.status(503).json({ error: 'Knowledge graph store not ready' });

    // Default to a dry run: this rewires edges and closes entities, so the
    // destructive reading of an ambiguous request is the wrong default.
    const dryRun = req.body?.dryRun !== false;
    // HIERARCHY TYPES ONLY by default. For a Component or a Detail, name+type
    // identifies one logical entity, so two nodes sharing them are genuinely
    // the same thing. For an Observation, Digest or Insight the name is a
    // TITLE: the first dry run over every type proposed merging 20 distinct
    // observations that were all called "Intent: Load and summarize recent
    // session logs…". Those are different observations from different
    // sessions and merging them would destroy data. An explicit entityTypes
    // list can still opt in, but nothing gets there by default.
    const entityTypes = Array.isArray(req.body?.entityTypes) && req.body.entityTypes.length > 0
      ? new Set(req.body.entityTypes)
      : new Set(['Project', 'Component', 'SubComponent', 'Detail']);
    const limit = Number.isFinite(req.body?.limit) ? Number(req.body.limit) : Infinity;

    // Group ACTIVE entities by (name, entityType). Superseded nodes are
    // already closed — merging them again would trip the WR-02 single-
    // successor invariant.
    const groups = new Map();
    for await (const e of store.iterate()) {
      if (!entityTypes.has(e.entityType)) continue;
      const key = `${e.entityType}\u0000${e.name}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(e);
    }

    const plan = [];
    for (const [key, members] of groups) {
      if (members.length < 2) continue;
      const [entityType, name] = key.split('\u0000');
      const sorted = [...members].sort((a, b) => {
        const at = a.createdAt ?? '';
        const bt = b.createdAt ?? '';
        if (at !== bt) return at < bt ? -1 : 1;
        return String(a.id) < String(b.id) ? -1 : 1;
      });
      plan.push({
        name,
        entityType,
        survivorId: String(sorted[0].id),
        survivorCreatedAt: sorted[0].createdAt ?? null,
        duplicateIds: sorted.slice(1).map((d) => String(d.id)),
      });
    }
    plan.sort((a, b) => b.duplicateIds.length - a.duplicateIds.length);
    const selected = plan.slice(0, limit === Infinity ? plan.length : limit);

    if (dryRun) {
      return res.json({
        dryRun: true,
        groups: selected.length,
        duplicatesToClose: selected.reduce((n, g) => n + g.duplicateIds.length, 0),
        plan: selected,
      });
    }

    let merged = 0;
    let edgesRewired = 0;
    const skipped = [];
    const errors = [];
    for (const g of selected) {
      try {
        const result = await mergeEntities(store, g.survivorId, g.duplicateIds, {
          provenance: {
            provider: 'obs-api',
            model: 'dedupe-entities',
            runId: `dedupe-${Date.now()}`,
            timestamp: new Date().toISOString(),
          },
          reason: 'duplicate name+entityType from pre-upsert storeEntity (ff144c4)',
        });
        merged += 1;
        edgesRewired += result.edgesRewired;
      } catch (err) {
        // WR-02 (a duplicate already superseded) and missing-node errors are
        // per-group problems, not a reason to abandon the sweep.
        const message = err instanceof Error ? err.message : String(err);
        if (/already has a successor/i.test(message)) skipped.push({ ...g, reason: message });
        else errors.push({ name: g.name, entityType: g.entityType, error: message });
      }
    }

    process.stderr.write(
      `[obs-api] dedupe-entities: merged=${merged} edgesRewired=${edgesRewired} skipped=${skipped.length} errors=${errors.length}\n`,
    );
    res.json({ dryRun: false, groups: selected.length, merged, edgesRewired, skipped, errors });
  } catch (err) {
    process.stderr.write(`[obs-api] /maintenance/dedupe-entities error: ${err.message}\n`);
    res.status(500).json({ error: err.message || 'Dedupe failed' });
  }
});

/**
 * POST /api/maintenance/compress-hierarchy — merge near-duplicate siblings.
 *
 * Distinct from dedupe-entities, which merges nodes sharing an EXACT name.
 * This merges siblings whose names differ only by the noun we happened to
 * append: under LLMAbstraction the graph carried LLMServiceProvider,
 * LLMProviderManager, LLMServiceModule and LLMProviderFactory as four
 * SubComponents for one concept.
 *
 * The rule is deliberately narrow and explainable: same entityType, same
 * parentEntityName, and the same name once case, separators and trailing
 * role-nouns (Service/Manager/Module/Factory/...) are stripped. Requiring the
 * SAME PARENT is what keeps `Ontology` under Coding distinct from `Ontology`
 * under RaaS.
 *
 * Body: { dryRun?: boolean (default TRUE), entityTypes?: string[], limit?: number }
 */
const COMPRESS_SUFFIX_RE =
  /(patterns?|modules?|services?|engines?|managers?|handlers?|components?|systems?|layers?|configs?|configurations?|utils?|helpers?|wrappers?|adapters?|providers?|factory|factories|registry|registries|controllers?|agents?)$/;

/** Collapse a name to the concept it names: LLMProviderFactory -> llm. */
function compressionKey(name) {
  let s = String(name || '').replace(/[^A-Za-z0-9]/g, '').toLowerCase();
  const full = s;
  let prev = null;
  while (prev !== s) {
    prev = s;
    s = s.replace(COMPRESS_SUFFIX_RE, '');
  }
  // A name that is ONLY role-nouns (e.g. "ServiceManager") must not collapse
  // to the empty string and swallow every other such name under one parent.
  return s || full;
}

app.post('/api/maintenance/compress-hierarchy', async (req, res) => {
  try {
    const store = await ensureKMStore();
    if (!store) return res.status(503).json({ error: 'Knowledge graph store not ready' });

    const dryRun = req.body?.dryRun !== false;
    const entityTypes = Array.isArray(req.body?.entityTypes) && req.body.entityTypes.length > 0
      ? new Set(req.body.entityTypes)
      : new Set(['Component', 'SubComponent', 'Detail']);
    const limit = Number.isFinite(req.body?.limit) ? Number(req.body.limit) : Infinity;

    const groups = new Map();
    for await (const e of store.iterate()) {
      if (!entityTypes.has(e.entityType)) continue;
      const parent = (e.metadata && e.metadata.parentEntityName) || '(root)';
      const key = `${e.entityType}\u0000${parent}\u0000${compressionKey(e.name)}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(e);
    }

    const plan = [];
    for (const [key, members] of groups) {
      if (members.length < 2) continue;
      const [entityType, parent] = key.split('\u0000');
      // Survivor = oldest, matching dedupe-entities and the adapter resolver.
      const sorted = [...members].sort((a, b) => {
        const at = a.createdAt ?? '';
        const bt = b.createdAt ?? '';
        if (at !== bt) return at < bt ? -1 : 1;
        return String(a.id) < String(b.id) ? -1 : 1;
      });
      plan.push({
        entityType,
        parent,
        survivor: sorted[0].name,
        survivorId: String(sorted[0].id),
        merged: sorted.slice(1).map((d) => d.name),
        duplicateIds: sorted.slice(1).map((d) => String(d.id)),
      });
    }
    plan.sort((a, b) => b.duplicateIds.length - a.duplicateIds.length);
    const selected = plan.slice(0, limit === Infinity ? plan.length : limit);

    if (dryRun) {
      return res.json({
        dryRun: true,
        groups: selected.length,
        nodesRemoved: selected.reduce((n, g) => n + g.duplicateIds.length, 0),
        plan: selected,
      });
    }

    let merged = 0;
    let edgesRewired = 0;
    const errors = [];
    for (const g of selected) {
      try {
        const r = await mergeEntities(store, g.survivorId, g.duplicateIds, {
          provenance: {
            provider: 'obs-api',
            model: 'compress-hierarchy',
            runId: `compress-${Date.now()}`,
            timestamp: new Date().toISOString(),
          },
          reason: `near-duplicate sibling of '${g.survivor}' under '${g.parent}'`,
        });
        merged += 1;
        edgesRewired += r.edgesRewired;
      } catch (err) {
        errors.push({ survivor: g.survivor, error: err instanceof Error ? err.message : String(err) });
      }
    }
    process.stderr.write(
      `[obs-api] compress-hierarchy: merged=${merged} edgesRewired=${edgesRewired} errors=${errors.length}\n`,
    );
    res.json({ dryRun: false, groups: selected.length, merged, edgesRewired, errors });
  } catch (err) {
    process.stderr.write(`[obs-api] /maintenance/compress-hierarchy error: ${err.message}\n`);
    res.status(500).json({ error: err.message || 'Compression failed' });
  }
});

/**
 * POST /api/consolidation/run — trigger consolidation in-process.
 * Body: { date?: string, includeToday?: boolean, insightsOnly?: boolean }
 * Coalesces concurrent triggers — second caller attaches to the in-flight run.
 */
app.post('/api/consolidation/run', (req, res) => {
  if (_shuttingDown) {
    return res.status(503).json({ error: 'Server is shutting down' });
  }
  // F1: fire-and-forget. Each consolidation run can take many minutes
  // (every digest/insight call may fall back to the claude CLI at ~10-14s),
  // which exceeded the dashboard's reverse-proxy timeout and surfaced as a
  // bogus 502 even though the work completed server-side. Return 202 immediately
  // with the job id; the frontend polls /api/consolidation/status to detect
  // completion + read the result. runConsolidation() coalesces concurrent
  // triggers, so a second click during an in-flight run just attaches.
  if (_vocabJob?.state === 'running' && !_consolidationPromise) {
    return res.status(409).json({ error: 'relation-vocabulary migration in flight — consolidation deferred', job: _vocabJob });
  }
  const attached = !!_consolidationPromise;
  // Kick off (or attach to) the run. Swallow the rejection here — the error
  // lands in _lastConsolidationError where the status endpoint surfaces it.
  // Without the .catch we'd get an unhandledRejection log on every failed run.
  runConsolidation(req.body || {}).catch(err => {
    process.stderr.write(`[obs-api] /consolidation/run async error: ${err.message}\n`);
  });
  res.status(202).json({
    success: true,
    accepted: true,
    attached,
    jobId: _lastConsolidationJobId,
    startedAt: _consolidationStartedAt,
  });
});

/**
 * POST /api/insights/compact — corpus-wide insight compaction.
 * Body: { project?: string, dryRun?: boolean, clustersOnly?: boolean }
 * Defaults to dryRun:true — a caller must opt IN to writes, matching the
 * CLI's long-standing "default = dry run" contract.
 *
 * Refuses while a consolidation is in flight: both passes write Insight
 * entities, and merging insights underneath a synthesis pass would let the
 * synthesizer re-create a row compaction just absorbed.
 */
app.post('/api/insights/compact', (req, res) => {
  if (_shuttingDown) {
    return res.status(503).json({ error: 'Server is shutting down' });
  }
  if (_consolidationPromise) {
    return res.status(409).json({
      error: 'Consolidation in flight — refusing to compact concurrently',
      retryAfterMs: 60_000,
    });
  }
  const attached = !!_compactionPromise;
  runCompaction(req.body || {}).catch(err => {
    process.stderr.write(`[obs-api] /insights/compact async error: ${err.message}\n`);
  });
  res.status(202).json({
    success: true,
    accepted: true,
    attached,
    jobId: _lastCompactionJobId,
    startedAt: _compactionStartedAt,
  });
});

/**
 * POST /api/insights/rollup — hierarchical roll-up.
 * Body: { project?, sourceClass?, dryRun?, planOnly?, minGroupSize?, maxGroupSize? }
 * Defaults to dryRun:true. Refuses while consolidation or compaction is in
 * flight — all three write Insight rows.
 */
/**
 * POST /api/insights/parent-synthesis — describe every hierarchy parent from
 * its children. Body: { dryRun?, onlyDirty?, limit?, classes? }.
 * Defaults to dryRun:true — a caller opts IN to writes, matching compaction
 * and the CLI convention.
 *
 * Refuses while consolidation, compaction or roll-up is in flight: all four
 * write the same rows.
 */
app.post('/api/insights/parent-synthesis', (req, res) => {
  if (_shuttingDown) return res.status(503).json({ error: 'Server is shutting down' });
  if (_consolidationPromise) {
    return res.status(409).json({ error: 'Consolidation in flight — refusing to synthesise parents concurrently' });
  }
  if (_compactionPromise) {
    return res.status(409).json({ error: 'Compaction in flight — refusing to synthesise parents concurrently' });
  }
  if (_rollUpPromise) {
    return res.status(409).json({ error: 'Roll-up in flight — refusing to synthesise parents concurrently' });
  }
  const attached = !!_parentSynthPromise;
  runParentSynthesis(req.body || {}).catch(err => {
    process.stderr.write(`[obs-api] /insights/parent-synthesis async error: ${err.message}\n`);
  });
  res.status(202).json({
    success: true, accepted: true, attached,
    jobId: _lastParentSynthJobId, startedAt: _parentSynthStartedAt,
  });
});

app.get('/api/insights/parent-synthesis/status', (_req, res) => {
  res.json({
    inflight: _parentSynthPromise ? { startedAt: _parentSynthStartedAt } : null,
    lastJob: {
      id: _lastParentSynthJobId,
      finishedAt: _lastParentSynthFinishedAt,
      result: _lastParentSynthResult,
      error: _lastParentSynthError,
    },
    schedule: {
      enabled: PARENT_SYNTH_ENABLED,
      intervalMs: PARENT_SYNTH_INTERVAL_MS,
      maxPerTick: PARENT_SYNTH_MAX_PER_TICK,
    },
  });
});

// ---------------------------------------------------------------------------
// POST /api/kb/relation-vocabulary — move the graph onto the relation
// vocabulary (lib/kb/relation-vocabulary.mjs): 7 checked edge types, the
// subsystem tree's areas as Components, coding's older Components retired.
// Body {apply:false} (default) answers with the plan's stats; {apply:true}
// runs it in the background — poll GET …/status. Runs here because obs-api is
// the store's single writer and removals must become tombstones.
// ---------------------------------------------------------------------------
let _vocabJob = null;
async function planVocabulary(store) {
  await store.whenHydrated();
  const g = await store.toSerialized();
  return planVocabularyMigration({
    entities: g.nodes.map((n) => ({ id: n.key, ...(n.attributes ?? {}) })),
    relations: g.edges.map((e) => ({ from: e.source, type: e.attributes?.type, to: e.target })),
    trees: loadKbTrees({ repo: REPO_ROOT }),
    mintId: () => String(mintEntityId()),
  });
}
app.post('/api/kb/relation-vocabulary', async (req, res) => {
  if (_shuttingDown) return res.status(503).json({ error: 'Server is shutting down' });
  if (_vocabJob?.state === 'running') return res.status(409).json({ error: 'A relation-vocabulary run is in flight', job: _vocabJob });
  if (_consolidationPromise || _compactionPromise || _rollUpPromise) {
    return res.status(409).json({ error: 'Consolidation, compaction or roll-up in flight — refusing to run concurrently' });
  }
  try {
    const store = await ensureKMStore();
    if (!store) return res.status(503).json({ error: 'Knowledge graph store not ready' });
    const plan = await planVocabulary(store);
    if (req.body?.apply !== true) return res.json({ apply: false, stats: plan.stats });
    // Planning awaits the store; a consolidation may have started meanwhile.
    if (_consolidationPromise || _compactionPromise || _rollUpPromise) {
      return res.status(409).json({ error: 'Consolidation, compaction or roll-up started while planning — refusing to run concurrently' });
    }
    _vocabJob = { state: 'running', startedAt: new Date().toISOString(), stats: plan.stats, progress: null, result: null, error: null };
    res.status(202).json({ apply: true, accepted: true, job: _vocabJob });
    applyVocabularyMigration(store, plan, {
      message: `kb: relation vocabulary (${plan.stats.rewrite} rewritten, ${plan.stats.delete} removed, ${plan.stats.added} added; ${plan.stats.newAreas} areas)`,
      onProgress: (p) => { _vocabJob.progress = p; },
    }).then((result) => {
      Object.assign(_vocabJob, { state: 'done', finishedAt: new Date().toISOString(), result });
      scheduleExport();
      _stalenessCache.invalidate();
    }).catch((err) => {
      Object.assign(_vocabJob, { state: 'failed', finishedAt: new Date().toISOString(), error: err.message });
      process.stderr.write(`[obs-api] relation-vocabulary failed: ${err.stack || err.message}\n`);
    });
  } catch (err) {
    process.stderr.write(`[obs-api] relation-vocabulary error: ${err.stack || err.message}\n`);
    res.status(500).json({ error: err.message });
  }
});
app.get('/api/kb/relation-vocabulary/status', (_req, res) => res.json({ job: _vocabJob }));

app.post('/api/insights/rollup', (req, res) => {
  if (_shuttingDown) return res.status(503).json({ error: 'Server is shutting down' });
  if (_consolidationPromise) {
    return res.status(409).json({ error: 'Consolidation in flight — refusing to roll up concurrently' });
  }
  if (_compactionPromise) {
    return res.status(409).json({ error: 'Compaction in flight — refusing to roll up concurrently' });
  }
  const attached = !!_rollUpPromise;
  runRollUp(req.body || {}).catch(err => {
    process.stderr.write(`[obs-api] /insights/rollup async error: ${err.message}\n`);
  });
  res.status(202).json({ success: true, accepted: true, attached, jobId: _lastRollUpJobId, startedAt: _rollUpStartedAt });
});

app.get('/api/insights/rollup/status', (_req, res) => {
  res.json({
    inflight: _rollUpPromise ? { jobId: _lastRollUpJobId, startedAt: _rollUpStartedAt } : null,
    lastJob: _lastRollUpJobId === null ? null : {
      id: _lastRollUpJobId,
      finishedAt: _lastRollUpFinishedAt,
      result: _lastRollUpResult,
      error: _lastRollUpError,
    },
  });
});

app.get('/api/insights/compact/status', (_req, res) => {
  res.json({
    inflight: _compactionPromise
      ? { jobId: _lastCompactionJobId, startedAt: _compactionStartedAt }
      : null,
    lastJob: _lastCompactionJobId === null ? null : {
      id: _lastCompactionJobId,
      finishedAt: _lastCompactionFinishedAt,
      result: _lastCompactionResult,
      error: _lastCompactionError,
    },
  });
});

app.get('/api/consolidation/status', async (_req, res) => {
  try {
    const store = await ensureKMStore();
    if (!store) return res.status(503).json({ error: 'Knowledge graph store not ready' });

    // Phase 44 Plan 14 Task 2(g) — split COUNTs onto km-core
    // (countByOntologyClass) and the 3 staleness timestamps onto the
    // 5s-TTL cache wrapping lastModifiedByClass. The 4 consolidator-
    // pipeline stats (undigested / pendingPast / pendingToday /
    // lowQuality) STAY on the consolidator's own SQLite handle because
    // they depend on the `digested_at` column owned by the
    // consolidator's bookkeeping — deferred to Plan 44-15 (consolidator
    // cutover). Operator chose to keep payload shape identical so the
    // dashboard at :3032 + health-coordinator [📚] badge see no shape
    // drift.
    // totalInsights counts LIVE insights: an archived one (rolled up into a parent or
    // auto-archived) stays in the store for lineage but is not part of the KB anyone
    // reads, and counting it made the Insights tab report ~800 more than the page lists.
    // Evidence insights (folded into a key insight) are counted apart too: the
    // tab badge is the number of insights a person maintains.
    const [totalObs, totalDigests, totalInsights, archivedInsights, staleness, evidenceInsights] = await Promise.all([
      store.countByOntologyClass('Observation'),
      store.countByOntologyClass('Digest'),
      store.countByOntologyClass('Insight', { predicate: (e) => !e.metadata?.archivedAt && !isEvidenceInsight(e.metadata) }),
      store.countByOntologyClass('Insight', { predicate: (e) => Boolean(e.metadata?.archivedAt) }),
      _stalenessCache.get(store),
      store.countByOntologyClass('Insight', { predicate: (e) => !e.metadata?.archivedAt && Boolean(isEvidenceInsight(e.metadata)) }),
    ]);

    // Phase 44 Plan 17: pipeline stats now route through km-core's
    // countByOntologyClass instead of a cached SQLite-backed consolidator.
    // The `_pipelineStatsConsolidator` cache + close path below are dead
    // code post-cutover (left in place so the SIGTERM handler is a no-op
    // when null). km-core's GraphKMStore is a process-wide singleton
    // via `ensureKMStore()` — no per-call init cost.
    // Wrapped in try/catch with safe defaults so a missing km-core store
    // returns zeros instead of a 503.
    let undigested = 0;
    let pendingPast = 0;
    let pendingToday = 0;
    let lowQuality = 0;
    try {
      // Phase 44 Plan 17: pipeline-stats counts via km-core countByOntologyClass
      // (predicate form). The previous SQLite path used 4 indexed COUNT(*)
      // queries; km-core's countByOntologyClass scans the Observation class
      // once per call with a predicate filter. At ~4k entities the 4 calls
      // sum to a few ms — acceptable for a /consolidation/status response.
      const today = new Date().toISOString().split('T')[0];
      try {
        const kmStoreForStats = await ensureKMStore();
        const here = summarisedHere();
        // Same test as the consolidator's isDigested(): the archive import carries `digestedAt`.
        const isUndigested = e => !(e.metadata?.digested_at || e.metadata?.digestedAt) && here(e.metadata);
        const isLow = e => e.metadata?.quality === 'low';
        const isNotLow = e => e.metadata?.quality !== 'low';
        const dayPrefix = e => (typeof e.metadata?.createdAt === 'string' ? e.metadata.createdAt.slice(0, 10) : '');
        [undigested, lowQuality, pendingPast, pendingToday] = await Promise.all([
          kmStoreForStats.countByOntologyClass('Observation', { predicate: e => isUndigested(e) && isNotLow(e) }),
          kmStoreForStats.countByOntologyClass('Observation', { predicate: e => isUndigested(e) && isLow(e) }),
          kmStoreForStats.countByOntologyClass('Observation', { predicate: e => isUndigested(e) && isNotLow(e) && dayPrefix(e) < today }),
          kmStoreForStats.countByOntologyClass('Observation', { predicate: e => isUndigested(e) && isNotLow(e) && dayPrefix(e) === today }),
        ]);
      } catch { /* km-core unavailable — leave counters at 0 */ }
    } catch (consolidatorErr) {
      // Consolidator init failure is non-fatal — the dashboard sees the
      // km-core counts + staleness clock; pipeline stats remain zero.
      // Plan 44-15 archives this path entirely.
      process.stderr.write(`[obs-api] /consolidation/status consolidator probe failed: ${consolidatorErr.message}\n`);
    }

    const inflight = readConsolidationHeartbeat();

    res.json({
      totalObs, undigested, lowQuality, pendingPast, pendingToday,
      digested: totalObs - undigested - lowQuality,
      totalDigests, totalInsights, archivedInsights, evidenceInsights,
      lastObservationAt: staleness.lastObservationAt,
      lastDigestAt: staleness.lastDigestAt,
      lastInsightAt: staleness.lastInsightAt,
      inflight,
      // F1: last-completed run surface for the polling frontend. lastJob.id
      // advances on every new run; when (id !== prevId AND inflight === null)
      // the frontend renders the result and stops polling.
      lastJob: _lastConsolidationJobId === null ? null : {
        id: _lastConsolidationJobId,
        finishedAt: _lastConsolidationFinishedAt,
        result: _lastConsolidationResult,   // null while running, or on error
        error: _lastConsolidationError,     // null on success
      },
    });
  } catch (err) {
    process.stderr.write(`[obs-api] /consolidation/status error: ${err.message}\n`);
    res.status(500).json({ error: 'Failed to get consolidation status' });
  }
});

// ── Phase 44 plan 07: km-core GraphKMStore + canonical REST router ────────
//
// Mount the km-core canonical REST router at the versioned `/api/v` path so
// the observations API server exposes the unified entity/relation/search
// surface alongside the typed-view legacy reshape endpoints.  The store
// opens asynchronously; requests that arrive before hydration completes
// get a 503.

// The graph store is the `knowledge` database of the coding-services
// container's dolt sql-server. obs-api and the container's sse-server share
// it; each reloads its in-memory graph when the other writes. Both resolve
// the connection through lib/paths, the one place that reads KM_DOLT_URL.
//
// ensureDataHome() runs first because obs-api is usually the earliest writer on
// a fresh install: the exports dir and the var/ .gitignore have to exist
// before anything writes.
ensureDataHome();
const KG_DOLT = doltConnection('knowledge');
const KG_DOLT_WHERE = `${KG_DOLT.host}:${KG_DOLT.port}/${KG_DOLT.database}`;
const KG_EXPORT_DIR = graphExportsDir();
// T4: one JSON file per project, in the project's own learning checkout when
// it has one (lib/kb/layout.mjs). obs-api is the 'owner': the only process
// that writes into repos. Hydrate merges every repo's file, so a teammate's
// export that arrived by `git pull` is part of the graph.
const KG_LAYOUT = kbLayout({ mode: 'owner', codingRoot: REPO_ROOT });
// History newer than this is loaded before obs-api serves; the dashboard's
// default views (last 7 days, newest first) are answered from it at once.
const KG_HOT_DAYS = Number(process.env.KM_HOT_DAYS) > 0 ? Number(process.env.KM_HOT_DAYS) : 14;

// Gap A (2026-06-19): the bundled defaultOntologyDir() carries ONLY the
// LearningArtifact axis (LearningArtifact + Observation/Digest/Insight), so the
// coding L1 (Component/SubComponent/Detail) and Phase-57 L2 classes never reach
// the registry — /api/v1/ontology/classes returned 6 entries and the viewer's
// OntologyFilter could not render the L1→L2 hierarchy. The curated dir
// `config/ontologies/obs-api/` is a strict SUPERSET of the bundled writer
// ontology (upper.json = host upper + LearningArtifact, + the bundled
// learning-artifacts.json, + coding-ontology.json (L1) + coding.lower.json
// (L2)), so the writer keeps EVERY class it had AND the viewer gains L1/L2.
// Pre-flighted through OntologyRegistry (49 classes, all parent chains resolve).
// Falls back to the bundled dir when the curated dir is absent (fresh checkout/CI).
const KG_ONTOLOGY_DIR = (() => {
  const curated = path.join(REPO_ROOT, 'config', 'ontologies', 'obs-api');
  return fs.existsSync(path.join(curated, 'upper.json')) ? curated : defaultOntologyDir();
})();

let _kmStore = null;
let _kmStoreReady = false;
// Cached in-flight init promise — concurrent ensureKMStore() callers share
// one open() rather than the second caller getting back null. Plan 44-12
// (commit c2582c7e) added `ensureWriter → ensureKMStore` so the writer and
// the typed-view handlers share a store; on startup the listen handler then
// fires a second ensureKMStore() in parallel. The prior `if (_kmStore) return
// null` early-return resolved that second call to null, so mountKMRoutes()
// never ran and /api/v1/* came back 404 (Plan 44-11 verification finding).
let _kmStoreInit = null;
// The /api/v1 surface is mounted by whichever ensureKMStore() call first opens
// the store, not by the startup call alone. When obs-api starts before Dolt
// accepts connections, the startup open fails and a later request's retry is
// the one that succeeds; mounting only on the startup path then left /stats
// answering while /entities, /relations and /ontology fell through to the 404
// catch-all, and the viewer reported "Cannot reach coding API" (2026-12-18).
let _kmRoutesMounted = false;
// Same rule for the store's background services: they start on the first
// successful open, not only when the startup open succeeds. Wanted only in a
// listening server (set in the listen callback), never under test imports.
let _storeServicesWanted = false;
let _storeServicesStarted = false;

function startStoreServices() {
  if (!_storeServicesWanted || _storeServicesStarted) return;
  _storeServicesStarted = true;
  // A deleted entity's vector points go with it (lib/kb/vector-cleanup.mjs):
  // left behind, retrieval and the consolidator's similarity check kept
  // matching knowledge the graph no longer held. Every delete path — the
  // /api/v1 route, consolidator merges, an applied changeset — goes through
  // GraphKMStore.deleteEntity, which emits this. Fire-and-forget: a down index
  // never fails the delete.
  _kmStore.on('entity:delete', (event) => {
    (async () => {
      const r = ensureRetrieval();
      await r.initialize();
      await removeDeletedEntityPoints(r.qdrantClient, event);
    })().catch((err) => process.stderr.write(`[obs-api] vector cleanup for deleted ${event?.id} failed: ${err.message}\n`));
  });
  // 2026-06-12: subscribe the debounced cold-store exporter to the write bus
  // + schedule an initial pass so the .data/observation-export/ JSON files
  // catch up on whatever was added to km-core while obs-api wasn't running.
  subscribeObservationWritten(() => scheduleExport());
  scheduleExport();
  // Hydrate may have merged exports pulled while obs-api was down.
  _embedIndex?.schedule('startup');
  // Re-run hourly as a belt-and-suspenders against missed write events (e.g.,
  // an observation lands during a coordinator failure and the event bus is
  // briefly orphaned).
  const hourly = setInterval(scheduleExport, 60 * 60 * 1000);
  hourly.unref?.();
}

/** An error text with any `mysql://user:password@` credential masked. */
function redactUrlPassword(text) {
  const masked = String(text).replace(/(mysql:\/\/[^:/@\s]*:)[^@\s]*@/g, '$1***@');
  return KG_DOLT.password ? masked.split(KG_DOLT.password).join('***') : masked;
}

/**
 * `?historyDays=N` on GET /api/v1/entities and /relations: leave out the
 * Observation/Digest entities older than N days (and their edges). The store
 * keeps the full history; the VKB viewer draws neither class and only maps a
 * recent session's rows to visible ancestors, so it asks for a window instead
 * of downloading years of history on every load. Null = no such parameter.
 */
function historyCutoffOf(query) {
  const days = Number(query?.historyDays);
  return Number.isFinite(days) && days > 0 ? new Date(Date.now() - days * 86_400_000).toISOString() : null;
}

/**
 * A history-class entity about a time before `cutoff` (no date → kept). A digest is
 * as old as the day it summarises (`metadata.date`), not as old as the digest: one
 * written today about last June is history.
 */
function isOlderHistory(e, cutoff) {
  if (!HISTORY_CLASSES.includes(e.ontologyClass) && !HISTORY_CLASSES.includes(e.entityType)) return false;
  const at = e.metadata?.date ?? e.createdAt;
  return typeof at === 'string' && at < cutoff.slice(0, at.length);
}

async function ensureKMStore() {
  if (_kmStore && _kmStoreReady) return _kmStore;
  if (_kmStoreInit) return _kmStoreInit;
  _kmStoreInit = (async () => {
    try {
      // CLAUDE.md mandatory rule: ALL GraphKMStore construction MUST pass
      // `ontologyDir` (Phase 41 lesson, commits 87bc2f567 / fd35c5350) —
      // otherwise default-class resolution throws `opts.classes omitted but
      // store has no ontology registry`. `defaultOntologyDir()` walks up from
      // the @fwornle/km-core package to find the bundled ontology directory.
      _kmStore = new GraphKMStore({
        dolt: KG_DOLT,
        exportDir: KG_EXPORT_DIR,
        ontologyDir: KG_ONTOLOGY_DIR,
        layout: KG_LAYOUT,
        // The store keeps the full observation/digest history (nothing is
        // pruned). Everything else plus the last KG_HOT_DAYS of history loads
        // before the first request is served; older history streams in
        // behind it (km-core `progressive`).
        progressive: { classes: HISTORY_CLASSES, hotDays: KG_HOT_DAYS },
      });
      await _kmStore.open();
      _curationGate = createCurationGate(_kmStore);
      _kmStoreReady = true;
      if (!_kmRoutesMounted) {
        _kmRoutesMounted = true;
        mountKMRoutes(_kmStore);
      }
      startStoreServices();
      scheduleChangesetPrune();
      // Write the per-project files now rather than at the first mutation, so
      // a repo's file reflects the merged graph from the moment obs-api is up
      // (unchanged files are not rewritten).
      _kmStore.exportJson().catch((err) =>
        process.stderr.write(`[obs-api] initial per-project export failed: ${err.message}\n`));
      process.stderr.write(`[obs-api] km-core GraphKMStore ready\n`);
      return _kmStore;
    } catch (err) {
      // Dolt runs in the container and may come up after obs-api (launchd).
      // `_kmStoreInit` is cleared below, so the next request retries.
      process.stderr.write(`[obs-api] km-core store init failed (${KG_DOLT_WHERE}): ${redactUrlPassword(err.message)}; retrying on the next request\n`);
      _kmStore = null;
      _kmStoreReady = false;
      return null;
    }
  })();
  try {
    return await _kmStoreInit;
  } finally {
    _kmStoreInit = null;
  }
}

// ── KM roadmap P1: changesets and curation (.planning/km-aws-context.md) ──
//
// Every write to the coding KB can go through a CurationGate: the write
// becomes a changeset that config/curation-policy.yaml applies, holds for
// review (viewer Changes panel) or discards. Every writer in this process
// goes through the gate; KM_CHANGESETS=0 is the escape hatch that makes
// them write directly again (/api/v1/changesets keeps working either way).
//
// A policy that fails to load leaves the gate off and says so on stderr and
// in /api/v1/changesets/summary's absence — writers then write directly
// rather than holding everything behind a broken policy.
const KM_CHANGESETS = changesetsEnabled();
let _curationGate = null;

// For the policy's near-duplicate rule: a new insight's best cosine match
// against the insights already indexed in Qdrant (the retrieval service's
// fastembed model). Unavailable index = NaN = the rule is skipped.
const insightSimilarity = similarityScorer({
  embed: async (text) => {
    const r = ensureRetrieval();
    await r.initialize();
    return r.embeddingService.embedOne(text);
  },
  search: async (vector) => {
    const r = ensureRetrieval();
    await r.initialize();
    const points = await r.qdrantClient.search('insights', { vector, limit: 5, with_payload: false, with_vector: false });
    return points.map((p) => ({ id: p.id, score: p.score }));
  },
});

// Trust signals (KM roadmap P5) for the gate's trust-on-write and the nightly
// recompute: kb_feedback lines and accepted/rejected changesets, re-read at
// most every 10 minutes.
let _trustSignalCache = null;
async function trustSignalsNow(gate = _curationGate) {
  const now = Date.now();
  if (_trustSignalCache && now - _trustSignalCache.at < 10 * 60_000) return _trustSignalCache.signalsFor;
  const { readFeedback, readReviews, trustSignals } = await import('../lib/kb/trust.mjs');
  let reviewed = [];
  try { reviewed = gate ? await gate.list({ status: ['accepted', 'rejected'] }) : []; } catch { /* reviews optional */ }
  const signalsFor = trustSignals({ feedback: readFeedback({ kb: 'coding' }), reviews: readReviews(reviewed) });
  _trustSignalCache = { at: now, signalsFor };
  return signalsFor;
}

function createCurationGate(store) {
  const gate = createKbCurationGate(store, {
    label: 'obs-api',
    similarity: insightSimilarity,
    // Distinct days among a new insight's source digests, for the policy's
    // thin-evidence rule (config/curation-policy.yaml, evidenceBelow).
    evidence: evidenceCounter(store),
    // The gate calls signalsFor synchronously: it reads the last cached set
    // and starts a refresh when that is older than 10 minutes.
    trust: {
      signalsFor: (id) => {
        if (!_trustSignalCache || Date.now() - _trustSignalCache.at > 10 * 60_000) trustSignalsNow().catch(() => {});
        return _trustSignalCache?.signalsFor(id);
      },
    },
    // Ontology changesets (P6) edit the curated directory's files (through
    // its symlinks) and reload the live registry. The bundled km-core
    // fallback directory is package content, never edited.
    ...(KG_ONTOLOGY_DIR !== defaultOntologyDir()
      ? { ontology: { dir: KG_ONTOLOGY_DIR, reload: () => store.ontology?.reload?.() } }
      : {}),
  });
  if (gate) trustSignalsNow(gate).catch(() => {});
  gate?.on('changeset:accepted', (cs) => {
    homeChangesetArtifacts(store, cs, {
      source: 'obs-api',
      provenance: { provider: 'obs-api', model: 'none', runId: `accept-${cs.id}`, timestamp: new Date().toISOString() },
    }).catch((err) => process.stderr.write(`[obs-api] homing accepted changeset ${cs.id} failed: ${err.message}\n`));
  });
  if (gate) {
    process.stderr.write(`[obs-api] curation gate ready (${gate.currentPolicy.rules.length} rules, writers ${KM_CHANGESETS ? 'gated' : 'direct'})\n`);
  }
  return gate;
}

/**
 * The store a writer should use: the gated store unless KM_CHANGESETS=0 or the
 * gate is down, else the store itself. `ctx` says who is writing (source, kind,
 * rationale) — it becomes the changeset's metadata.
 */
function writeStore(store, ctx) {
  return labelledStore(store, _curationGate, ctx, { provider: 'obs-api' });
}

async function ensureWriteStore(ctx) {
  return writeStore(await ensureKMStore(), ctx);
}

// ── Phase 44 plan 07 (R-4 hard cutover): canonical /api/v1 mount ──────────
//
// Mount the km-core canonical 15-endpoint surface at /api/v1 via the
// keystone factory createKmCoreRouter (Plan 44-06). The prior orphan-draft
// mount + alias endpoints + X-KM-Store-Available enrichment middleware
// were REMOVED in this plan — there is NO dual-mount and NO deprecation
// window per CONTEXT R-4. The same 503-until-ready hydration gate that
// guarded the prior mount now guards /api/v1/ verbatim (RESEARCH Open Q5).
const kmRouter = Router();

// Hydration gate: 503 until the GraphKMStore finishes opening. Preserved
// verbatim from the prior orphan-draft mount to keep symmetry across A/B/C.
kmRouter.use((_req, res, next) => {
  if (!_kmStoreReady || !_kmStore) {
    return res.status(503).json({ error: 'Knowledge graph store not ready' });
  }
  next();
});

app.use('/api/v1', kmRouter);

// JSON 404 fallback for unmatched /api/v1/* paths. Without this, an unknown
// path (e.g. a diagnostic typo like /api/v1/health/orphans — the canonical
// orphan route is /api/v1/graph/orphans) falls through to Express's default
// HTML 404, which makes downstream `jq` pipelines fail to parse. Returning a
// typed JSON 404 keeps any curl|jq diagnostic parseable regardless of path.
app.use('/api/v1', (req, res) => {
  res.status(404).json({
    success: false,
    error: 'Not Found',
    path: req.originalUrl,
    hint: 'Unknown /api/v1 route. Orphan diagnostics use /api/v1/graph/orphans (list) and /api/v1/stats (orphanCount).',
  });
});

// After the store opens, attach the canonical 15-endpoint surface. The
// factory takes a Router-like instance + opts; opts.ontologyRegistry feeds
// /ontology/*. The store is versioned (Dolt), so /snapshots/* are Dolt tags
// and a restore moves the running store back in place, with no restart.
// The git tags of the JSON exports come from scripts/kb-snapshot.mjs.
function mountKMRoutes(store) {
  createKmCoreRouter(store, kmRouter, {
    ontologyRegistry: store.ontology,
    // Phase 45 Plan 04 follow-up — wire the display-overlay loader. The
    // overlay file lives at `config/ontologies/{system}.display.json`,
    // NOT at km-core's default `lib/km-core/ontology` dir — point the
    // handler explicitly at the operator-side data root.
    // REPO_ROOT, not process.cwd(): ontologies are shipped schema that stays
    // committed in the tools repo, and deriving them from the cwd made the
    // answer depend on which launcher started the process (launchd hands this
    // service no cwd of its own). Deliberately NOT under the data root.
    ontologyDir: path.join(REPO_ROOT, 'config', 'ontologies'),
    displayOverlaySystem: 'coding',
    // KM roadmap P1: /api/v1/changesets (list, submit, accept, reject).
    curation: _curationGate ?? undefined,
    // T6: GET /api/v1/entities?teams=a,b — strict (no structural exemption):
    // an API caller asking for a team gets that team's entities only.
    entityFilter: (query) => {
      const keep = teamsFilterOf({ query });
      const cutoff = historyCutoffOf(query);
      if (!keep && !cutoff) return null;
      return (e) => (!keep || keep(e.metadata)) && !(cutoff && isOlderHistory(e, cutoff));
    },
    // ?historyDays=N on GET /relations too: the edges of the history the
    // entity list left out, which a client could not draw anyway.
    relationFilter: async (query) => {
      const cutoff = historyCutoffOf(query);
      if (!cutoff) return null;
      const old = new Set();
      for (const cls of HISTORY_CLASSES) {
        for (const e of await store.findByOntologyClass(cls, { includeSuperseded: true })) {
          if (isOlderHistory(e, cutoff)) old.add(e.id);
        }
      }
      return (r) => !old.has(r.from) && !old.has(r.to);
    },
  });
  process.stderr.write(`[obs-api] km-core /api/v1 routes mounted\n`);
}

// ── Phase 55 Plan 06: composed /api/v1/stats endpoint ─────────────────────
//
// UI-SPEC §18 row 1 — the unified-viewer StatsBar consumes a single
// composed envelope rather than fanning out to /api/v1/graph/connectivity
// + /api/v1/graph/orphans + /api/v1/entities?count=true. Implementation
// composes the underlying km-core helpers (countByOntologyClass,
// lastModifiedByClass) with a degree-walk on the raw Graphology instance
// (graph.degree(node)) for orphans.  Wire-shape mirrors `OkbStats` from
// `_work/.../viewer/src/api/okbClient.ts:35-45` (Phase 55 PATTERNS lock).
//
// Active snapshot: the newest Dolt snapshot tag of the store
// (SnapshotManager.listSnapshots(), newest first); null when there is none.
//
// Registered on kmRouter so the existing hydration gate (line ~1236)
// applies — 503 until the GraphKMStore has finished opening.
// Shared ViewerStats composition — single source of truth for BOTH the
// /api/v1/stats JSON endpoint and the /api/v1/stream SSE endpoint. Reused so
// the live-streamed payload is byte-for-byte the same shape the poll returns
// (StatsBar tolerates either, but emitting the real evidence/pattern/component
// counts means the chip shows correct numbers the instant SSE connects rather
// than zeros from a stubbed stream — see Plan 55-06 / the /api/v1/stream fix).
/**
 * Is this node still live, or has it been retired by a merge?
 *
 * `mergeEntities` does not delete a duplicate — it CLOSES it by stamping
 * `validUntil` and leaves it in the graph with a SUPERSEDED_BY edge so the
 * supersession chain stays walkable. Retired nodes are history, not knowledge.
 *
 * `validUntil: null` means "never closed" and MUST count as active: the
 * Phase 42-05 migrated cohort carries it, and `new Date(null).getTime()` is 0,
 * which any naive comparison reads as long expired.
 */
function isLiveNode(attrs, nowMs) {
  const until = attrs && attrs.validUntil;
  if (until === undefined || until === null || until === '') return true;
  const t = Date.parse(until);
  return Number.isFinite(t) ? t > nowMs : true;
}

async function composeViewerStats(store) {
  const graph = store.graph;
  // Count what the knowledge base HOLDS, not what the store has ever held.
  //
  // These used to be graph.order / graph.size, which include every retired
  // node and the SUPERSEDED_BY edge each merge adds — so consolidating the
  // graph made the headline counts go UP (2626 -> 2628 nodes, +57 edges while
  // merging 44 groups) and 215 retired nodes sat in the total. Merging can
  // never reduce a number that counts the things it retires.
  const nowMs = Date.now();
  const live = new Set();
  graph.forEachNode((id, attrs) => {
    if (isLiveNode(attrs, nowMs)) live.add(id);
  });
  const nodeCount = live.size;
  let edgeCount = 0;
  graph.forEachEdge((_key, attrs, source, target) => {
    if (attrs && attrs.type === 'SUPERSEDED_BY') return; // bookkeeping, not knowledge
    if (live.has(source) && live.has(target)) edgeCount += 1;
  });

  const [evidenceCount, patternCount, componentCount] = await Promise.all([
    store.countByOntologyClass('Observation'),
    store.countByOntologyClass('Pattern'),
    store.countByOntologyClass('Component'),
  ]);

  // Orphan walk (mirrors /api/v1/graph/orphans handler logic but counts only).
  // An orphan is a LIVE node with no live edge. A retired node is not an
  // orphan, and an edge to a retired node does not rescue a live one.
  let orphanCount = 0;
  for (const id of live) {
    let hasLiveEdge = false;
    graph.forEachEdge(id, (_k, attrs, source, target) => {
      if (hasLiveEdge) return;
      if (attrs && attrs.type === 'SUPERSEDED_BY') return;
      const other = source === id ? target : source;
      if (live.has(other)) hasLiveEdge = true;
    });
    if (!hasLiveEdge) orphanCount += 1;
  }
  // Self-referential edges. No entity contains, or relates to, itself, so
  // this is an integrity counter that should read 0 forever.
  //
  // It is here because the store carried 49 of them (28 `contains`, 21
  // `related_to`) from a 2026-06 legacy backfill and NOTHING surfaced it:
  // they are not orphans, they do not dent connectivity, and every one passed
  // the store's own checks on the way in. They were found by accident, when a
  // parent-description readback could not tell a self-parent from a bug.
  // `GraphKMStore.addRelation` now refuses them at the write boundary; this
  // counts them however they arrived, including through a restore.
  let selfEdgeCount = 0;
  graph.forEachEdge((_k, _attrs, source, target) => {
    if (source === target) selfEdgeCount += 1;
  });

  // Duplicate edges: more than one edge sharing (source, target, type).
  // km-core's addRelation is not idempotent on that triple, so any writer
  // that re-writes an entity without probing first multiplies its edges.
  //
  // Measured 2026-09-21: capturedBy held 13,675 edges over 1,219 distinct
  // pairs — 91% duplicates, worst single Insight 194 identical anchors —
  // because `_anchorEntity` never probed while its sibling
  // `_emitMentionsEdges` always had. Nothing surfaced it: duplicates are not
  // orphans, they do not dent connectivity, and the edge count alone looks
  // like a busy graph rather than a broken writer.
  const edgeTriples = new Set();
  let duplicateEdgeCount = 0;
  graph.forEachEdge((_k, attrs, source, target) => {
    const k = JSON.stringify([source, target, attrs && attrs.type]);
    if (edgeTriples.has(k)) duplicateEdgeCount += 1;
    else edgeTriples.add(k);
  });

  // Homes: every Observation/Digest/Insight is homed by ONE `about` edge in
  // the Project (or subsystem area) it concerns (lib/kb/graph-anchors.mjs).
  // `homelessArtifactCount` is the regression signal — a writer that stopped
  // homing its rows shows up here before it shows up as orphans on a canvas.
  // `multiHomeArtifactCount` counts rows homed twice, which the vocabulary
  // forbids (a second placement is a `mentions`).
  let homelessArtifactCount = 0;
  let multiHomeArtifactCount = 0;
  {
    const homes = new Map();
    graph.forEachEdge((_k, attrs, source) => {
      if (attrs && attrs.type === 'about') homes.set(source, (homes.get(source) ?? 0) + 1);
    });
    graph.forEachNode((id, attrs) => {
      const cls = attrs && (attrs.ontologyClass ?? attrs.entityType);
      if (cls !== 'Observation' && cls !== 'Digest' && cls !== 'Insight') return;
      const n = homes.get(id) ?? 0;
      if (n === 0) homelessArtifactCount += 1;
      else if (n > 1) multiHomeArtifactCount += 1;
    });
  }

  // Connectivity is the inverse density of orphans against the node
  // population — 1.0 means every node touches at least one edge.
  const connectivity = nodeCount > 0
    ? 1 - (orphanCount / nodeCount)
    : 1;

  // Hierarchy coverage: how much of what BELONGS in the tree is actually in
  // it, as `metadata.hierarchyLevel`.
  //
  // The denominator is the point. Measured against every node, coverage reads
  // 39% and looks like a catastrophe — but 534 of those nodes are Observations
  // and Digests, which are the raw material insights are distilled FROM. They
  // roll up into an Insight; they were never meant to hang off a SubComponent,
  // and filing them there would hand the roll-up hundreds of children that say
  // nothing about the subsystem. Counting them as misses measures the wrong
  // thing and, worse, makes the number unimprovable — so it would be quietly
  // ignored, which is how the 0-file LSL scan survived for six months.
  //
  // Eligible = the architectural vertical plus the knowledge artifacts that
  // hang off it. Everything else is reported separately rather than hidden,
  // because "excluded from the denominator" must never mean "invisible".
  const HIERARCHY_ELIGIBLE = new Set([
    'Project', 'Component', 'SubComponent', 'Detail', 'Insight',
  ]);
  const RAW_MATERIAL = new Set([
    'Observation', 'Digest', 'OnlineObservation', 'OnlineDigest',
  ]);
  let hierarchyEligible = 0;
  let hierarchyPlaced = 0;
  let rawMaterialCount = 0;
  const unplacedByClass = {};
  for (const id of live) {
    const attrs = graph.getNodeAttributes(id) || {};
    const cls = attrs.entityType || attrs.ontologyClass;
    if (RAW_MATERIAL.has(cls)) { rawMaterialCount += 1; continue; }
    if (!HIERARCHY_ELIGIBLE.has(cls)) continue;
    hierarchyEligible += 1;
    const level = (attrs.metadata || {}).hierarchyLevel;
    if (Number.isInteger(level)) hierarchyPlaced += 1;
    else unplacedByClass[cls] = (unplacedByClass[cls] || 0) + 1;
  }
  const hierarchyCoverage = {
    eligible: hierarchyEligible,
    placed: hierarchyPlaced,
    unplaced: hierarchyEligible - hierarchyPlaced,
    ratio: hierarchyEligible > 0 ? hierarchyPlaced / hierarchyEligible : 1,
    unplacedByClass,
    // Not a miss, and not swept under the rug either.
    excludedRawMaterial: rawMaterialCount,
  };

  // lastUpdated: maximum createdAt across all known ontology classes.
  // Falls back to "now" on a completely empty store so the
  // unified-viewer StatsBar never renders a missing-field state.
  const observedClasses = ['Observation', 'Digest', 'Insight', 'Pattern', 'Component'];
  const lastUpdatedCandidates = await Promise.all(
    observedClasses.map((cls) => store.lastModifiedByClass(cls).catch(() => null)),
  );
  let lastUpdated = null;
  for (const ts of lastUpdatedCandidates) {
    if (typeof ts === 'string' && (lastUpdated === null || ts > lastUpdated)) {
      lastUpdated = ts;
    }
  }
  if (lastUpdated === null) lastUpdated = new Date().toISOString();

  // Active snapshot: newest Dolt snapshot tag. null when there is none, the
  // store is not versioned, or the listing throws — the unified-viewer
  // StatsBar renders "no snapshot" in that case rather than a hard error.
  let activeSnapshot = null;
  try {
    if (!store.versioned) throw new Error('not versioned');
    const sm = new SnapshotManager({ store });
    const snapshots = await sm.listSnapshots();
    if (Array.isArray(snapshots) && snapshots.length > 0) {
      const head = snapshots[0];
      activeSnapshot = {
        hash: head.commit_sha,
        message: head.message,
        date: head.timestamp,
      };
    }
  } catch {
    // Fall through — activeSnapshot stays null.
  }

  return {
    nodeCount,
    edgeCount,
    evidenceCount,
    patternCount,
    orphanCount,
    selfEdgeCount,
    duplicateEdgeCount,
    homelessArtifactCount,
    multiHomeArtifactCount,
    componentCount,
    connectivity,
    hierarchyCoverage,
    lastUpdated,
    activeSnapshot,
  };
}

/**
 * composeViewerStats makes several full passes over the graph (live set,
 * orphans, duplicate triples, anchors, hierarchy) — 0.1–0.9 s of synchronous
 * work with the full observation history in the store. /api/v1/stats and
 * every open /api/v1/stream client (one 10 s timer each) used to run it on
 * their own; they now share one result for VIEWER_STATS_TTL_MS, recomputed
 * at once when the node or edge count changes.
 */
const VIEWER_STATS_TTL_MS = 5_000;
let _viewerStatsMemo = null;
function sharedViewerStats(store) {
  const g = store.graph;
  const now = Date.now();
  const m = _viewerStatsMemo;
  if (m && now - m.at < VIEWER_STATS_TTL_MS && m.order === g.order && m.size === g.size) return m.promise;
  const promise = composeViewerStats(store);
  _viewerStatsMemo = { at: now, order: g.order, size: g.size, promise };
  promise.catch(() => { if (_viewerStatsMemo?.promise === promise) _viewerStatsMemo = null; });
  return promise;
}

kmRouter.get('/stats', async (_req, res) => {
  try {
    const data = await sharedViewerStats(_kmStore);
    res.json({ success: true, data });
  } catch (err) {
    process.stderr.write(`[obs-api] /api/v1/stats error: ${err.message}\n`);
    res.status(500).json({ success: false, error: 'Failed to compute viewer stats' });
  }
});

// The structural-anchor audit of the health coordinator (graph_integrity), run
// here over the complete graph instead of over a download of it.
kmRouter.get('/graph/anchor-audit', async (_req, res) => {
  try {
    await _kmStore.whenHydrated();
    const entities = [];
    for await (const e of _kmStore.iterate()) entities.push(e);
    const relations = [];
    _kmStore.graph.forEachEdge((_k, attrs, source, target) => relations.push({ source, target, type: attrs?.type }));
    res.json({ success: true, data: auditGraph(entities, relations) });
  } catch (err) {
    process.stderr.write(`[obs-api] /api/v1/graph/anchor-audit error: ${err.message}\n`);
    res.status(500).json({ success: false, error: 'Failed to audit the graph' });
  }
});

// ── /api/v1/stream — SSE live stats for the unified-viewer StatsBar ────────
//
// The StatsBar (integrations/unified-viewer/src/panels/StatsBar.tsx:133) opens
// `new EventSource(`${apiClient.base}/api/v1/stream`)` and parses unnamed
// `data:` frames as either the bare ViewerStats shape OR the {success,data}
// envelope (StatsBar.tsx:144-156). Until this fix the endpoint returned 404 —
// NOT because no handler existed, but because the JSON-404 catch-all
// `app.use('/api/v1', …)` (registered right after this router) shadowed the
// later `app.get('/api/v1/stream')` registration. Mounting the SSE route HERE,
// on kmRouter and BEFORE the catch-all, is what actually makes it reachable.
// The earlier `app.get('/api/v1/stream')` block is now dead and removed.
//
// Cadence: emit one stats frame immediately on connect (chip flips
// connecting→live without waiting), then every 10s. A `:keepalive` comment
// heartbeat is interleaved so proxies/Chrome keep the connection open even
// when stats composition transiently throws. `req.on('close')` clears both
// timers so nothing leaks. Stats composition is wrapped in try/catch — a
// km-core hiccup never tears down the stream.
kmRouter.get('/stream', async (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  const emit = async () => {
    try {
      const data = await sharedViewerStats(_kmStore);
      res.write(`data: ${JSON.stringify({ success: true, data })}\n\n`);
    } catch (err) {
      // Keep the connection alive on a transient compose failure — the next
      // tick retries. Emit a comment so the socket isn't idle-closed.
      process.stderr.write(`[obs-api] /api/v1/stream emit failed (non-fatal): ${err.message}\n`);
      try { res.write(`:error ${err.message}\n\n`); } catch { /* socket gone */ }
    }
  };

  // Immediate first frame so the StatsBar chip transitions to LIVE at once.
  await emit();
  const statsInterval = setInterval(emit, 10_000);
  // Lightweight comment heartbeat between stats frames keeps the connection
  // warm through intermediaries (mirrors the keep-alive intent of the other
  // SSE stream's flushed headers).
  const heartbeat = setInterval(() => {
    try { res.write(': keepalive\n\n'); } catch { /* socket gone */ }
  }, 15_000);

  req.on('close', () => {
    clearInterval(statsInterval);
    clearInterval(heartbeat);
  });
});

// ── Phase 55 Plan 06: /api/v1/trends?top=N ────────────────────────────────
//
// 2026-06-19 REDEFINITION (operator): the original "Trending Patterns" ranked
// `Pattern`-class entities by occurrence-decay, but the coding KG only carried
// 2 stale 2025 Pattern stubs with no occurrence tracking, so every score
// decayed to ~0 and all buckets read 0/0/0 — a dead panel. Repurposed to a
// LIVE signal: the most RECENTLY-ACTIVE Insights (the synthesised knowledge the
// online pipeline emits continuously). Score = recency of `updatedAt` (newest
// ≈ 1.0, 30-day half-life); buckets = whether the insight was touched within
// the 7/30/90-day window. Wire-shape (TrendingPattern: {nodeId, entity,
// trendScore, trends}) is preserved so the frontend needs no contract change.
const TRENDS_DEFAULT_TOP = 20;
const TRENDS_MAX_TOP = 100;
const TRENDS_HALFLIFE_HOURS = 720; // 30 days — exposed as a constant for tunability.
const TRENDS_SOURCE_CLASS = 'Insight';

function entityActivityMs(entity, nowMs) {
  return Date.parse(entity.updatedAt || entity.createdAt || '') || nowMs;
}

function computeTrendScore(entity, nowMs) {
  // Recency score: 1.0 = just updated, decaying with the 30-day half-life so
  // the freshest knowledge floats to the top.
  const ageHours = Math.max(0, (nowMs - entityActivityMs(entity, nowMs)) / 3_600_000);
  return Math.exp(-ageHours / TRENDS_HALFLIFE_HOURS);
}

function computeTrendBuckets(entity, nowMs) {
  // Recency indicator per window — 1 if the entity was active inside it. A
  // fresh insight lights all three (1/1/1); older ones taper (0/1/1 → 0/0/1).
  const ageDays = (nowMs - entityActivityMs(entity, nowMs)) / 86_400_000;
  return {
    last7Days: ageDays <= 7 ? 1 : 0,
    last30Days: ageDays <= 30 ? 1 : 0,
    last90Days: ageDays <= 90 ? 1 : 0,
  };
}

kmRouter.get('/trends', async (req, res) => {
  try {
    const rawTop = parseInt(req.query.top, 10);
    const top = Math.min(
      Math.max(Number.isFinite(rawTop) && rawTop > 0 ? rawTop : TRENDS_DEFAULT_TOP, 1),
      TRENDS_MAX_TOP,
    );
    const entities = await _kmStore.findByOntologyClass(TRENDS_SOURCE_CLASS);
    const nowMs = Date.now();
    const scored = entities.map((entity) => {
      const trendScore = computeTrendScore(entity, nowMs);
      return {
        nodeId: entity.id,
        entity: {
          id: entity.id,
          name: entity.name,
          entityType: entity.entityType,
          ...(entity.description ? { description: entity.description } : {}),
        },
        trendScore,
        trends: computeTrendBuckets(entity, nowMs),
      };
    });
    scored.sort((a, b) => b.trendScore - a.trendScore);
    const patterns = scored.slice(0, top);
    res.json({ success: true, data: { patterns } });
  } catch (err) {
    process.stderr.write(`[obs-api] /api/v1/trends error: ${err.message}\n`);
    res.status(500).json({ success: false, error: 'Failed to compute trends' });
  }
});

// ── Phase 55 Plan 06: /api/v1/entities/:id/confidence ─────────────────────
//
// Wire-shape per UI-SPEC §18 row 8 + plan <interfaces> block —
// `{overall, bands:{high,moderate,low}, segments[]}`. A 404 is returned
// for unknown ids; UI-SPEC §16 prescribes the frontend silently degrades
// to a client-side heuristic in that case (NOT a hard error banner).
//
// Overall score is averaged across `metadata.descriptionSegments[].confidence`
// when present. The Phase 39 fallback path (entities without per-segment
// confidence) collapses to 0.7 when there is at least one confirmation,
// otherwise 0.5 — matching the conservative default the okbClient
// fallback heuristic uses (NodeDetails.tsx:165-213).
function classifyConfidence(score) {
  if (score >= 0.8) return 'high';
  if (score >= 0.6) return 'moderate';
  return 'low';
}

kmRouter.get('/entities/:id/confidence', async (req, res) => {
  try {
    const id = req.params.id;
    let entity;
    try {
      entity = await _kmStore.getEntity(id);
    } catch {
      entity = undefined;
    }
    if (!entity) {
      return res.status(404).json({ success: false, error: 'not_found' });
    }
    const meta = entity.metadata || {};
    const segments = Array.isArray(meta.descriptionSegments) ? meta.descriptionSegments : [];
    let overall;
    if (segments.length > 0) {
      const sum = segments.reduce((acc, s) => acc + (Number.isFinite(s.confidence) ? s.confidence : 0.5), 0);
      overall = sum / segments.length;
    } else {
      const confirmations = meta.provenance?.confirmationCount ?? 0;
      overall = confirmations > 0 ? 0.7 : 0.5;
    }
    // Clamp to [0, 1] defensively — a bad segment value MUST NOT yield a
    // value outside the documented contract.
    overall = Math.max(0, Math.min(1, overall));

    // Band counts: how many segments land in each confidence bucket.
    // When there are no segments, all weight is on the overall band so
    // the StatsBar pill renders something predictable.
    const bands = { high: 0, moderate: 0, low: 0 };
    if (segments.length > 0) {
      for (const s of segments) {
        const c = Number.isFinite(s.confidence) ? Math.max(0, Math.min(1, s.confidence)) : 0.5;
        bands[classifyConfidence(c)] += 1;
      }
    } else {
      bands[classifyConfidence(overall)] = 1;
    }

    const segmentsOut = segments.map((s, idx) => {
      const c = Number.isFinite(s.confidence) ? Math.max(0, Math.min(1, s.confidence)) : 0.5;
      const out = {
        segmentId: typeof s.segmentId === 'string' && s.segmentId.length > 0
          ? s.segmentId
          : `seg-${idx}`,
        confidence: c,
      };
      if (typeof s.source === 'string') out.source = s.source;
      else if (typeof s.provider === 'string') out.source = s.provider;
      return out;
    });

    res.json({
      success: true,
      data: { overall, bands, segments: segmentsOut },
    });
  } catch (err) {
    process.stderr.write(`[obs-api] /api/v1/entities/:id/confidence error: ${err.message}\n`);
    res.status(500).json({ success: false, error: 'Failed to compute entity confidence' });
  }
});

// ── Source enrichment (viewer-triggered) ───────────────────────────────────
//
// REGISTERED ON kmRouter, NOT app. An `app.post('/api/v1/…')` added after
// line ~2519 is shadowed by the JSON-404 catch-all mounted there and returns
// 404 with no handler ever running — the same trap that hid /api/v1/stream.
// kmRouter is mounted BEFORE the catch-all, and Express honours routes added
// to a Router after it was mounted, so these are reachable.
//
// Three routes, matching the preview -> diff -> apply safety model the
// GraphQualityPanel's own header contract demands (every action scoped to a
// listed finding set):
//   GET  /enrich/sources/preview  — the finding set, enumerated. Writes nothing.
//   POST /enrich/sources          — apply. dryRun unless {dryRun:false}.
//   GET  /enrich/sources/status   — inflight + last job, for progress polling.

/** Rows returned to the panel per preview. Enough to enumerate, bounded. */
const ENRICH_PREVIEW_ROWS = 200;

kmRouter.get('/enrich/sources/preview', async (req, res) => {
  try {
    const { planned, counts, docCount, entityCount } = await previewSourceEnrichment({
      only: req.query.only,
      force: req.query.force === 'true',
    });
    res.json({
      success: true,
      data: {
        total: planned.length,
        counts,
        docCount,
        entityCount,
        truncated: planned.length > ENRICH_PREVIEW_ROWS,
        findings: planned.slice(0, ENRICH_PREVIEW_ROWS).map((p) => ({
          id: p.entity.id,
          name: p.entity.name,
          ontologyClass: p.entity.ontologyClass ?? p.entity.entityType ?? null,
          sourceRefs: Array.isArray(p.additions.sourceRefs) ? p.additions.sourceRefs.length : 0,
          occurrences: Array.isArray(p.additions.occurrences) ? p.additions.occurrences.length : 0,
          from: p.from,
        })),
      },
    });
  } catch (err) {
    process.stderr.write(`[obs-api] /api/v1/enrich/sources/preview error: ${err.message}\n`);
    res.status(500).json({ success: false, error: 'Failed to compute enrichment preview' });
  }
});

kmRouter.post('/enrich/sources', (req, res) => {
  if (_shuttingDown) return res.status(503).json({ error: 'Server is shutting down' });
  // Everything below writes entity metadata on the same rows a wave does.
  if (_consolidationPromise) {
    return res.status(409).json({ error: 'Consolidation in flight — refusing to enrich concurrently' });
  }
  if (_compactionPromise) {
    return res.status(409).json({ error: 'Compaction in flight — refusing to enrich concurrently' });
  }
  if (_rollUpPromise) {
    return res.status(409).json({ error: 'Roll-up in flight — refusing to enrich concurrently' });
  }
  if (_parentSynthPromise) {
    return res.status(409).json({ error: 'Parent synthesis in flight — refusing to enrich concurrently' });
  }
  const attached = !!_enrichPromise;
  runSourceEnrichment(req.body || {}).catch((err) => {
    process.stderr.write(`[obs-api] /enrich/sources async error: ${err.message}\n`);
  });
  res.status(202).json({
    success: true,
    accepted: true,
    attached,
    dryRun: (req.body || {}).dryRun !== false,
    jobId: _lastEnrichJobId,
    startedAt: _enrichStartedAt,
  });
});

kmRouter.get('/enrich/sources/status', (_req, res) => {
  res.json({
    inflight: _enrichPromise
      ? { startedAt: _enrichStartedAt, progress: _enrichProgress }
      : null,
    lastJob: {
      id: _lastEnrichJobId,
      finishedAt: _lastEnrichFinishedAt,
      result: _lastEnrichResult,
      error: _lastEnrichError,
    },
  });
});

// ── Phase 44 plan 07 (A-4): /api/coding/* typed views ─────────────────────
//
// These replace the SQLite-backed legacy GETs at /api/observations,
// /api/digests, /api/insights. Each handler iterates km-core entities
// filtered by ontologyClass='Observation|Digest|Insight' (Pitfall 3
// two-field OR-check), reshapes via the observation-view adapter
// (Plan 44-05), applies the legacy query-string filters in JS, and
// returns the EXACT same response envelope shape the dashboard at :3032
// reads (Pitfall 2 — `{data, total, limit, offset, _metadata}`).
//
// Between Plan 07 landing and Plan 10 migrating SQLite → km-core, these
// views return empty `data:[]` — that is by design. Plan 02 typed-views
// test GREENs on shape; Plan 11 verifies dashboard rendering once data
// flows from Plan 10.

// Cap per-request scan size — RULE 2 (Rule 4 explicit cap per T-44-07-03).
// The dashboard's default page size matches the legacy `limit=50`; legacy
// handler hard-capped at 200 (Math.min(parseInt(limitStr) || 50, 200)),
// so we preserve that ceiling.
const TYPED_VIEW_DEFAULT_LIMIT = 50;
const TYPED_VIEW_MAX_LIMIT = 200;
// Insights are a curated, bounded corpus (hundreds, not thousands) and the
// dashboard renders the FULL list client-side — it asks for limit=1000 and
// then filters/deep-links within what it received. Clamping that request to
// the generic 200-row typed-view cap silently truncated the page to the 200
// highest-confidence rows, so every lower-confidence insight became
// unreachable and its `#insight-<id>` deep link scrolled nowhere. Observations
// (thousands of rows) keep the tighter cap.
const INSIGHTS_MAX_LIMIT = 5000;

function parseLimitOffset(req, defaultLimit = TYPED_VIEW_DEFAULT_LIMIT, maxLimit = TYPED_VIEW_MAX_LIMIT) {
  const limit = Math.min(parseInt(req.query.limit) || defaultLimit, maxLimit);
  const offset = Math.max(parseInt(req.query.offset) || 0, 0);
  return { limit, offset };
}

// Collect all km-core entities of an ontologyClass via the canonical
// public API. `_kmStore.graph` is private (GraphKMStore.ts:137); the
// earlier draft of this helper iterated it directly and threw
// `.for is not iterable` at runtime. `store.findByOntologyClass(cls)`
// is the canonical helper — it already enforces the Pitfall 3 two-field
// OR-check (entityType === cls || ontologyClass === cls) at
// GraphKMStore.ts:565 and respects D-34 active-only filtering.
//
// Iterating the underlying graph is O(n) on the entity count — Plan 10's
// migration delivers ~800 obs + ~250 digests + ~77 insights, well within
// memory budget. T-44-07-03 mitigation: caller applies `limit` ceiling
// before paging.
async function collectByOntologyClass(cls) {
  return _kmStore.findByOntologyClass(cls);
}

// /api/coding/observations — replaces SQLite /api/observations.
// Query params preserved verbatim: agent, project, from, to, q, quality,
// limit, offset (Pitfall 2 contract).
//
// Reads the store, which keeps the full observation/digest history (2026-12:
// the 7-day pruner is gone and the JSON archive was imported). From 2026-06
// to 2026-12 these routes read the JSON export instead, because the store
// only held the last 7 days. The VKB viewer still shows insights only (the
// 2026-06-11 request); that separation lives in the viewer's queries, not in
// where the rows are stored.
/**
 * T6: `?teams=a,b` on a read route — keeps rows whose project (else legacy
 * team) belongs to one of the teams (lib/teams/scope.mjs; an id that is no
 * team is taken as a project id). null = no `teams` param = no filter.
 * Applied BEFORE pagination, so a page is never clipped by rows it drops.
 */
function teamsFilterOf(req) {
  return teamPredicate(parseTeams(req.query?.teams), { codingRoot: REPO_ROOT });
}

/**
 * Rows of a history class (Observation / Digest) for a dashboard list.
 *
 * While the store is still loading older history in the background
 * (progressive hydration, `hydration.stage === 'warm'`), a request whose page
 * the hot window already fills — the dashboard's default: newest first, first
 * page — is answered from it at once, `partial: true` (its `total` counts the
 * hot window only). Anything else waits for the whole history.
 *
 * @param {string} cls
 * @param {string|undefined} from - the request's lower bound (ISO or YYYY-MM-DD)
 * @param {number} pageEnd - offset + limit
 * @param {(rows: any[]) => any[]} narrow - the route's filters
 * @param {(entities: any[], since?: string) => any[]|Promise<any[]>} [toRows]
 */
async function historyRows(cls, from, pageEnd, narrow, toRows = (es) => es) {
  const h = _kmStore.hydration;
  if (h.stage === 'warm' && h.cutoff && !(from && from >= h.cutoff)) {
    const hot = narrow(await toRows(await _kmStore.findByOntologyClass(cls, { since: h.cutoff }), h.cutoff));
    if (hot.length >= pageEnd) return { rows: hot, partial: true };
  }
  const since = from || undefined;
  return { rows: narrow(await toRows(await _kmStore.findByOntologyClass(cls, since ? { since } : undefined), since)), partial: false };
}

/** `_metadata` of a history list: where it came from and whether it is whole. */
function historyMetadata(partial) {
  const h = _kmStore.hydration;
  return {
    fromColdStore: false,
    source: 'km-core',
    // true: served from the hot window while older history was still loading;
    // `total` then counts that window only.
    partial,
    hydration: { stage: h.stage, cutoff: h.cutoff, loaded: h.loaded, history: h.history },
  };
}

app.get('/api/coding/observations', async (_req, res) => {
  try {
    const req = _req;
    const { agent, project, from, to, q, quality, excludeKind } = req.query;
    const { limit, offset } = parseLimitOffset(req);

    if (!_kmStoreReady || !_kmStore) {
      return res.status(503).json({ error: 'Knowledge graph store not ready' });
    }
    // Store rows in the export's shape (history-rows.js), duds left out, then
    // the dashboard contract (Pitfall 2): id, agent, project, content,
    // timestamp, quality, artifacts.
    const toRows = (entities) => entities.map(observationRow).filter(keepObservation).map((r) => ({
      id: r.id,
      agent: typeof r.agent === 'string' ? r.agent : 'unknown',
      project: typeof r.project === 'string' ? r.project : 'unknown',
      content: typeof r.summary === 'string' ? r.summary : '',
      artifacts: Array.isArray(r.modifiedFiles) ? r.modifiedFiles : [],
      timestamp: typeof r.createdAt === 'string' ? r.createdAt : '',
      quality: typeof r.quality === 'string' ? r.quality : 'normal',
      // Surface the progress-snapshot tag to the dashboard (faint/filtered render).
      kind: typeof r.kind === 'string' ? r.kind : null,
      // Where the agent ran: 'box' | 'strict' | 'host'; null when unknown.
      runtime: typeof r.runtime === 'string' ? r.runtime : null,
    }));

    // Legacy filter semantics, ported from the prior SQLite WHERE-builder.
    const agentSet = agent
      ? new Set(
          (Array.isArray(agent) ? agent : String(agent).split(',')).map((a) => String(a).trim())
        )
      : null;
    const qualitySet = quality
      ? new Set(Array.isArray(quality) ? quality : String(quality).split(','))
      : null;
    const qLower = q ? String(q).toLowerCase() : null;
    const toExclusive = to && !String(to).includes('T') ? `${to}T23:59:59.999Z` : to;

    const narrow = (rows) => {
    let filtered = rows;
    if (agentSet) filtered = filtered.filter((row) => agentSet.has(row.agent));
    if (project) filtered = filtered.filter((row) => row.project === project);
    const inTeams = teamsFilterOf(req);
    if (inTeams) filtered = filtered.filter((row) => inTeams({ project: row.project }));
    if (from) filtered = filtered.filter((row) => row.timestamp && row.timestamp >= from);
    if (toExclusive) filtered = filtered.filter((row) => row.timestamp && row.timestamp <= toExclusive);
    if (qualitySet) filtered = filtered.filter((row) => qualitySet.has(row.quality ?? 'normal'));
    // excludeKind (e.g. 'progress') drops mid-turn snapshot rows when the user
    // unchecks them. Comma-separated list supported; rows with no kind always pass.
    if (excludeKind) {
      const excl = new Set(String(excludeKind).split(',').map((s) => s.trim()).filter(Boolean));
      filtered = filtered.filter((row) => !(row.kind && excl.has(row.kind)));
    }
    if (qLower) {
      filtered = filtered.filter((row) =>
        typeof row.content === 'string' && row.content.toLowerCase().includes(qLower)
      );
    }
    return filtered;
    };

    const { rows: filtered, partial } = await historyRows('Observation', from, offset + limit, (es) => narrow(toRows(es)));
    // Sort newest-first to match SQLite handler's `ORDER BY created_at DESC`.
    filtered.sort((a, b) => (b.timestamp ?? '').localeCompare(a.timestamp ?? ''));
    const total = filtered.length;
    const data = filtered.slice(offset, offset + limit);

    res.json({
      data,
      total,
      limit,
      offset,
      _metadata: historyMetadata(partial),
    });
  } catch (err) {
    process.stderr.write(`[obs-api] /api/coding/observations error: ${err.message}\n`);
    res.status(500).json({ error: 'Failed to query observations' });
  }
});

/**
 * A cold-store digest row (ObservationExporter shape) in the dashboard's
 * contract. Shared by /api/coding/digests and the insight lineage route.
 */
function coldDigestToLegacy(r) {
  return {
    id: r.id,
    date: r.date,
    theme: typeof r.theme === 'string' ? r.theme : '',
    summary: typeof r.summary === 'string' ? r.summary : '',
    // Prefer the first NON-EMPTY array among the three legal carriers.
    // Pre-fix-7ab1f9cd8 exports stored only the nested `metadata.observation_ids`;
    // those rows are now ghosts in digests.json whose top-level field is
    // [] but whose metadata still has the original link list. Falling
    // back to metadata.observation_ids prevents the dashboard from
    // rendering them as "0 obs" while the eviction script catches up.
    observationIds: (
      (Array.isArray(r.observation_ids) && r.observation_ids.length > 0 ? r.observation_ids : null)
      ?? (Array.isArray(r.observationIds) && r.observationIds.length > 0 ? r.observationIds : null)
      ?? (r.metadata && Array.isArray(r.metadata.observation_ids) ? r.metadata.observation_ids : [])
    ),
    agents: Array.isArray(r.agents) ? r.agents : [],
    filesTouched: Array.isArray(r.files_touched) ? r.files_touched : (Array.isArray(r.filesTouched) ? r.filesTouched : []),
    quality: typeof r.quality === 'string' ? r.quality : 'normal',
    createdAt: r.created_at || r.createdAt || '',
    project: typeof r.project === 'string' ? r.project : 'unknown',
  };
}

// /api/coding/digests — replaces SQLite /api/digests.
// Query params preserved: date, from, to, q, project, limit, offset.
//
// Reads the store, like /api/coding/observations.
app.get('/api/coding/digests', async (_req, res) => {
  try {
    const req = _req;
    const { date, from, to, q, project } = req.query;
    const { limit, offset } = parseLimitOffset(req);

    if (!_kmStoreReady || !_kmStore) {
      return res.status(503).json({ error: 'Knowledge graph store not ready' });
    }

    const qLower = q ? String(q).toLowerCase() : null;

    const narrow = (rows) => {
    let filtered = rows;
    if (date) filtered = filtered.filter((row) => row.date === date);
    if (from) filtered = filtered.filter((row) => row.date && row.date >= from);
    if (to) filtered = filtered.filter((row) => row.date && row.date <= to);
    if (project) filtered = filtered.filter((row) => row.project === project);
    const inTeams = teamsFilterOf(req);
    if (inTeams) filtered = filtered.filter((row) => inTeams({ project: row.project }));
    if (qLower) {
      filtered = filtered.filter((row) =>
        (typeof row.theme === 'string' && row.theme.toLowerCase().includes(qLower)) ||
        (typeof row.summary === 'string' && row.summary.toLowerCase().includes(qLower))
      );
    }
    return filtered;
    };

    // A digest lists its observations by graph id (history-rows.js), resolved
    // against the observations in the same scope the digests came from.
    const toRows = async (entities, since) => {
      const obsIndex = observationIdIndex(await _kmStore.findByOntologyClass('Observation', since ? { since } : undefined));
      return entities.map((e) => coldDigestToLegacy(digestRow(e, obsIndex)));
    };
    const { rows: filtered, partial } = await historyRows('Digest', from || date, offset + limit, narrow, toRows);
    // Newest-first by date — matches SQLite `ORDER BY date DESC, created_at DESC`.
    filtered.sort((a, b) => (b.date ?? '').localeCompare(a.date ?? ''));
    const total = filtered.length;
    const data = filtered.slice(offset, offset + limit);

    res.json({
      data,
      total,
      limit,
      offset,
      _metadata: historyMetadata(partial),
    });
  } catch (err) {
    process.stderr.write(`[obs-api] /api/coding/digests error: ${err.message}\n`);
    res.status(500).json({ error: 'Failed to query digests' });
  }
});

// /api/coding/insights — replaces SQLite /api/insights.
// Query params preserved: topic, q, project, includeArchived, limit, offset.
// The legacy handler returned `{data, total}` (no limit/offset because
// insights are scarce); we keep the same envelope but include limit+offset
// to match the Pitfall 2 typed-view contract that Plan 02's test asserts.
app.get('/api/coding/insights', async (_req, res) => {
  try {
    if (!_kmStoreReady || !_kmStore) {
      return res.status(503).json({ error: 'Knowledge graph store not ready' });
    }
    const req = _req;
    const { topic, q, project, includeArchived, evidence, evidenceFor } = req.query;
    const { limit, offset } = parseLimitOffset(req, TYPED_VIEW_DEFAULT_LIMIT, INSIGHTS_MAX_LIMIT);

    const entities = await collectByOntologyClass('Insight');
    // Evidence rows (old topic insights a key insight was built from, marked
    // `metadata.evidenceFor`) are out of the list by default — the KB a person
    // maintains is the key insights. `evidence=include` lists everything;
    // `evidenceFor=<key id>` lists the evidence behind one key insight.
    const evidenceCountOf = new Map();
    for (const e of entities) {
      const k = isEvidenceInsight(e.metadata);
      if (k) evidenceCountOf.set(k, (evidenceCountOf.get(k) ?? 0) + 1);
    }
    // For insights we also need access to the underlying metadata.archivedAt
    // (legacy behaviour: archived insights are hidden by default). The
    // reshaper drops metadata, so we keep a parallel array of the original
    // entities and zip the archive flag onto each row before filtering.
    const reshaped = entities.map((entity) => {
      const legacy = insightToLegacy(entity);
      // Use the km-core UUID key as the public id (insightToLegacy defaults to
      // `legacyId?.id ?? id`, which surfaces topic-strings or null for online
      // insights — breaking the dashboard deep-link `#insight-<id>`). Every
      // km-core key IS a UUID, so this gives a stable, anchor-safe id for all
      // insights. resynthesize already resolves a km-core-key id via its
      // getEntity fallback. legacyId stays intact for cross-ref/migration use.
      legacy.id = entity.id;
      const m = (entity.metadata ?? {});
      legacy.evidenceFor = isEvidenceInsight(m);
      if (m.keyInsight === true) {
        // The page shows the whole document; `metadata.summary` is the compact
        // form sized for injection.
        legacy.keyInsight = true;
        legacy.node = typeof m.node === 'string' ? m.node : null;
        legacy.area = typeof m.area === 'string' ? m.area : null;
        legacy.needsReview = m.needsReview === true;
        legacy.pathCheck = m.pathCheck ?? null;
        legacy.evidenceCount = evidenceCountOf.get(entity.id) ?? 0;
        if (typeof entity.description === 'string' && entity.description) legacy.summary = entity.description;
      }
      return { legacy, archivedAt: m.archivedAt ?? null, meta: m };
    });

    const qLower = q ? String(q).toLowerCase() : null;
    let filtered = reshaped;
    if (includeArchived !== 'true') {
      filtered = filtered.filter((row) => row.archivedAt === null || row.archivedAt === undefined);
    }
    if (evidenceFor) filtered = filtered.filter((row) => row.legacy.evidenceFor === String(evidenceFor));
    else if (evidence !== 'include') filtered = filtered.filter((row) => !row.legacy.evidenceFor);
    if (topic) filtered = filtered.filter((row) => row.legacy.topic === topic);
    if (project) filtered = filtered.filter((row) => row.legacy.project === project);
    const inTeams = teamsFilterOf(req);
    if (inTeams) filtered = filtered.filter((row) => inTeams(row.meta));
    if (qLower) {
      filtered = filtered.filter((row) =>
        (typeof row.legacy.topic === 'string' && row.legacy.topic.toLowerCase().includes(qLower)) ||
        (typeof row.legacy.summary === 'string' && row.legacy.summary.toLowerCase().includes(qLower))
      );
    }

    // Sort by confidence DESC, then last_updated DESC — matches SQLite.
    filtered.sort((a, b) => {
      const c = (b.legacy.confidence ?? 0) - (a.legacy.confidence ?? 0);
      if (c !== 0) return c;
      return (b.legacy.last_updated ?? '').localeCompare(a.legacy.last_updated ?? '');
    });
    const total = filtered.length;
    const data = filtered.slice(offset, offset + limit).map((row) => row.legacy);

    res.json({
      data,
      total,
      limit,
      offset,
      _metadata: { fromColdStore: false, source: 'km-core' },
    });
  } catch (err) {
    process.stderr.write(`[obs-api] /api/coding/insights error: ${err.message}\n`);
    res.status(500).json({ error: 'Failed to query insights' });
  }
});

// /api/coding/insights/:id/lineage — what an insight was built from: its
// digests (resolved from metadata.digest_ids) and, per digest, the
// observation ids it consolidated. `:id` is the km-core id the list above
// returns, or a legacy insight id. `missing` lists digest ids found in
// neither the cold store nor the graph, so a short list is told apart from
// a lost link.
app.get('/api/coding/insights/:id/lineage', async (req, res) => {
  try {
    if (!_kmStoreReady || !_kmStore) {
      return res.status(503).json({ error: 'Knowledge graph store not ready' });
    }
    const id = String(req.params.id);
    const insight = (await _kmStore.getEntity(id))
      ?? (await _kmStore.findByLegacyId({ system: 'A', id }));
    if (!insight || (insight.ontologyClass ?? insight.entityType) !== 'Insight') {
      return res.status(404).json({ error: `no insight ${id}` });
    }
    const digestIds = digestIdsOf(insight);
    // The store holds every digest (nothing is pruned); insights name them by
    // legacy id, newer ones possibly by graph id. `kmId` is the graph id the
    // insight's synthesizedFrom edge points at.
    const wanted = new Set(digestIds);
    const obsIndex = observationIdIndex(await _kmStore.findByOntologyClass('Observation'));
    const digests = [];
    const missing = [];
    for (const digestId of wanted) {
      const inGraph = (await _kmStore.findByLegacyId({ system: 'A', id: digestId })) ?? (await _kmStore.getEntity(digestId));
      if (inGraph && (inGraph.ontologyClass ?? inGraph.entityType) === 'Digest') {
        digests.push({ ...coldDigestToLegacy(digestRow(inGraph, obsIndex)), kmId: inGraph.id });
      } else {
        missing.push(digestId);
      }
    }
    digests.sort((a, b) => (b.date ?? '').localeCompare(a.date ?? ''));
    res.json({
      insight: { id: insight.id, topic: insight.metadata?.topic ?? insight.name },
      digests,
      missing,
      observationCount: new Set(digests.flatMap((d) => d.observationIds)).size,
    });
  } catch (err) {
    process.stderr.write(`[obs-api] /api/coding/insights/:id/lineage error: ${err.message}\n`);
    res.status(500).json({ error: 'Failed to read insight lineage' });
  }
});

// POST /api/kb/insights/link-digests — backfill the synthesizedFrom edges
// (Insight → Digest) for every insight, from its metadata.digest_ids. New
// insights get them from the consolidator; this covers the ones written
// before it did. Idempotent. Body: { dryRun?: boolean }. Thin client:
// scripts/kb-link-insight-digests.mjs.
app.post('/api/kb/insights/link-digests', express.json(), async (req, res) => {
  try {
    if (!_kmStoreReady || !_kmStore) {
      return res.status(503).json({ error: 'Knowledge graph store not ready' });
    }
    res.json(await linkAllInsightsToDigests(_kmStore, { dryRun: req.body?.dryRun === true }));
  } catch (err) {
    process.stderr.write(`[obs-api] /api/kb/insights/link-digests error: ${err.message}\n`);
    res.status(500).json({ error: 'Failed to link insights to digests' });
  }
});

// POST /api/kb/digests/link-observations — infer the derivedFrom edges
// (Digest → Observation) that imported digests lost: their cited observation
// ids were re-keyed. Matches by project, day and text; reports precision and
// recall measured on the digests whose edges are known. Dry run unless
// { dryRun: false }. Thin client: scripts/kb-link-digest-observations.mjs.
app.post('/api/kb/digests/link-observations', express.json(), async (req, res) => {
  try {
    if (!_kmStoreReady || !_kmStore) {
      return res.status(503).json({ error: 'Knowledge graph store not ready' });
    }
    res.json(await linkAllDigestsToObservations(_kmStore, { dryRun: req.body?.dryRun !== false }));
  } catch (err) {
    process.stderr.write(`[obs-api] /api/kb/digests/link-observations error: ${err.message}\n`);
    res.status(500).json({ error: 'Failed to link digests to observations' });
  }
});

// ── Phase 55 Plan 06 Task 3: SSE /api/coding/observations/stream ──────────
//
// Broadcasts every successful observation write to all connected HTTP
// clients via the process-wide `subscribeObservationWritten` bus
// (ObservationWriter.js, added in Plan 55-06). Each client gets a single
// long-lived response; each emit becomes a `data: <json>\n\n` frame.
//
// `req.on('close')` releases the listener slot — verified by the Plan 55-06
// integration test (`obs-api.coding-observations-stream.test.js`).
// SSE handler reference: integrations/semantic-analysis/src/sse-server.ts:136.
app.get('/api/coding/observations/stream', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  // Allow the unified-viewer dev server (any localhost origin) to consume
  // this stream — the global localOnly() middleware already sets
  // Access-Control-Allow-Origin for loopback origins, but SSE clients sometimes
  // require a flushed-headers signal before they treat the connection as
  // "open" (Chrome's EventSource impl).
  res.flushHeaders();

  const send = (obs) => {
    try {
      res.write(`data: ${JSON.stringify(obs)}\n\n`);
    } catch (err) {
      // The connection has gone away mid-frame — log once and let the
      // req.on('close') unsubscribe path clean up.
      process.stderr.write(`[obs-api] SSE write failed (non-fatal): ${err.message}\n`);
    }
  };

  let unsubscribe;
  try {
    unsubscribe = subscribeObservationWritten(send);
  } catch (err) {
    process.stderr.write(`[obs-api] SSE subscribe failed: ${err.message}\n`);
    res.end();
    return;
  }
  req.on('close', () => {
    try { unsubscribe(); } catch { /* idempotent */ }
  });
});

// ── Phase 55 Plan 06 Task 3: GET /api/coding/lsl/sessions ─────────────────
//
// Walks each repo's LSL history directory (lib/history/paths.cjs:
// `<repo>/.coding/history`). Parses the Phase 51 filename convention:
//   {YYYY-MM-DD}_{HHMM-HHMM}[-{idx}][_S{slot}-{sub-idx}-{sub-hash}][_partN]_{hash}.{md,jsonl}
// per `.planning/phases/51-.../51-CONTEXT.md`. For each session, derives:
//   - `id` from the hash group
//   - `startAt`/`endAt` from the HHMM-HHMM range (UTC ISO via the date prefix)
//   - `observationCount` + `entityIds` via km-core findByLegacyId on the sid
//     (best-effort; empty array when the writer has not yet associated entities).
//
// Hard caps: ?limit defaults to 200, max 500. ?since defaults to last 7d.
// Malformed ?since silently falls back to the 7d default (T-55-06-03 mitigation —
// the parameter is NEVER used as a filesystem path component).
const LSL_DEFAULT_LIMIT = 200;
const LSL_MAX_LIMIT = 500;
const LSL_DEFAULT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

const LSL_FILE_REGEX = new RegExp(
  '^(\\d{4}-\\d{2}-\\d{2})'   // date
  + '_(\\d{4})-(\\d{4})'      // HHMM-HHMM
  + '(?:-(\\d+))?'             // optional -idx (sub-agent variant 1)
  + '(?:_S(\\d+)-(\\d+)-([^_]+))?' // optional _S{slot}-{sub-idx}-{sub-hash} (variant 2)
  + '(?:-part\\d+)?'           // optional -partN
  + '_([A-Za-z0-9]+)\\.(?:md|jsonl)$' // _<hash>.<supported transcript format>
);

function* _walkLslDir(rootDir, seenStems = new Set()) {
  let entries;
  try {
    entries = fs.readdirSync(rootDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      yield* _walkLslDir(full, seenStems);
    } else if (
      entry.isFile()
      && (entry.name.endsWith('.md') || entry.name.endsWith('.jsonl'))
      && entry.name !== 'README.md'
    ) {
      // During the format migration, some tranches exist in both formats.
      // They describe the same session window and must produce one tick.
      const stem = full.replace(/\.(?:md|jsonl)$/, '');
      if (seenStems.has(stem)) continue;
      seenStems.add(stem);
      yield full;
    }
  }
}

function _parseLslFilename(basename) {
  const m = LSL_FILE_REGEX.exec(basename);
  if (!m) return null;
  const [, date, startHHMM, endHHMM, , , , subHash, hash] = m;
  // 2026-06-12: LSL filenames use the writer's LOCAL time (CEST, etc.) —
  // NOT UTC. The prior parser stamped them with a trailing 'Z' which
  // mis-bucketed every session by the local-tz offset (entities created
  // at 05:00 UTC ended up in a "07:00 UTC" bucket on a CEST host). Parse
  // as local time and convert to UTC ISO via toISOString().
  const startHH = startHHMM.slice(0, 2);
  const startMM = startHHMM.slice(2, 4);
  const endHH = endHHMM.slice(0, 2);
  const endMM = endHHMM.slice(2, 4);
  const startLocal = new Date(`${date}T${startHH}:${startMM}:00`);
  const endLocal = new Date(`${date}T${endHH}:${endMM}:00`);
  if (Number.isNaN(startLocal.getTime()) || Number.isNaN(endLocal.getTime())) return null;
  const startAt = startLocal.toISOString();
  const endAt = endLocal.toISOString();
  // Session id prefers the explicit sub-agent hash when present; otherwise
  // the parent-session hash from the filename.
  const id = subHash || hash;
  return { id, startAt, endAt };
}

app.get('/api/coding/lsl/sessions', async (req, res) => {
  try {
    const rawLimit = parseInt(req.query.limit, 10);
    const limit = Math.min(
      Math.max(Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : LSL_DEFAULT_LIMIT, 1),
      LSL_MAX_LIMIT,
    );
    // T-55-06-03 mitigation: parse ?since as ISO via new Date; if NaN, fall
    // back to "last 7 days" silently. The string is never used as a path.
    let sinceMs;
    const sinceStr = typeof req.query.since === 'string' ? req.query.since : '';
    const sinceDate = sinceStr ? new Date(sinceStr) : null;
    if (sinceDate && Number.isFinite(sinceDate.getTime())) {
      sinceMs = sinceDate.getTime();
    } else {
      sinceMs = Date.now() - LSL_DEFAULT_WINDOW_MS;
    }
    const sinceISO = new Date(sinceMs).toISOString();

    // T6: every discovered repo's transcripts, not only the tools repo's —
    // each session tagged with its repo's project, and `?teams=` keeping the
    // repos of the selected teams. OBSERVATIONS_LSL_HISTORY_DIR (tests) pins
    // one dir, untagged, as before.
    const inTeams = teamsFilterOf(req);
    const historyDirs = [];
    if (process.env.OBSERVATIONS_LSL_HISTORY_DIR) {
      historyDirs.push({ dir: process.env.OBSERVATIONS_LSL_HISTORY_DIR, project: null });
    } else {
      const seenDirs = new Set();
      let repos = [];
      try { repos = discoveredProjects({ codingRoot: REPO_ROOT, marker: 'history' }); } catch { /* none */ }
      if (!repos.some((r) => path.resolve(r.path) === path.resolve(REPO_ROOT))) repos.unshift({ path: REPO_ROOT });
      for (const r of repos) {
        const dir = repoHistoryDir(r.path);
        let real;
        try { real = fs.realpathSync(dir); } catch { continue; }
        if (seenDirs.has(real)) continue;
        seenDirs.add(real);
        let project;
        try { project = _teamsConfigT6.projectIdFor(r.hostPath || r.path); } catch { project = path.basename(r.path); }
        if (inTeams && !inTeams({ project })) continue;
        historyDirs.push({ dir, project });
      }
    }

    const nowMs = Date.now();

    // 2026-06-12: real per-bucket observation count + entityIds. Previously
    // we only ran findByLegacyId for the session prefix (which finds the
    // session ENTITY itself, not the observations created during the hour
    // bucket), so observationCount was always 0 or 1 and entityIds was at
    // most one. Now we pre-scan all km-core entities once, group by hour
    // bucket of their createdAt + project team, and look up per file.
    // O(n) scan with O(1) lookup — for ~900 entities this is sub-ms.
    // 2026-06-12: switched from hour-slice bucketing to RANGE-MATCH
    // aggregation. LSL file timestamps are parsed local→UTC; entities'
    // createdAt is already UTC. Their UTC hours don't align when the
    // host TZ is non-UTC, so slice(0,13) buckets diverged. Instead we
    // pre-scan all entities into a sorted list, then for each parsed
    // LSL session do a linear scan to find entities whose createdAt
    // falls in [startAt, endAt). For ~900 entities × ~200 sessions
    // that's ~180k comparisons — sub-ms.
    const TYPE_RANK = (t) => {
      if (t === 'Insight') return 0;
      if (t === 'Observation' || t === 'Digest') return 9;
      return 5;
    };
    const HIDDEN_FROM_VIEWER = new Set(['Observation', 'Digest']);
    // Writers that mean "a human or a batch job put this here", as opposed to
    // the online consolidator's 'auto'/'online'. Keep in step with the graph's
    // own predicate in unified-viewer/src/graph/color-fallback.ts, which
    // treats everything outside {auto, online} as batch.
    const BATCH_SOURCES = new Set(['manual', 'wave-analysis']);
    const allEnts = []; // [{id, type, hidden, createdMs}]
    try {
      if (_kmStoreReady && _kmStore && _kmStore.graph) {
        const graph = _kmStore.graph;
        for (const id of graph.nodes()) {
          const attrs = graph.getNodeAttributes(id);
          const created = attrs.createdAt
            || (attrs.metadata && attrs.metadata.createdAt);
          if (typeof created !== 'string') continue;
          const createdMs = Date.parse(created);
          if (!Number.isFinite(createdMs)) continue;
          allEnts.push({
            id,
            project: projectOf(attrs.metadata),
            type: attrs.entityType,
            hidden: HIDDEN_FROM_VIEWER.has(attrs.entityType)
              || (typeof attrs.name === 'string' && attrs.name.startsWith('[Raw]')),
            createdMs,
            // Phase 61 Plan 01 (D-07): provenance bucket for bi-source tick
            // coloring. Source location varies (Pitfall 3) — prefer the
            // nested metadata.source, fall back to a top-level attrs.source.
            source: (attrs.metadata && attrs.metadata.source) ?? attrs.source,
          });
        }
      }
    } catch (err) {
      process.stderr.write(`[obs-api] /api/coding/lsl/sessions bucket scan failed: ${err.message}\n`);
    }
    // Keyed by session-startAt ISO so we can look it up below in the
    // file-walk loop.
    const entitiesBySessionStart = new Map();
    // 2026-06-12: every tick must be clickable. Return ALL entityIds in
    // the bucket, sorted by TYPE_RANK so the FIRST one is the best
    // selection target — Insights bubble up; if none, the user gets the
    // top non-stream entity; if still none, an Observation. The graph
    // won't react when the selected entity is hidden (Observation/
    // Digest), but the right panel still shows its content so the user
    // can read what was captured during that session.
    // A session's entities are those created in its window IN ITS PROJECT
    // (case-insensitive; an untagged dir matches every project, as before).
    const aggregateForRange = (startMs, endMs, project = null) => {
      const want = project ? String(project).toLowerCase() : null;
      const matches = allEnts.filter(
        (e) => e.createdMs >= startMs && e.createdMs < endMs
          && (!want || (e.project && String(e.project).toLowerCase() === want)),
      );
      matches.sort((a, b) => TYPE_RANK(a.type) - TYPE_RANK(b.type));
      return {
        entityIds: matches.map((x) => x.id),
        totalCount: matches.length,
        // Phase 61 Plan 01 (D-09): any matched entity from a BATCH writer
        // marks the whole session 'batch'; pure online/auto/null windows
        // (incl. empty) default to 'online'. Order-independent, no tie-break.
        //
        // 'wave-analysis' belongs here and was missing: the UKB batch run
        // stamps metadata.source='wave-analysis', not 'manual' (only 90 of
        // the hierarchy nodes carry 'manual'’s sibling stamp). A window
        // containing nothing but wave-analysis output therefore fell through
        // to 'online' and the timeline painted a batch run pink — exactly the
        // "auto-learned" label the operator questioned. The viewer's own
        // contract already said so (useLslSessions.ts: "'batch' = any matched
        // entity tagged manual/wave-analysis"); only this predicate disagreed.
        source: matches.some((m) => BATCH_SOURCES.has(m.source)) ? 'batch' : 'online',
      };
    };

    const sessions = [];
    for (const { dir: historyDir, project } of historyDirs) for (const file of _walkLslDir(historyDir)) {
      const parsed = _parseLslFilename(path.basename(file));
      if (!parsed) continue;
      if (parsed.startAt < sinceISO) continue;
      // Currently-running heuristic: when endAt is in the future, surface
      // null so the unified-viewer LslTimelineStrip renders the live pulse.
      const endAtRaw = parsed.endAt;
      const endAt = Date.parse(endAtRaw) > nowMs ? null : endAtRaw;
      // 2026-06-12: RANGE match — find entities created within
      // [startAt, endAt) (or [startAt, now) when still running).
      const startMs = Date.parse(parsed.startAt);
      const endMs = endAt ? Date.parse(endAt) : Date.now() + 1;
      const { entityIds, totalCount, source } =
        (Number.isFinite(startMs) && Number.isFinite(endMs))
          ? aggregateForRange(startMs, endMs, project)
          : { entityIds: [], totalCount: 0, source: 'online' };
      // Persist for the client side (debug / future per-session API).
      entitiesBySessionStart.set(parsed.startAt, entityIds);
      sessions.push({
        id: parsed.id,
        ...(project ? { project } : {}),
        startAt: parsed.startAt,
        endAt,
        observationCount: totalCount,
        entityIds,
        // Phase 61 Plan 01 (D-07/D-09): 'online' | 'batch' provenance bucket.
        source,
      });
    }
    sessions.sort((a, b) => (b.startAt > a.startAt ? 1 : b.startAt < a.startAt ? -1 : 0));
    const sliced = sessions.slice(0, limit);
    // Phase 61 Plan 01 (D-02): `total` is the full pre-slice session count
    // (M) so the unified-viewer strip can render an honest "N of M" badge
    // when the array is capped at `limit` (N). `limit` echoes the applied
    // cap so the client need not hard-code it. No second query/count walk —
    // sessions.length reuses the existing O(files) directory walk.
    res.json({ success: true, data: { sessions: sliced, total: sessions.length, limit } });
  } catch (err) {
    process.stderr.write(`[obs-api] /api/coding/lsl/sessions error: ${err.message}\n`);
    res.status(500).json({ success: false, error: 'Failed to list LSL sessions' });
  }
});

// ---------------------------------------------------------------------------
// UKB workflows — run IN-PROCESS on the single-owner km-core store.
//
// Same reasoning as the LSL resolver above. This process is the knowledge
// graph's single writer (it has KeepAlive=true and a coordinator auto-heal),
// so a wave-analysis run (the full, or "batch", analysis of the repo)
// comes here and borrows the open store rather than opening its own.
//
// ONE LOCK ACROSS ALL OF THEM. The workflow state machine is module-level
// singleton state and workflow-progress.json (workflowDir()) has a single writer, so two
// runs at once corrupt both the file and the dashboard's view of it. A request
// for the workflow already running attaches to it; a request for a DIFFERENT
// workflow gets 409 naming the run in flight — never a 202 for a workflow that
// is not the one running.
//
// Fire-and-forget with a 202, like /api/consolidation/run: a full run is tens
// of minutes, far past any reverse-proxy timeout. Progress and the terminal
// state land in workflow-progress.json, which the dashboard already
// polls; /api/workflows/<name>/status reports this process's view.
// ---------------------------------------------------------------------------
const WORKFLOW_PROGRESS_FILE = path.join(workflowDir(), 'workflow-progress.json');
const SA_DIST = '../integrations/semantic-analysis/dist';

// The tenant every entity a run writes is stamped with. tools.ts always sends
// one; a caller that does not gets the strict resolver, never a guess.
async function resolveRunTenant(team) {
  if (team) return team;
  const { requireTenant } = await import(`${SA_DIST}/scope.js`);
  return requireTenant(REPO_ROOT);
}

// Explicit on purpose: obs-api runs only workflows somebody added here, so an
// HTTP caller cannot reach whatever else the submodule happens to define. Each
// runner never throws on a failed run — it writes the terminal state itself.
// Imported lazily so a broken or unbuilt semantic-analysis dist cannot stop
// obs-api from starting — it only breaks these endpoints.
const WORKFLOW_RUNNERS = {
  'wave-analysis': async (store, body) => {
    const { runWaveAnalysis } = await import(`${SA_DIST}/run-wave-analysis.js`);
    return runWaveAnalysis({
      repositoryPath: REPO_ROOT,
      team: await resolveRunTenant(body.team),
      progressFile: WORKFLOW_PROGRESS_FILE,
      kmStore: store,
      config: body.config,
      logLine: (m) => process.stderr.write(`[obs-api] ${m}\n`),
    });
  },
};

let _workflowRun = null;     // { workflow, jobId, startedAt, promise } while one is in flight
let _workflowJobId = 0;      // monotonic across all workflows, surfaced in the 202
const _workflowLast = {};    // workflow -> { jobId, finishedAt, result }

/**
 * Start `workflow`, attach to it if it is already running, or refuse because a
 * different one is. Returns { outcome: 'started'|'attached'|'conflict', run }.
 */
function startWorkflowRun(workflow, body) {
  if (_workflowRun) {
    return { outcome: _workflowRun.workflow === workflow ? 'attached' : 'conflict', run: _workflowRun };
  }

  const jobId = ++_workflowJobId;
  const run = { workflow, jobId, startedAt: new Date().toISOString(), promise: null };
  _workflowRun = run;

  run.promise = (async () => {
    const store = await ensureKMStore();
    if (!store) throw new Error('Knowledge graph store not ready');
    // Every LLM call the run makes is spent on the repo it analyses: scope that
    // project to the run's async call tree, so token_usage.project is set
    // without threading it through every agent — and without leaking onto the
    // consolidator's calls, which this same process makes concurrently.
    const { withLlmProject } = await import(`${SA_DIST}/agents/llm-project-context.js`);
    let project = '';
    try { project = _teamsConfigT6.projectIdFor(REPO_ROOT); } catch { project = path.basename(REPO_ROOT); }
    // KM roadmap P1: a run's writes are one changeset group (`<workflow>-<jobId>`),
    // reviewable together. They apply as the run goes — a run reads back what
    // it wrote (anchor pass, relations to its own Components), so holding part
    // of it mid-run would break it. Holding a whole run is the evaluation
    // gate's job (P4), not the per-op policy's.
    const runStore = writeStore(store, {
      source: workflow === 'wave-analysis' ? 'wave-analysis' : 'consolidation',
      groupId: `${workflow}-${jobId}`,
      rationale: `${workflow} run ${jobId}`,
      provenance: { model: workflow, runId: `${workflow}-${jobId}` },
    });
    return withLlmProject(project, () => WORKFLOW_RUNNERS[workflow](runStore, body || {}));
  })()
    .then((result) => {
      _workflowLast[workflow] = { jobId, finishedAt: new Date().toISOString(), result };
      return result;
    })
    .catch((err) => {
      // Only reached when the run could not start (store, import, tenant); a
      // failed run resolves with success:false. Swallowed here so a failed
      // start is not an unhandledRejection; the status route reports it.
      _workflowLast[workflow] = {
        jobId,
        finishedAt: new Date().toISOString(),
        result: { success: false, error: err.message },
      };
      process.stderr.write(`[obs-api] ${workflow} async error: ${err.message}\n`);
    })
    .finally(() => {
      _workflowRun = null;
    });

  return { outcome: 'started', run };
}

function describeRun(run) {
  return run ? { workflow: run.workflow, jobId: run.jobId, startedAt: run.startedAt } : null;
}

for (const workflow of Object.keys(WORKFLOW_RUNNERS)) {
  /**
   * POST /api/workflows/<workflow>/run — start a run on the owned store.
   * Body: { team?: string, parameters?: object, config?: RunConfig }
   * 202 started or attached (same workflow in flight); 409 when a different
   * workflow holds the lock.
   */
  app.post(`/api/workflows/${workflow}/run`, (req, res) => {
    if (_shuttingDown) {
      return res.status(503).json({ success: false, error: 'Server is shutting down' });
    }
    const { outcome, run } = startWorkflowRun(workflow, req.body);
    if (outcome === 'conflict') {
      return res.status(409).json({
        success: false,
        error: `${run.workflow} is running (job ${run.jobId}, started ${run.startedAt}); ` +
          `${workflow} was not started. Workflows share one progress file and run one at a time.`,
        running: describeRun(run),
      });
    }
    res.status(202).json({
      success: true,
      accepted: true,
      attached: outcome === 'attached',
      workflow,
      jobId: run.jobId,
      startedAt: run.startedAt,
      progressFile: WORKFLOW_PROGRESS_FILE,
    });
  });

  /**
   * GET /api/workflows/<workflow>/status — this process's view of the run.
   * `running` is about THIS workflow; `activeWorkflow` names whichever run
   * holds the lock, which is what a script about to write the same rows needs.
   */
  app.get(`/api/workflows/${workflow}/status`, (_req, res) => {
    const mine = _workflowRun?.workflow === workflow ? _workflowRun : null;
    const last = _workflowLast[workflow] || null;
    res.json({
      success: true,
      data: {
        running: !!mine,
        jobId: mine ? mine.jobId : (last ? last.jobId : null),
        startedAt: mine ? mine.startedAt : null,
        finishedAt: last ? last.finishedAt : null,
        lastResult: last ? last.result : null,
        activeWorkflow: describeRun(_workflowRun),
      },
    });
  });
}

/**
 * POST /api/workflows/cancel — cancel whichever workflow holds the lock.
 *
 * The cancel has to happen IN this process. The run checks the state machine
 * module it shares with this file, not the progress file, so the dashboard's
 * file rewrite cannot reach it — there is no runner PID to kill either. Worse,
 * the rewrite clears stepPaused, which a paused single-step run reads as
 * "Step", so a file-only cancel advanced the run it meant to stop.
 *
 * 202 while the run winds down: the lock is released when it settles, at the
 * next step boundary. 200 with cancelled:false when nothing is running.
 */
app.post('/api/workflows/cancel', async (req, res) => {
  const run = _workflowRun;
  if (!run) {
    return res.json({ success: true, cancelled: false, reason: 'no workflow is running' });
  }
  try {
    const { dispatch } = await import(`${SA_DIST}/workflow-state-machine.js`);
    dispatch({ type: 'cancel', reason: (req.body || {}).reason || 'Cancelled via obs-api' });
  } catch (err) {
    // InvalidTransitionError: the run is already terminal and about to settle.
    if (err?.name !== 'InvalidTransitionError') {
      return res.status(500).json({ success: false, error: err.message, running: describeRun(run) });
    }
  }
  res.status(202).json({ success: true, cancelled: true, running: describeRun(run) });
});

// Phase 44 Plan 14 — guard auto-listen so the integration test
// (tests/integration/obs-api.legacy-endpoints.km-core.test.js) can
// import this module without triggering a real :12436 bind. The test
// sets OBSERVATIONS_API_NO_AUTOSTART=1, then drives the exported `app`
// directly via supertest-style in-process fetch.
const _autostart = process.env.OBSERVATIONS_API_NO_AUTOSTART !== '1';

// Embeds knowledge that reached the graph without a local write (hydrate of a
// pulled export, /api/kb/reload) — lib/kb/embed-index.mjs. Server only: tests
// drive the app with autostart off and must not spawn an embedding pass.
const _embedIndex = _autostart
  ? createIndexScheduler({ script: path.join(REPO_ROOT, 'dist', 'embedding', 'backfill.js') })
  : null;
const server = _autostart
  // Loopback only, BOTH families (lib/network/local-only.mjs), plus docker0 on
  // native Linux. Binding every interface ('::') published the unauthenticated
  // knowledge store to the LAN. Containers still reach it: Docker Desktop
  // forwards host.docker.internal to the host's loopback.
  //
  // Both families matter: browsers resolve `localhost` to ::1 first. Bound to
  // IPv4 only, nothing answered there, so every browser request to
  // http://localhost:12436 hung while curl (which falls back to IPv4 fast)
  // and http://127.0.0.1:12436 both worked. The unified viewer's default
  // endpoint is `http://localhost:12436` (system-endpoints.ts), so its graph
  // queries never completed and it sat on "Loading coding graph… · Showing 0
  // of 0 nodes" forever, with no console error and no failed request to see.
  ? listenLocal(app, PORT, (addrs) => {
      process.stderr.write(`[obs-api] listening on ${addrs.join(', ')} port ${PORT} (km-core Dolt: ${KG_DOLT_WHERE})\n`);
      // So `coding sync` reloads THIS data home's obs-api, not whatever owns the port.
      recordEndpoint({ port: PORT });
      // Warm the writer first (opens DB rw + FTS triggers + WAL), then warm
      // retrieval (fastembed model + Qdrant client) so the first POST /retrieve
      // doesn't pay a multi-second cold start.
      ensureWriter()
        .then(() => { ensureRetrieval(); ensureLslResolver(); scheduleParentSynthesis(); scheduleProjectUsage(); })
        .catch((err) => {
          process.stderr.write(`[obs-api] startup init failed: ${err.message}\n`);
        });
      // Warm km-core store (independent of SQLite writer)
      // ensureKMStore() mounts /api/v1 and starts the store services itself
      // on the first successful open — here, or on a later request's retry
      // when Dolt was not up yet.
      _storeServicesWanted = true;
      ensureKMStore()
        .then((store) => { if (store) startStoreServices(); })
        .catch((err) => {
          process.stderr.write(`[obs-api] km-core mount failed: ${err.message}\n`);
        });
    })
  : null;

/**
 * Per-repo token-usage summaries (T4b, lib/usage/project-usage.mjs): this
 * machine's token rows by project, written into each repo's learning checkout
 * (kb/usage/<user_hash>.json), where the 30-min local commit and `coding sync
 * --push` share them. obs-api writes them because it is the one process that
 * writes into repos (lib/kb/layout 'owner'). Hourly, first pass 2 min after
 * start; an unchanged summary is not rewritten.
 */
const PROJECT_USAGE_INTERVAL_MS = 60 * 60 * 1000;
// On a worker thread: the token DB read blocked every route ~2.3 s an hour on the
// main thread (event-loop-watch, 2026-12-18). A run still going skips the next.
let _projectUsageRunning = false;
async function runProjectUsage() {
  if (_projectUsageRunning) return;
  _projectUsageRunning = true;
  try {
    const userHash = UserHashGenerator.generateHash({ debug: false });
    const r = await _loopWatch.activity('project usage (worker)', () =>
      runProjectUsageInWorker({ dbPath: tokenUsageDb(), userHash, codingRoot: REPO_ROOT }));
    if (r.written?.length) {
      process.stderr.write(`[obs-api] project usage: wrote ${r.written.map((w) => w.project).join(', ')}`
        + ` (${r.unchanged.length} unchanged)\n`);
    }
  } catch (err) {
    process.stderr.write(`[obs-api] project usage export failed: ${err.message}\n`);
  } finally {
    _projectUsageRunning = false;
  }
}
function scheduleProjectUsage() {
  setTimeout(runProjectUsage, 2 * 60 * 1000).unref?.();
  setInterval(runProjectUsage, PROJECT_USAGE_INTERVAL_MS).unref?.();
}

// Export the Express app + a manual store-injector for tests. The test
// can construct a tmpdir-backed GraphKMStore, hand it to _testHooks, then
// hit the app via supertest-style requests without touching production
// state.
export const _testHooks = {
  app,
  setKMStoreForTest(store) {
    _kmStore = store;
    _curationGate = store ? createCurationGate(store) : null;
    _kmStoreReady = true;
    // Phase 55 Plan 06: legacy /api/* tests still skip /api/v1 mount via
    // the dedicated mountV1RoutesForTest hook below. Tests that need the
    // /api/v1/stats surface (or the BC /api/v1/graph/* routes) must
    // explicitly call mountV1RoutesForTest() after setKMStoreForTest.
  },
  // Phase 55 Plan 06 Task 1 — opt-in hook for tests that exercise the
  // /api/v1 surface (stats and the BC graph routes). Calls into
  // mountKMRoutes with the test-injected store, which registers the
  // canonical 15-endpoint surface (incl. /graph/connectivity + /graph/orphans).
  // Idempotent for a single test fixture; tests that wire one store per
  // `beforeAll` only need to call this once.
  mountV1RoutesForTest() {
    if (!_kmStore) {
      throw new Error('mountV1RoutesForTest called before setKMStoreForTest');
    }
    mountKMRoutes(_kmStore);
  },
  invalidateStalenessCache() {
    _stalenessCache.invalidate();
  },
  // Where per-turn KB retrieval captures land. The append/ordinal/zero-item
  // behaviour itself is unit-tested against src/retrieval/capture-store.js, which
  // needs no server fixture.
  RETRIEVAL_CAPTURES_DIR,
};

// Bounded km-core flush for shutdown. GraphKMStore.close() drains the debounced
// JSON export and commits the pending Dolt writes (every write is already a
// durable row; the close turns the debounced batch into a Dolt commit). The
// bound is for a wedged server or disk, not for normal operation.
const SHUTDOWN_STORE_CLOSE_MS = 6_000;
async function closeKmStoreForShutdown() {
  if (!_kmStore) return;
  const store = _kmStore;
  // Flip the hydration gate FIRST: a write that arrives during the flush gets a
  // 503 (which callers retry) instead of landing in a graph that is about to be
  // discarded without ever being exported.
  _kmStoreReady = false;
  const t0 = Date.now();
  let timer;
  try {
    await Promise.race([
      store.close(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out after ${SHUTDOWN_STORE_CLOSE_MS}ms`)), SHUTDOWN_STORE_CLOSE_MS);
      }),
    ]);
    process.stderr.write(`[obs-api] km-core store flushed and closed in ${Date.now() - t0}ms\n`);
  } catch (err) {
    process.stderr.write(`[obs-api] km-core store close FAILED (${err.message}) — writes since the last JSON export may be lost\n`);
  } finally {
    clearTimeout(timer);
  }
}

async function shutdown(signal) {
  // Include ppid so the next investigator can identify the SIGTERM sender —
  // this codebase has at least three places that can kill obs_api
  // (process-state-manager, health-remediation-actions, ETM-driven cleanups)
  // and the source of any given kill has historically been a guessing game.
  process.stderr.write(`[obs-api] ${signal} — shutting down (pid=${process.pid}, ppid=${process.ppid})\n`);
  if (_shuttingDown) return; // a second signal must not start a second flush
  _shuttingDown = true;

  // THE BUDGET. launchd SIGKILLs a job ExitTimeOut seconds after SIGTERM, and
  // com.coding.obs-api sets none, so the default 20s applies. Everything below
  // must finish inside it, with the store flush LAST so it sees every write:
  //   consolidation drain  ≤ 6s graceful + ≤ 4s after abort
  //   store flush          ≤ SHUTDOWN_STORE_CLOSE_MS (6s; ~0.3s measured)
  //   own hard kill        at 18s, still before launchd's
  // The drain used to be 10s + 10s, which alone could use the whole budget.
  if (_consolidationPromise) {
    process.stderr.write(`[obs-api] waiting up to 6s for in-flight consolidation to drain naturally\n`);
    const gracefulDrain = await Promise.race([
      _consolidationPromise.catch(() => 'errored').then(() => 'done'),
      new Promise((r) => setTimeout(() => r('timeout'), 6_000)),
    ]);
    if (gracefulDrain === 'timeout' && _consolidationAbort) {
      process.stderr.write(`[obs-api] graceful drain timed out — aborting LLM HTTP calls to reap orphan CLI children\n`);
      _consolidationAbort.abort(new Error('obs-api shutting down'));
      await Promise.race([
        _consolidationPromise.catch(() => { /* surfaced in handler */ }),
        new Promise((r) => setTimeout(r, 4_000)),
      ]);
    }
  }
  if (_lslResolverInterval) { clearInterval(_lslResolverInterval); _lslResolverInterval = null; }
  _clearHeartbeat();
  if (!server) {
    // No autostart (integration-test path) — nothing to close.
    return;
  }

  // Stop accepting connections, but do NOT wait for server.close()'s callback.
  // It fires only once every connection has ended, and an SSE client (the
  // viewer's /api/v1/stream) never ends one — so the teardown that used to live
  // in that callback was never reached while a viewer was open, the hard kill
  // below fired, and the km-core store was never closed. The writer leaves an
  // injected store to its owner, which is this process, so it is closed here.
  server.close();

  await closeKmStoreForShutdown();
  if (_writer) {
    try { await _writer.close?.(); } catch { /* best effort */ }
  }
  if (_pipelineStatsConsolidator) {
    try { _pipelineStatsConsolidator.close(); } catch { /* best effort */ }
    _pipelineStatsConsolidator = null;
  }
  // Plan 44-18 (Task 4) — the prior legacy SQLite shutdown handler is
  // gone. Pruner + retrieval-service freshness-rerank are km-core-only;
  // no sqlite handle remains in this process to close.
  // SIGKILL ourselves to skip Node's native destructor teardown.
  // process.exit(0) triggers the fastembed C++ cleanup path which hits a
  // libc++ mutex bug ("mutex lock failed: Invalid argument") and crashes
  // with a non-zero exit code.  SIGKILL bypasses all destructors cleanly.
  process.kill(process.pid, 'SIGKILL');
}
// Hard exit if graceful shutdown stalls — armed on the FIRST signal, and before
// launchd's own 20s SIGKILL, so the log says ours fired rather than nothing.
function armShutdownHardKill() {
  setTimeout(() => {
    process.stderr.write('[obs-api] graceful shutdown exceeded 18s — hard kill\n');
    process.kill(process.pid, 'SIGKILL');
  }, 18_000).unref();
}
if (_autostart) {
  // Skip signal handlers in test mode — Jest reuses the process for many
  // suites; installing a SIGINT/SIGTERM listener would interfere with
  // Jest's own --watch and worker lifecycle.
  process.on('SIGTERM', () => { if (!_shuttingDown) armShutdownHardKill(); shutdown('SIGTERM'); });
  process.on('SIGINT', () => { if (!_shuttingDown) armShutdownHardKill(); shutdown('SIGINT'); });
}

