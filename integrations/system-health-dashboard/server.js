#!/usr/bin/env node

/**
 * System Health Dashboard API Server
 * Provides health verification data to the dashboard frontend
 * Port: 3033 (configured in .env.ports)
 */

import express from 'express';
import { createServer, get as httpGet } from 'http';
import { WebSocketServer } from 'ws';
import { readFileSync, writeFileSync, existsSync, readdirSync, unlinkSync, watch, statSync, mkdirSync } from 'fs';
import { join, dirname, basename, resolve as resolvePath } from 'path';
import { fileURLToPath } from 'url';
import cors from 'cors';
import { spawn, execSync } from 'child_process';
import net from 'net';
import { parse as parseYaml } from 'yaml';
import { runIfMain } from '../../lib/utils/esm-cli.js';
import { readCaptures } from '../../src/retrieval/capture-store.js';
import { createRequire } from 'node:module';
import { UKBProcessManager } from '../../scripts/ukb-process-manager.js';
import { resolveScope } from '../../lib/scope/index.mjs';
import { discoveredProjects } from '../../lib/teams/discover.mjs';
import { buildViolations, summarizeViolations } from '../../lib/health/violations.mjs';
import { alignmentStats, describeAlignmentOverview } from '../../lib/align/precision.mjs';
// RetrievalService now runs in the host Observations API service. The
// dashboard's POST /api/retrieve handler is a thin HTTP forwarder (Phase 5).
// observations.db is owned by the host Observations API service; the dashboard
// no longer opens SQLite directly (Phase 5 — see scripts/observations-api-server.mjs).

const require_cjs = createRequire(import.meta.url);

const __dirname = dirname(fileURLToPath(import.meta.url));
const codingRoot = process.env.CODING_REPO || join(__dirname, '../..');

// LSL Sessions tab — see lsl-sessions.mjs for why a "session" is a CHAIN and
// why rendering reuses pi's exported shell instead of shelling out to `pi`.
import {
    listSessions as lslListSessions,
    readSession as lslReadSession,
    renderSessionHtml as lslRenderSessionHtml,
    findPromptSet as lslFindPromptSet,
    discoverProjects as lslDiscoverProjects,
} from './lsl-sessions.mjs';
import { selectBatchesForReport } from './batch-provenance.mjs';

// ---------------------------------------------------------------------------
// Code Graph VIEWER — in-memory graphify index (see /api/cgr/graph* handlers).
//
// graph.json is NetworkX node-link JSON (~62 MB, 57k nodes / 81k edges). We
// parse it ONCE, build compact indexes, and let the raw parse be GC'd. The
// cache is keyed on graph.json mtime, so a graphify re-index (which rewrites
// the file) transparently invalidates it. All of this runs in Node inside the
// coding-services container — no host Python, no submodule changes.
// ---------------------------------------------------------------------------
let GRAPH_INDEX_CACHE = null; // { mtimeMs, index } | null

// Code-graph HTML generation jobs, keyed by scope slug:
// { status: 'running'|'done'|'error', phase, error, scope, updatedAt }
const CODE_HTML_JOBS = new Map();
// Vendored vis-network UMD (Vite copies public/vendor/ → dist/vendor/), inlined
// into graphify's graph.html so the output is self-contained (no unpkg/CDN/SRI).
const VIS_NETWORK_VENDOR_REL = 'dist/vendor/vis-network-9.1.6.min.js';

function buildGraphifyIndex(graphJsonPath, labelsPath) {
    const raw = JSON.parse(readFileSync(graphJsonPath, 'utf-8'));
    const rawNodes = raw.nodes || [];
    const rawLinks = raw.links || [];

    // Compact node table: id -> { label, norm, ft (file_type), sf (source_file), c (community) }
    const nodesById = new Map();
    const members = new Map();     // cid -> [id, ...]
    for (const n of rawNodes) {
        const cid = typeof n.community === 'number' ? n.community : parseInt(n.community, 10);
        nodesById.set(n.id, {
            label: n.label || n.id,
            norm: n.norm_label || (n.label || n.id).toLowerCase(),
            ft: n.file_type || 'code',
            sf: n.source_file || '',
            c: cid,
            cn: n.community_name || ''
        });
        if (!Number.isNaN(cid)) {
            let bucket = members.get(cid);
            if (!bucket) { bucket = []; members.set(cid, bucket); }
            bucket.push(n.id);
        }
    }

    // Adjacency: id -> [{ t (neighbor id), r (relation), cf (confidence), w (weight), dir }].
    // Both directions stored so a member's full connectivity is available when
    // its community is expanded. Physical edges are deduped at emit time.
    const adj = new Map();
    const pushAdj = (id, entry) => {
        let a = adj.get(id);
        if (!a) { a = []; adj.set(id, a); }
        a.push(entry);
    };
    // Community meta-graph: cross-community edge counts, canonicalized (min:max).
    const meta = new Map(); // "cu:cv" -> count
    for (const l of rawLinks) {
        const s = l.source, t = l.target;
        const rel = l.relation || '', cf = l.confidence || '', w = typeof l.weight === 'number' ? l.weight : 1;
        pushAdj(s, { t, r: rel, cf, w, dir: 'out' });
        pushAdj(t, { t: s, r: rel, cf, w, dir: 'in' });
        const ns = nodesById.get(s), nt = nodesById.get(t);
        if (ns && nt && !Number.isNaN(ns.c) && !Number.isNaN(nt.c) && ns.c !== nt.c) {
            const cu = Math.min(ns.c, nt.c), cv = Math.max(ns.c, nt.c);
            const key = cu + ':' + cv;
            meta.set(key, (meta.get(key) || 0) + 1);
        }
    }

    // Community labels sidecar: { "<cid>": "<label>" } (canonical over community_name).
    const labels = new Map();
    try {
        if (existsSync(labelsPath)) {
            const lj = JSON.parse(readFileSync(labelsPath, 'utf-8'));
            for (const [k, v] of Object.entries(lj)) labels.set(parseInt(k, 10), v);
        }
    } catch { /* fall back to community_name below */ }

    return {
        nodesById,
        members,
        adj,
        meta,
        labels,
        totalNodes: rawNodes.length,
        totalEdges: rawLinks.length,
        builtAtCommit: raw.built_at_commit || null,
        // Build diagnostics surfaced in /api/cgr/graph stats (observable via curl)
        // — the 62 MB parse is a flagged memory risk, so we report heap + timing
        // as data rather than a log line.
        indexMs: 0,
        heapMb: 0
    };
}

// Service → remediation mapping. Keys MUST match the `name` field emitted by
// the coordinator at /health/state; `action` MUST match a case handled in
// scripts/health-remediation-actions.js executeAction(). Used by both the
// violation builder (to stamp `auto_heal: true` + `auto_heal_action` so the
// frontend renders "Enabled" + Restart button) and handleRestartService (to
// route restart clicks through the coordinator's host-side dispatcher).
const AUTO_HEAL_MAP = {
    enhanced_transcript_monitor: {
        action: 'restart_transcript_monitor',
        recommendation: 'Restart the LSL transcript monitor (host process). Last heartbeat lapsed beyond stale threshold.'
    },
    constraint_monitor: { action: 'restart_constraint_monitor', recommendation: 'Restart constraint monitor.' },
    dashboard_server: { action: 'restart_dashboard_server', recommendation: 'Restart dashboard frontend.' },
    health_dashboard_api: { action: 'restart_health_api', recommendation: 'Restart health dashboard API.' },
    health_dashboard_frontend: { action: 'restart_health_frontend', recommendation: 'Restart health dashboard frontend.' },
    llm_cli_proxy: { action: 'restart_llm_cli_proxy', recommendation: 'Restart LLM CLI proxy.' },
    obs_api: { action: 'restart_obs_api', recommendation: 'Restart observations API server (host process).' }
};

/**
 * Load port configuration from centralized .env.ports file
 */
function loadPortConfiguration() {
    const portsFilePath = join(codingRoot, '.env.ports');
    const config = {
        dashboardPort: 3032,
        apiPort: 3033
    };

    try {
        const portsFileContent = readFileSync(portsFilePath, 'utf8');
        const lines = portsFileContent.split('\n');

        for (const line of lines) {
            const trimmed = line.trim();
            if (trimmed.startsWith('SYSTEM_HEALTH_DASHBOARD_PORT=')) {
                config.dashboardPort = parseInt(trimmed.split('=')[1]) || 3032;
            } else if (trimmed.startsWith('SYSTEM_HEALTH_API_PORT=')) {
                config.apiPort = parseInt(trimmed.split('=')[1]) || 3033;
            }
        }

        console.log('✅ Loaded port configuration from .env.ports', config);
        return config;
    } catch (error) {
        console.warn('⚠️ Could not load centralized port configuration, using defaults', {
            error: error.message,
            portsFile: portsFilePath,
            defaultConfig: config
        });
        return config;
    }
}

/**
 * The debug state of a workflow run, read the way the RUNNER reads it.
 *
 * These four fields live in two places in workflow-progress.json and the two
 * disagree. `--debug` writes them at the TOP LEVEL, where the wave-controller
 * and llm-mock-service read them. The state machine's nested `config` gets
 * whatever runWaveAnalysis was started with — and obs-api, which owns the
 * in-process run, passes no config at all, so `config` is permanently the
 * production defaults `{singleStepMode:false, mockLLM:false, llmMode:'public'}`.
 *
 * Both call sites below used to derive these inline, with different rules, and
 * neither matched llm-mock-service.resolveLLMMode. The visible result: a debug
 * run displayed "Cloud" and an unchecked Single-step box while it was in fact
 * mocked and paused. Believing that chip costs real tokens.
 *
 * The ladder mirrors resolveLLMMode exactly — per-agent overrides are not
 * represented here because this is the GLOBAL chip:
 *   llmState.globalMode → mockLLM === true ? 'mock' → config.llmMode → undefined
 *
 * `config.llmMode` stays as the last rung so a production run still reports the
 * mode it was started with; the resolver's own last rung is 'public', which is
 * what that field holds in practice. Leaving it undefined tells the dashboard
 * not to derive a mode at all, which is the documented signal for "no opinion".
 */
function readWorkflowDebugState(raw) {
    const progress = raw || {};
    const config = progress.config || {};
    const mockLLM = config.mockLLM === true || progress.mockLLM === true;
    return {
        singleStepMode: config.singleStepMode === true || progress.singleStepMode === true,
        mockLLM,
        mockLLMDelay: progress.mockLLMDelay || config.mockLLMDelay || 500,
        llmMode: progress.llmState?.globalMode
            || (mockLLM ? 'mock' : undefined)
            || config.llmMode
            || undefined,
    };
}

class SystemHealthAPIServer {
    constructor(port = 3033, dashboardPort = 3032) {
        this.port = port;
        this.dashboardPort = dashboardPort;
        this.app = express();
        this.server = null;
        this.lastValidWorkflowProgress = null; // Cache for last valid workflow progress (to avoid 0/0 race conditions)

        // WebSocket state for event-driven workflow updates
        this.wss = null; // WebSocket server instance
        this.wsClients = new Set(); // Connected WebSocket clients
        this.workflowEventBuffer = []; // Buffer for events before clients connect
        this.lastKnownState = null; // Last WorkflowState from SSE stream (for new WS clients)
        this.previousStatus = null; // Track previous status for legacy event mapping

        // Auto-consolidation state
        this.autoConsolidationInterval = null;
        this.consolidationRunning = false;
        // Path to the consolidator's heartbeat file. The CLI owns the file
        // (writes every ~2s, deletes on graceful exit). The dashboard reads
        // it for status and uses it for the orphan-sweep on startup.
        this.consolidationHeartbeatPath = join(codingRoot, '.observations', 'consolidation-heartbeat.json');
        // Tracks the in-flight consolidation Promise so shutdown can await
        // it instead of letting supervisor SIGKILL the process mid-write.
        this._activeConsolidation = null;
        // True once SIGTERM/SIGINT begins draining — gates new consolidation
        // triggers and returns 503 from /api/consolidation/run.
        this._shuttingDown = false;
        // Tracks open HTTP sockets so shutdown can drain idle connections
        // without waiting for a slow long-poll to time out naturally.
        this._openSockets = new Set();

        this.setupMiddleware();
        this.setupRoutes();
    }

    setupMiddleware() {
        // Enable CORS for all origins
        this.app.use(cors());

        // Parse JSON bodies
        this.app.use(express.json());

        // Redirect root to dashboard
        this.app.get('/', (req, res) => {
            res.redirect(`http://localhost:${this.dashboardPort}`);
        });

        // Logging middleware. We skip the four hot polling endpoints to
        // avoid generating ~16 stderr writes per second under heavy
        // dashboard polling (which itself shows up as a few % CPU). The
        // stderr write is synchronous and pipes through docker's log
        // driver, so this matters more than it looks.
        const HOT_POLL_PATHS = new Set([
            '/api/health-verifier/status',
            '/api/health-verifier/report',
            '/api/ukb/processes',
            '/api/ukb/status',
            '/api/health',
            '/api/cluster',
            '/api/routing',
            '/api/routing/stats',
        ]);
        this.app.use((req, res, next) => {
            if (!HOT_POLL_PATHS.has(req.path)) {
                process.stderr.write(`${req.method} ${req.path}\n`);
            }
            next();
        });
    }

    /**
     * Wrap an async GET handler with an in-memory response cache. While a
     * fresh entry exists (within TTL) every caller gets the cached body
     * with no handler work. Coalesces concurrent in-flight requests into
     * one upstream call. This bounds CPU cost on the read-mostly status
     * endpoints regardless of how many tabs poll them.
     */
    cachedGet(ttlMs, handler) {
        // Cache the SERIALIZED response body and a content ETag so:
        //  1. Cache HITs skip re-running the handler AND JSON.stringify.
        //  2. Clients that re-poll get HTTP 304 (zero-body) when the
        //     payload is unchanged — important for big responses like
        //     /api/ukb/processes which can hit ~500 KB.
        // Coalesces concurrent in-flight requests into one upstream call.
        const cache = { status: 200, body: null, etag: null, expires: 0, inflight: null };
        const send = (req, res, status, body, etag, hitState) => {
            res.setHeader('X-Cache', hitState);
            res.setHeader('Content-Type', 'application/json; charset=utf-8');
            if (etag) res.setHeader('ETag', etag);
            const ifNoneMatch = req.headers['if-none-match'];
            if (status === 200 && etag && ifNoneMatch === etag) {
                return res.status(304).end();
            }
            res.status(status).end(body);
        };
        const computeEtag = (s) => {
            // Lightweight FNV-1a 32-bit hash over the serialized body. Cheap
            // even for 500 KB; collisions are not a correctness concern
            // here (worst case is a stale render until the next miss).
            let h = 0x811c9dc5;
            for (let i = 0; i < s.length; i++) {
                h ^= s.charCodeAt(i);
                h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0;
            }
            return `W/"${s.length.toString(16)}-${h.toString(16)}"`;
        };
        return async (req, res) => {
            const now = Date.now();
            if (cache.body && now < cache.expires) {
                return send(req, res, cache.status, cache.body, cache.etag, 'HIT');
            }
            if (cache.inflight) {
                const v = await cache.inflight;
                return send(req, res, v.status, v.body, v.etag, 'COALESCED');
            }
            cache.inflight = new Promise((resolve) => {
                const captured = { status: 200, body: null, etag: null };
                const fakeRes = {
                    setHeader: () => {},
                    status(code) { captured.status = code; return this; },
                    json(body) {
                        captured.body = JSON.stringify(body);
                        captured.etag = computeEtag(captured.body);
                        resolve(captured);
                        return this;
                    },
                };
                Promise.resolve(handler(req, fakeRes)).catch((err) => {
                    captured.status = 500;
                    captured.body = JSON.stringify({ status: 'error', message: err?.message || 'cache handler failed' });
                    captured.etag = null;
                    resolve(captured);
                });
            });
            const v = await cache.inflight;
            cache.status = v.status;
            cache.body = v.body;
            cache.etag = v.etag;
            cache.expires = Date.now() + ttlMs;
            cache.inflight = null;
            return send(req, res, v.status, v.body, v.etag, 'MISS');
        };
    }

    setupRoutes() {
        // Health check endpoint
        this.app.get('/api/health', this.handleHealthCheck.bind(this));

        // Feature configuration. Pure reverse-proxy to the host coordinator:
        // the file being edited is ~/.coding/features.yaml on the HOST, which
        // this server (running inside coding-services) cannot see, and applying
        // a change runs launchctl / systemctl / schtasks, none of which exist
        // in the container. See scripts/health-coordinator.js.
        this.app.get('/api/features', this.handleGetFeatures.bind(this));
        this.app.put('/api/features', this.handlePutFeatures.bind(this));
        this.app.post('/api/features/apply', this.handleApplyFeatures.bind(this));
        // Release notification (P5): the check and the update live on the host coordinator.
        this.app.get('/api/release', (req, res) => this._forwardCoordinatorWithBody(req, res, `/release${req.query.refresh ? '?refresh=1' : ''}`));
        this.app.get('/api/release/notes', this.handleReleaseNotes.bind(this));
        this.app.get('/api/release/update', (req, res) => this._forwardCoordinatorWithBody(req, res, '/release/update'));
        this.app.post('/api/release/update', (req, res) => this._forwardCoordinatorWithBody(req, res, '/release/update'));
        // Teams (sets of repos) — served by the host coordinator, like features.
        // Not /api/teams: obs-api already serves the viewer's registry there.
        this.app.get('/api/teams-config', (req, res) => this._forwardCoordinatorWithBody(req, res, '/teams'));
        this.app.put('/api/teams-config', (req, res) => this._forwardCoordinatorWithBody(req, res, '/teams'));
        this.app.post('/api/teams-config/discover', (req, res) => this._forwardCoordinatorWithBody(req, res, '/teams/discover'));
        this.app.post('/api/teams-config/sync', (req, res) => this._forwardCoordinatorWithBody(req, res, '/teams/sync'));

        // System health verifier endpoints — read-mostly, hit hard by the
        // dashboard's polling loop. A 1 s response cache keeps perceived
        // freshness while bounding CPU cost from many concurrent tabs.
        this.app.get('/api/health-verifier/status', this.cachedGet(1000, this.handleGetHealthStatus.bind(this)));
        this.app.get('/api/health-verifier/report', this.cachedGet(1000, this.handleGetHealthReport.bind(this)));
        this.app.post('/api/health-verifier/verify', this.handleTriggerVerification.bind(this));
        this.app.post('/api/health-verifier/restart-service', this.handleRestartService.bind(this));

        // UKB (Update Knowledge Base) process management endpoints
        this.app.get('/api/ukb/status', this.cachedGet(1000, this.handleGetUKBStatus.bind(this)));
        this.app.get('/api/ukb/processes', this.cachedGet(1000, this.handleGetUKBProcesses.bind(this)));
        this.app.post('/api/ukb/cleanup', this.handleUKBCleanup.bind(this));
        this.app.post('/api/ukb/cancel', this.handleCancelWorkflow.bind(this));
        this.app.post('/api/ukb/single-step-mode', this.handleSingleStepMode.bind(this));
        this.app.post('/api/ukb/step-advance', this.handleStepAdvance.bind(this));
        this.app.post('/api/ukb/mock-llm', this.handleMockLLM.bind(this));
        this.app.post('/api/ukb/start', this.handleStartUKBWorkflow.bind(this));

        // LLM Mode Control (per-agent/global)
        this.app.get('/api/ukb/llm-state', this.handleGetLLMState.bind(this));
        this.app.post('/api/ukb/llm-mode/global', this.handleSetGlobalLLMMode.bind(this));
        this.app.post('/api/ukb/llm-mode/agent', this.handleSetAgentLLMMode.bind(this));
        this.app.delete('/api/ukb/llm-mode/agent/:agentId', this.handleClearAgentLLMOverride.bind(this));
        this.app.get('/api/ukb/history', this.handleGetUKBHistory.bind(this));
        this.app.get('/api/ukb/history/:reportId', this.handleGetUKBHistoryDetail.bind(this));

        // Migration divergence detection endpoint
        this.app.get('/api/ukb/migration-divergences', this.handleGetMigrationDivergences.bind(this));

        // SSE endpoint for real-time workflow state updates (LEGACY - kept for backward compatibility)
        this.app.get('/api/ukb/stream', this.handleUKBStream.bind(this));

        // Note: WebSocket endpoint /api/ukb/ws is handled via WebSocketServer upgrade (see start() method)

        // Workflow definitions endpoint (Single Source of Truth)
        this.app.get('/api/workflows/definitions', this.handleGetWorkflowDefinitions.bind(this));
        this.app.get('/api/workflows/definitions/:workflowName', this.handleGetWorkflowDefinition.bind(this));

        // Workflow timing statistics endpoint (for progress estimation)
        this.app.get('/api/workflows/statistics', this.handleGetWorkflowStatistics.bind(this));
        this.app.post('/api/workflows/statistics/update', this.handleUpdateWorkflowStatistics.bind(this));

        // Batch processing endpoints
        this.app.get('/api/batch/progress', this.handleGetBatchProgress.bind(this));
        this.app.get('/api/batch/history', this.handleGetBatchHistory.bind(this));
        this.app.get('/api/batch/dag', this.handleGetBatchDAG.bind(this));
        this.app.post('/api/batch/pause', this.handlePauseBatch.bind(this));
        this.app.post('/api/batch/resume', this.handleResumeBatch.bind(this));

        // Trace history endpoint (Phase 12 - pipeline observability)
        this.app.get('/api/trace-history', this.handleTraceHistory.bind(this));

        // Code Graph RAG cache endpoints
        this.app.get('/api/cgr/status', this.handleGetCGRStatus.bind(this));
        this.app.get('/api/cgr/freshness', this.handleGetCGRFreshness.bind(this));
        this.app.get('/api/cgr/progress', this.handleGetCGRProgress.bind(this));
        this.app.post('/api/cgr/reindex', this.handleCGRReindex.bind(this));

        // Code Graph VIEWER endpoints — generate + serve graphify's OWN native
        // graph.html for a CODE-ONLY, scoped subgraph (the authentic graphify.com
        // viewer: communities sidebar, filter, god node, visible edges). All work
        // runs here inside coding-services; graph.json is bind-mounted; the
        // graphify Python CLI is invoked in-container. No host Python.
        this.app.get('/api/cgr/code-scopes', this.handleGetCodeScopes.bind(this));
        this.app.post('/api/cgr/code-graph-html', this.handleGenerateCodeGraphHtml.bind(this));
        this.app.get('/api/cgr/code-graph-html/progress', this.handleGetCodeGraphHtmlProgress.bind(this));
        this.app.get('/api/cgr/code-graph-html/view', this.handleViewCodeGraphHtml.bind(this));

         // Context-window breakdown (Phase 78) — real per-category sizes of the
         // main session's latest /v1/messages, captured proxy-side. Same-origin
         // passthrough to the LLM proxy, mirroring the token-usage proxy below.
         //
         // Identity-mismatch fallback: the proxy keys per-run captures by ITS OWN
         // measurement span id (a UUID / agent-* / ses_* id), which frequently is
         // not the id the runs table carries for the same session. When the exact
         // id misses AND the caller supplies the run's wall-clock window, we match
         // a capture recorded DURING that window with a compatible model and the
         // same agent-class (id prefix), and return it tagged matched_by:'window'
         // so the UI can state its provenance honestly.
         this.app.get('/api/context-breakdown', async (req, res) => {
             const taskId = String(req.query.task_id || '').trim();
             try {
                 const qs = taskId ? `?task_id=${encodeURIComponent(taskId)}` : '';
                 const url = `http://host.docker.internal:12435/api/context-breakdown${qs}`;
                 const resp = await fetch(url, { signal: AbortSignal.timeout(4000) });
                 if (resp.ok) {
                     const data = await resp.json();
                     if ((data.total_bytes ?? 0) > 0) {
                         return res.json({ ...data, matched_by: 'exact' });
                     }
                 }
                 // 404 / empty → "no per-category capture under this exact id" — the
                 // normal case for runs whose table id differs from the proxy span id.
                 // Must NOT pass a 404 through (red console "API error"): try the
                 // window match, else degrade to the graceful empty 200 shape.
             } catch (err) {
                 // Proxy briefly restarting — fall through to the local window match,
                 // which reads the bind-mounted capture files directly.
             }
             const matched = this.windowMatchContextBreakdown(taskId, req.query);
             if (matched) return res.json(matched);
             res.status(200).json({ categories: [], total_bytes: 0, degraded: true, reason: 'no-capture' });
         });

         // Per-turn context-turns (Phase 84 / D-10) — same-origin passthrough to
         // the LLM proxy's context-turns surface, mirroring /api/context-breakdown
         // above. The proxy returns 200 graceful-empty ({contextTurns:[]}) for an
         // unknown task_id, so a missing span never 500s through the dashboard.
         this.app.get('/api/context-turns', async (req, res) => {
             try {
                 const qs = new URLSearchParams(req.query).toString();
                 const url = `http://host.docker.internal:12435/api/context-turns${qs ? '?' + qs : ''}`;
                 const resp = await fetch(url, { signal: AbortSignal.timeout(4000) });
                 // Same 404 contract as /api/context-breakdown: an unknown/uncaptured
                 // task must not surface as a red browser "API error".
                 if (resp.status === 404) {
                     return res.status(200).json({ contextTurns: [], degraded: true, reason: 'no-capture' });
                 }
                 const data = await resp.json();
                 res.status(resp.status).json(data);
             } catch (err) {
                 // Same graceful-degrade contract as /api/context-breakdown above:
                 // a transient proxy restart returns the empty shape the frontend
                 // already handles, not a 502.
                 res.status(200).json({ contextTurns: [], degraded: true, reason: err.message });
             }
         });

         // Token Usage API (proxy to LLM proxy)
         this.app.get('/api/token-usage/:endpoint', async (req, res) => {
             try {
                 const endpoint = req.params.endpoint;
                 const qs = new URLSearchParams(req.query).toString();
                 const url = `http://host.docker.internal:12435/api/token-usage/${endpoint}${qs ? '?' + qs : ''}`;
                 const resp = await fetch(url);
                 const data = await resp.json();
                 res.json(data);
             } catch (err) {
                 res.status(502).json({ error: 'LLM proxy unreachable', details: err.message });
             }
         });

         // Experiments API (Phase 74) — same-origin reverse proxy to the vkb-server
         // experiment endpoints (DASH-01/02/03, KB-04). The Performance page is
         // served from this container and fetches same-origin /api/experiments/...;
         // the only consistent connectivity path is forwarding to the host's
         // obs-api on :12436. (Was vkb-server on :8080 until that server was
         // retired; the handlers moved to obs-api unchanged.) Mirrors the token-usage
         // proxy above; forwards method + query + body for all experiment subpaths
         // (GET runs/timeline/reports; POST reports + reports/:id/refresh; PATCH
         // scores/:taskId). NOTE: server.js is bind-mounted — this change only takes
         // effect after a FULL `cd docker && docker-compose restart coding-services`
         // (a supervisor-only restart re-reads the STALE VirtioFS cache).
         this.app.use('/api/experiments', async (req, res) => {
             try {
                 const qs = new URLSearchParams(req.query).toString();
                 const url = `http://host.docker.internal:12436/api/experiments${req.path}${qs ? '?' + qs : ''}`;
                 const init = {
                     method: req.method,
                     headers: { 'Content-Type': 'application/json' },
                 };
                 if (req.method !== 'GET' && req.method !== 'HEAD' && req.body !== undefined) {
                     init.body = JSON.stringify(req.body);
                 }
                 const resp = await fetch(url, init);
                 const data = await resp.json();
                 res.status(resp.status).json(data);
             } catch (err) {
                 res.status(502).json({ error: 'experiment API (obs-api) unreachable', details: err.message });
             }
         });

         // kgbench Benchmarks API — the parallel of the experiments proxy above, for the
         // Performance → Benchmarks sub-tab. Same shape and same reason: the page is served
         // from this container and fetches same-origin /api/kgbench/..., so the only
         // consistent path is forwarding to the host's obs-api on :12436 (was
         // vkb-server on :8080 before it was retired).
         //
         // A longer timeout than a plain read would need, because one route here is not a
         // read: POST /api/kgbench/probe-models runs the host model probe, which serialises a
         // completion per candidate model and takes minutes. Without an explicit signal the
         // undici default would abort it mid-probe and leave the operator with a failed
         // request for a probe that is still running.
         this.app.use('/api/kgbench', async (req, res) => {
             try {
                 const qs = new URLSearchParams(req.query).toString();
                 const url = `http://host.docker.internal:12436/api/kgbench${req.path}${qs ? '?' + qs : ''}`;
                 const init = {
                     method: req.method,
                     headers: { 'Content-Type': 'application/json' },
                     signal: AbortSignal.timeout(req.path === '/probe-models' ? 20 * 60_000 : 60_000),
                 };
                 if (req.method !== 'GET' && req.method !== 'HEAD' && req.body !== undefined) {
                     init.body = JSON.stringify(req.body);
                 }
                 const resp = await fetch(url, init);
                 const data = await resp.json();
                 res.status(resp.status).json(data);
             } catch (err) {
                 res.status(502).json({ error: 'kgbench API (vkb-server) unreachable', details: err.message });
             }
         });

         // KB evaluation (KM roadmap P4) — read on the host by obs-api, which owns .data/kb-eval.
         this.app.get('/api/kb-eval/summary', async (_req, res) => {
             try {
                 const resp = await fetch('http://host.docker.internal:12436/api/kb-eval/summary', { signal: AbortSignal.timeout(15_000) });
                 res.status(resp.status).json(await resp.json());
             } catch (err) {
                 res.status(502).json({ success: false, error: 'obs-api unreachable', details: err.message });
             }
         });

         // Changeset review queue (KM roadmap P1) — the nav bar's held-count chip. obs-api
         // owns the coding KB's changesets; the counts are one LevelDB scan there.
         this.app.get('/api/changesets/summary', async (_req, res) => {
             try {
                 const resp = await fetch('http://host.docker.internal:12436/api/v1/changesets/summary', { signal: AbortSignal.timeout(10_000) });
                 res.status(resp.status).json(await resp.json());
             } catch (err) {
                 res.status(502).json({ success: false, error: 'obs-api unreachable', details: err.message });
             }
         });

         // Align chip (source alignment): findings waiting for review and the precision of the
         // decided ones, across the coding KB (obs-api) and the OKB (OKM on :8090), from their
         // source-alignment changesets. A KB that does not answer is named, not hidden.
         this.app.get('/api/align/summary', async (_req, res) => {
             const kbs = [
                 { name: 'coding', label: 'coding KB', base: 'http://host.docker.internal:12436', href: '/viewer/coding?mode=changes&scope=sources' },
                 { name: 'okb', label: 'OKB', base: 'http://host.docker.internal:8090', href: '/viewer/okb?mode=changes&scope=sources' },
             ];
             const read = async (kb) => {
                 try {
                     const resp = await fetch(`${kb.base}/api/v1/changesets?source=source-alignment&limit=100000`, { signal: AbortSignal.timeout(10_000) });
                     const body = await resp.json().catch(() => null);
                     if (!resp.ok || !body?.success) return { ...kb, error: body?.error || `HTTP ${resp.status}` };
                     return { ...kb, stats: alignmentStats(body.data) };
                 } catch (err) {
                     return { ...kb, error: err.cause?.code || err.message };
                 }
             };
             const out = (await Promise.all(kbs.map(read))).map(({ base: _base, ...k }) => k);
             res.json({ success: true, data: { kbs: out, chip: describeAlignmentOverview(out) } });
         });

         // Cluster tab — the on-prem cluster's nodes and the routing history beside them. Read
         // on the host by obs-api (lib/cluster/cluster-routes.mjs): the nodes answer only on the
         // corporate network, and the routing rows are in the host's token database. The node
         // poll waits on up to 3 s per node, hence the timeout above a plain read's.
         for (const route of ['/api/cluster', '/api/routing', '/api/routing/stats']) {
             this.app.get(route, async (req, res) => {
                 try {
                     const qs = new URLSearchParams(req.query).toString();
                     const resp = await fetch(`http://host.docker.internal:12436${route}${qs ? '?' + qs : ''}`, { signal: AbortSignal.timeout(20_000) });
                     res.status(resp.status).json(await resp.json());
                 } catch (err) {
                     res.status(502).json({ error: 'cluster API (obs-api) unreachable', details: err.message });
                 }
             });
         }

         // Observations API (Phase 23)
        this.app.get('/api/observations', this.handleGetObservations.bind(this));
        this.app.get('/api/observations/projects', this.handleGetObservationProjects.bind(this));

        // Digests & Insights API (observation consolidation)
        // LSL Sessions (verbatim transcripts, pi format + legacy markdown)
        this.app.get('/api/lsl/projects', this.handleGetLslProjects.bind(this));
        this.app.get('/api/lsl/sessions', this.handleGetLslSessions.bind(this));
        this.app.get('/api/lsl/promptset/:psId', this.handleGetLslPromptSet.bind(this));
        this.app.get('/api/lsl/sessions/:id(*)/export.html', this.handleGetLslSessionHtml.bind(this));
        this.app.get('/api/lsl/sessions/:id(*)', this.handleGetLslSession.bind(this));
        this.app.get('/api/digests', this.handleGetDigests.bind(this));
        this.app.get('/api/digests/projects', this.handleGetDigestProjects.bind(this));
        this.app.get('/api/insights', this.handleGetInsights.bind(this));
        this.app.get('/api/insights/projects', this.handleGetInsightProjects.bind(this));
        this.app.post('/api/insights/:id/resynthesize', this.handleResynthesizeInsight.bind(this));
        this.app.get('/api/insights/:id/lineage', this.handleGetInsightLineage.bind(this));
        this.app.get('/api/projects/:project/coverage', this.handleGetProjectCoverage.bind(this));
        this.app.get('/api/projects', this.handleGetAllProjects.bind(this));
        this.app.get('/api/consolidation/status', this.handleGetConsolidationStatus.bind(this));
        this.app.post('/api/consolidation/run', this.handleRunConsolidation.bind(this));

         // km-core common REST proxy (Phase 44) — forward all /api/km/* to obs-api
         this.app.use('/api/km', async (req, res) => {
             const qs = new URLSearchParams(req.query).toString();
             const pathAndQuery = `/api/km${req.path}${qs ? '?' + qs : ''}`;
             if (req.method === 'GET') {
                 await this._forwardObsApi(req, res, pathAndQuery);
             } else {
                 await this._forwardObsApiMutation(req, res, pathAndQuery, req.method);
             }
         });

         // Retrieval API (Phase 29)
         this.app.post('/api/retrieve', this.handleRetrieve.bind(this));
         // Structured per-item retrieval capture (Phase B) — read directly from the
         // bind-mounted .data written by the obs-api /api/retrieve handler.
         this.app.get('/api/retrieve-capture', this.handleRetrieveCapture.bind(this));

        // Error handling
        this.app.use(this.handleError.bind(this));
    }

    /**
     * Basic health check
     */
    async handleHealthCheck(req, res) {
        res.json({
            status: 'success',
            service: 'system-health-api',
            port: this.port,
            timestamp: new Date().toISOString()
        });
    }

    /**
     * Reverse-proxy a request to the host health-coordinator (Phase 33).
     * Mirrors the obs-api `_forwardObsApi` pattern. On upstream failure,
     * returns 503 with the SPEC R8 envelope using overallStatus: 'unknown'
     * (NEVER 'healthy' — SPEC R6).
     */
    async _forwardCoordinator(req, res, pathAndQuery) {
        const base = process.env.HEALTH_COORDINATOR_URL || 'http://host.docker.internal:3034';
        const url = `${base}${pathAndQuery}`;
        try {
            const upstream = await fetch(url, { method: req.method, headers: { 'Content-Type': 'application/json' } });
            const body = await upstream.text();
            res.status(upstream.status).type(upstream.headers.get('content-type') || 'application/json').send(body);
        } catch (err) {
            process.stderr.write(`[HealthCoordinatorProxy] forward to ${url} failed: ${err.message}\n`);
            // SPEC R6 + R8: 503 with overallStatus: 'unknown', never 'healthy'.
            res.status(503).json({
                status: 'success',
                data: {
                    overallStatus: 'unknown',
                    violationCount: 0,
                    criticalCount: 0,
                    lastUpdate: new Date().toISOString(),
                    autoHealingActive: false,
                    upstream: 'unreachable'
                }
            });
        }
    }

    /**
     * Forward a request to the host coordinator, INCLUDING its body.
     *
     * _forwardCoordinator() drops the body — fine for its GET/POST-without-body
     * callers, fatal for a PUT that carries the change. Kept separate rather
     * than extending that one, because its failure envelope is the health-state
     * SPEC R8 shape, which would be nonsense for a config write.
     */
    async _forwardCoordinatorWithBody(req, res, pathAndQuery) {
        const base = process.env.HEALTH_COORDINATOR_URL || 'http://host.docker.internal:3034';
        const url = `${base}${pathAndQuery}`;
        try {
            const upstream = await fetch(url, {
                method: req.method,
                headers: { 'Content-Type': 'application/json' },
                body: ['GET', 'HEAD'].includes(req.method) ? undefined : JSON.stringify(req.body ?? {}),
            });
            const body = await upstream.text();
            res.status(upstream.status)
                .type(upstream.headers.get('content-type') || 'application/json')
                .send(body);
        } catch (err) {
            process.stderr.write(`[Features] forward to ${url} failed: ${err.message}\n`);
            // 503 with a reason the UI can render. Never a silent success: the
            // editor must not report a change as saved when nothing was written.
            res.status(503).json({
                ok: false,
                error: 'health coordinator unreachable — feature configuration is unavailable',
                detail: err.message,
            });
        }
    }

    /** Release notes are markdown (or 204), which the JSON forwarders would mangle. */
    async handleReleaseNotes(req, res) {
        const base = process.env.HEALTH_COORDINATOR_URL || 'http://host.docker.internal:3034';
        try {
            const upstream = await fetch(`${base}/release/notes`);
            if (upstream.status === 204) return res.status(204).end();
            res.status(upstream.status).type('text/markdown').send(await upstream.text());
        } catch {
            res.status(204).end(); // display only: no coordinator = no notes
        }
    }

    async handleGetFeatures(req, res) {
        return this._forwardCoordinatorWithBody(req, res, '/features');
    }

    async handlePutFeatures(req, res) {
        return this._forwardCoordinatorWithBody(req, res, '/features');
    }

    async handleApplyFeatures(req, res) {
        return this._forwardCoordinatorWithBody(req, res, '/features/apply');
    }

    /**
     * Get current health verifier status (Phase 33: reverse-proxy to
     * coordinator). Reshapes coordinator's /health/state into the existing
     * SPEC R8 envelope so the dashboard frontend in dist/ keeps working.
     */
    async handleGetHealthStatus(req, res) {
        const base = process.env.HEALTH_COORDINATOR_URL || 'http://host.docker.internal:3034';
        try {
            const upstream = await fetch(`${base}/health/state`);
            if (!upstream.ok) {
                return res.status(503).json({
                    status: 'success',
                    data: {
                        overallStatus: 'unknown',
                        violationCount: 0,
                        criticalCount: 0,
                        lastUpdate: new Date().toISOString(),
                        autoHealingActive: false,
                        upstream: `HTTP ${upstream.status}`
                    }
                });
            }
            const state = await upstream.json();
            // Reshape coordinator state into existing dashboard envelope (SPEC R8).
            // Count from the SAME builder /report renders its table from, so the
            // badge can never say "1 violation" over an empty table
            // (lib/health/violations.mjs).
            const { overallStatus, violationCount, criticalCount } =
                summarizeViolations(buildViolations(state, { autoHealMap: AUTO_HEAL_MAP }));
            res.json({
                status: 'success',
                data: {
                    overallStatus,
                    violationCount,
                    criticalCount,
                    lastUpdate: state && state.generated_at ? state.generated_at : new Date().toISOString(),
                    autoHealingActive: false,  // D-08: narrow heals; not "actively healing"
                    // Phase 34 (D-11): pass through the coordinator's proxy
                    // slice so the dashboard's LLM Proxy Health card has data
                    // to render. Without this the card would only ever see
                    // the "no data" fallback even when state.proxy is fresh.
                    proxy: state && state.proxy ? state.proxy : null,
                    // Pass through network state so the frontend can render
                    // internet reachability and proxy status correctly.
                    // Without this, healthStatus.network is undefined and
                    // the LLM Proxy Health card shows "Unreachable" / "Not running".
                    network: state && state.network ? state.network : null
                }
            });
        } catch (err) {
            process.stderr.write(`[Dashboard] health-verifier/status proxy failed: ${err.message}\n`);
            // SPEC R6: NOT 'healthy' on exception. Surface 'unknown'.
            res.status(503).json({
                status: 'success',
                data: {
                    overallStatus: 'unknown',
                    violationCount: 0,
                    criticalCount: 0,
                    lastUpdate: new Date().toISOString(),
                    autoHealingActive: false,
                    upstream: 'unreachable'
                }
            });
        }
    }

    /**
     * Get detailed health verification report (Phase 33: reverse-proxy).
     * Reshapes coordinator state into the legacy `{ checks, violations }`
     * envelope so the dashboard frontend in dist/ keeps rendering.
     */
    async handleGetHealthReport(req, res) {
        const base = process.env.HEALTH_COORDINATOR_URL || 'http://host.docker.internal:3034';
        try {
            const upstream = await fetch(`${base}/health/state`);
            if (!upstream.ok) {
                return res.status(503).json({
                    status: 'success',
                    data: {
                        summary: { passed: 0, total_checks: 0 },
                        overallStatus: 'unknown',
                        checks: [],
                        violations: [],
                        recommendations: [],
                        upstream: `HTTP ${upstream.status}`
                    }
                });
            }
            const state = await upstream.json();
            const checks = [];
            // SPEC R8 frontend-compat: violations-table.tsx & system-checks-table.tsx
            // pass row.timestamp to `new Date(...)` unconditionally; missing/invalid
            // values cause RangeError and crash the panel. Use coordinator's generated_at
            // (or now) as a fallback per-row timestamp.
            const stamp = state && state.generated_at ? state.generated_at : new Date().toISOString();
            const tsForLastSeen = (ls) => {
                if (!ls) return stamp;
                if (typeof ls === 'string') return ls;
                if (typeof ls === 'number') return new Date(ls).toISOString();
                return stamp;
            };
            // SPEC R8 frontend-compat: bundle's status mapper accepts only
            //   passed | warning | failed | error
            // and renders anything else as "offline" (Down/grey). Coordinator emits
            // semantic statuses (running, healthy, stopped, unknown). Translate so
            // healthy services render "operational", explicit failures render "error",
            // and unknown stays neutral.
            const toUiStatus = (raw) => {
                if (raw === 'healthy' || raw === 'running' || raw === 'busy' || raw === 'ok' || raw === 'present' || raw === 'passed') return 'passed';
                if (raw === 'stopped' || raw === 'unhealthy' || raw === 'failed' || raw === 'error') return 'failed';
                if (raw === 'degraded' || raw === 'stale' || raw === 'warning') return 'warning';
                return 'unknown';
            };

            // Container check
            // SPEC R8 frontend-compat: dist/ does:
            //   1) checks.filter(c => c.category === 'services'|'processes'|'databases')
            //   2) checks.find(c => c.check === '<bare-name>')
            // The 33-05 reshape provided neither field. Emit `check:` (bare-name lookup),
            // `category:` (panel-filter), AND `name:` (post-Phase-33 namespaced consumer).
            // Frontend dist/ stays gated per SPEC R8 — no rebuild.
            if (state && state.container) {
                const raw = state.container.healthcheck || 'unknown';
                const ui = toUiStatus(raw);
                checks.push({ check: 'container', name: 'container', category: 'services', status: ui, raw_status: raw, source: 'docker.healthcheck', timestamp: stamp, message: `docker healthcheck=${raw}` });
            }

            // Services — checks only. Violations (incl. auto-heal metadata from
            // AUTO_HEAL_MAP) are built once, below, by buildViolations().
            if (state && Array.isArray(state.services)) {
                for (const svc of state.services) {
                    if (!svc || !svc.name) continue;
                    const ts = tsForLastSeen(svc.last_seen);
                    const raw = svc.status || 'unknown';
                    const ui = toUiStatus(raw);
                    checks.push({ check: svc.name, name: `service.${svc.name}`, category: 'services', status: ui, raw_status: raw, last_seen: svc.last_seen, timestamp: ts, message: `${svc.name} ${raw}` });
                }
            }

            // Processes
            if (state && Array.isArray(state.processes)) {
                for (const p of state.processes) {
                    if (!p || !p.name) continue;
                    const raw = p.status || 'unknown';
                    const ui = toUiStatus(raw);
                    // Carry the coordinator's own `detail` through. Without it
                    // the only thing that crossed this boundary was the
                    // template `"<name> <status>"`, so a check that had gone to
                    // the trouble of explaining itself — "Stale heartbeat: PID
                    // 46655 alive but Infinitys old", which named a real bug —
                    // arrived at the dashboard as "stale_pids warning" and the
                    // reason was unrecoverable from the UI. The tile then
                    // printed a hardcoded reassurance in the gap.
                    checks.push({
                        check: p.name, name: `process.${p.name}`, category: 'processes',
                        status: ui, raw_status: raw, timestamp: stamp,
                        detail: p.detail || undefined,
                        message: p.detail ? `${p.name}: ${p.detail}` : `${p.name} ${raw}`,
                    });
                }
            }

            // Code-graph cache: the frontend's Databases panel renders a tile when
            // it finds a check named `cgr_cache` with details {commits_behind,
            // cached_commit, repo_name}. Now backed by graphify: read the tiny
            // metadata sidecar (.data/graphify/metadata.json, written by the serve
            // wrapper / reindex script — commit_hash + counts) and compute
            // commits_behind via git. Check name kept as `cgr_cache` so the tile
            // renders unchanged.
            try {
                const graphifyOut = process.env.GRAPHIFY_OUT || join(codingRoot, '.data', 'graphify', 'graphify-out');
                const metaFile = join(graphifyOut, '..', 'metadata.json');
                if (existsSync(metaFile)) {
                    const meta = JSON.parse(readFileSync(metaFile, 'utf-8'));
                    const cachedCommit = meta.commit_hash || '';
                    const cachedShort = cachedCommit ? cachedCommit.slice(0, 7) : '';
                    let currentCommit = '';
                    let commitsBehind = null;
                    let cgrRawStatus = 'unknown';
                    try {
                        currentCommit = execSync(`git -C "${codingRoot}" rev-parse HEAD`, { encoding: 'utf-8', timeout: 2000 }).trim();
                        if (cachedCommit && currentCommit) {
                            if (cachedCommit === currentCommit) {
                                commitsBehind = 0;
                                cgrRawStatus = 'fresh';
                            } else {
                                try {
                                    const out = execSync(`git -C "${codingRoot}" rev-list --count "${cachedCommit}..${currentCommit}"`, { encoding: 'utf-8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
                                    commitsBehind = parseInt(out, 10) || 0;
                                    cgrRawStatus = commitsBehind === 0 ? 'fresh' : commitsBehind < 50 ? 'fresh' : 'stale';
                                } catch {
                                    // Cached commit no longer reachable from HEAD (rebased/force-pushed
                                    // or branch switch). Fall back to indexed_at age — treat anything
                                    // older than 7 days as stale.
                                    if (meta.indexed_at) {
                                        const ageDays = (Date.now() - new Date(meta.indexed_at).getTime()) / 86_400_000;
                                        cgrRawStatus = ageDays > 7 ? 'stale' : 'fresh';
                                        commitsBehind = -1; // sentinel: unknown count, ref unreachable
                                    } else {
                                        cgrRawStatus = 'stale';
                                    }
                                }
                            }
                        }
                    } catch {
                        // git unavailable — keep unknown
                    }
                    const cgrStatus =
                        cgrRawStatus === 'fresh' ? 'passed' :
                        cgrRawStatus === 'stale' ? 'warning' :
                        'unknown';
                    checks.push({
                        check: 'cgr_cache',
                        name: 'databases.cgr_cache',
                        category: 'databases',
                        status: cgrStatus,
                        raw_status: cgrRawStatus,
                        timestamp: stamp,
                        message: cgrRawStatus === 'fresh' && commitsBehind === 0 ? 'Code graph up to date' :
                                 cgrRawStatus === 'fresh' && commitsBehind > 0 ? `Code graph ${commitsBehind} commits behind (within threshold)` :
                                 cgrRawStatus === 'fresh' ? 'Code graph fresh (commits-behind unavailable)' :
                                 cgrRawStatus === 'stale' && commitsBehind === -1 ? 'Code graph reference no longer in repo history — re-index recommended' :
                                 cgrRawStatus === 'stale' ? `Code graph ${commitsBehind} commits behind — consider re-index` :
                                 'Code graph status unknown (no git/cached commit)',
                        details: {
                            commits_behind: commitsBehind,
                            cached_commit: cachedShort,
                            current_commit: currentCommit ? currentCommit.slice(0, 7) : '',
                            repo_name: meta.repo_name || 'coding',
                            indexed_at: meta.indexed_at
                        }
                    });
                }
            } catch {
                // Best-effort: skip CGR tile if probe fails
            }

            // Supervisord: bundled frontend renders a "Supervisord Processes" panel
            // that looks up `processes.find(c => c.check === 'supervisord_status')`
            // and reads `c.details.all_processes`. The rule was deleted in 33-06,
            // so the card was rendering empty/red. Probe supervisorctl directly
            // here (this server.js runs INSIDE the container alongside supervisord)
            // and synthesize the check so the panel populates.
            try {
                // execSync is imported at top of file. supervisorctl returns non-zero
                // if any service is not RUNNING — capture stderr and ignore the exit
                // code so partial states still populate the panel.
                let out;
                try {
                    out = execSync('supervisorctl status', { encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'pipe'] });
                } catch (e) {
                    out = (e && e.stdout) ? e.stdout.toString() : '';
                }
                const all_processes = out.split('\n').filter(Boolean).map(line => {
                    const m = line.match(/^(\S+)\s+(\S+)/);
                    return m ? { name: m[1], status: m[2] } : null;
                }).filter(Boolean);
                const allRunning = all_processes.length > 0 && all_processes.every(p => p.status === 'RUNNING');
                checks.push({
                    check: 'supervisord_status',
                    name: 'process.supervisord_status',
                    category: 'processes',
                    status: allRunning ? 'passed' : 'warning',
                    raw_status: allRunning ? 'running' : 'partial',
                    timestamp: stamp,
                    message: allRunning ? `${all_processes.length} processes running` : 'one or more supervisord processes not RUNNING',
                    details: { all_processes }
                });
            } catch {
                checks.push({
                    check: 'supervisord_status',
                    name: 'process.supervisord_status',
                    category: 'processes',
                    status: 'unknown',
                    timestamp: stamp,
                    message: 'supervisorctl not reachable from dashboard backend',
                    details: { all_processes: [] }
                });
            }

            // LSL by project
            if (state && state.lsl_by_project && typeof state.lsl_by_project === 'object') {
                for (const [project, status] of Object.entries(state.lsl_by_project)) {
                    const ui = toUiStatus(status);
                    checks.push({ check: `lsl.${project}`, name: `lsl.${project}`, category: 'services', status: ui, raw_status: status, timestamp: stamp, message: `LSL ${project} ${status}` });
                }
            }

            // Databases — flatten sub-checks the frontend expects (qdrant_availability,
            // dolt_availability, retired_leveldb_untouched, …) AND emit the rollup as 'databases'.
            if (state && state.databases && state.databases.status) {
                const raw = state.databases.status;
                const ui = toUiStatus(raw);
                checks.push({ check: 'databases', name: 'databases', category: 'databases', status: ui, raw_status: raw, timestamp: stamp, message: `databases ${raw}` });
                // Sub-checks: coordinator emits these alongside .status
                // retired_leveldb carries the tripwire's own sentence (which directory,
                // what changed, when) — the bare status alone would not say where to look.
                const detail = { retired_leveldb_untouched: state.databases.retired_leveldb?.message };
                for (const subKey of ['qdrant_availability', 'dolt_availability', 'retired_leveldb_untouched', 'graph_integrity']) {
                    const sub = state.databases[subKey];
                    if (sub != null && typeof sub === 'string') {
                        checks.push({ check: subKey, name: `databases.${subKey}`, category: 'databases', status: toUiStatus(sub), raw_status: sub, timestamp: stamp, message: detail[subKey] || `${subKey} ${sub}` });
                    }
                }
            }

            // Proxy / network violations — must mirror the status endpoint logic
            // so violation count and violation list are always consistent.
            if (state && state.proxy && state.proxy.semantic_ok === false && state.proxy.auto_heal_status !== 'disabled') {
                checks.push({ check: 'proxy.semantic_readiness', name: 'proxy.semantic_readiness', category: 'proxy', status: 'failed', raw_status: 'error', timestamp: stamp, message: `LLM proxy semantic probe failed (${state.proxy.reason || 'unknown'})` });
            } else if (state && state.proxy && state.proxy.semantic_ok === true) {
                checks.push({ check: 'proxy.semantic_readiness', name: 'proxy.semantic_readiness', category: 'proxy', status: 'passed', raw_status: 'ok', timestamp: stamp, message: `LLM proxy OK (${state.proxy.last_round_trip_ms || '?'}ms RTT)` });
            }

            if (state && state.network) {
                const loc = state.network.location || 'unknown';
                checks.push({ check: 'network.location', name: 'network.location', category: 'network', status: 'passed', raw_status: loc, timestamp: stamp, message: `Network: ${loc}` });
            }

            // SPEC R8 frontend-compat: bundle gates dispatch on `n.data && n.data.summary`.
            // Without `summary`, the entire payload is silently dropped (UI shows "no check data yet").
            // Frontend reads `summary.passed` and `summary.total_checks`.
            // Violations come from the one shared builder that /status counts
            // with (lib/health/violations.mjs) — the count and this list are
            // the same array, so they cannot disagree.
            const violations = buildViolations(state, { autoHealMap: AUTO_HEAL_MAP });
            const passed = checks.filter(c => c.status === 'passed').length;
            const summary = { passed, total_checks: checks.length };
            res.json({
                status: 'success',
                data: {
                    summary,
                    checks,
                    violations,
                    recommendations: [],
                    generated_at: state && state.generated_at ? state.generated_at : new Date().toISOString()
                }
            });
        } catch (err) {
            process.stderr.write(`[Dashboard] health-verifier/report proxy failed: ${err.message}\n`);
            res.status(503).json({
                status: 'success',
                data: {
                    overallStatus: 'unknown',
                    checks: [],
                    violations: [],
                    upstream: 'unreachable'
                }
            });
        }
    }

    /**
     * Trigger a health verification run (Phase 33: POST coordinator's
     * /health/refresh — coordinator force-ticks and returns fresh state).
     */
    async handleTriggerVerification(req, res) {
        const base = process.env.HEALTH_COORDINATOR_URL || 'http://host.docker.internal:3034';
        try {
            const upstream = await fetch(`${base}/health/refresh`, { method: 'POST' });
            if (!upstream.ok) {
                return res.status(502).json({ status: 'error', message: `coordinator returned HTTP ${upstream.status}` });
            }
            // SPEC R8 frontend-compat: bundle expects `{status: 'success'}` envelope.
            // Coordinator returns raw state; wrap so the success branch fires.
            let payload;
            try { payload = await upstream.json(); } catch { payload = null; }
            res.json({ status: 'success', data: payload || {} });
        } catch (err) {
            process.stderr.write(`[Dashboard] health-verifier/verify proxy failed: ${err.message}\n`);
            res.status(503).json({ status: 'error', message: 'coordinator unreachable' });
        }
    }

    /**
     * Restart a service based on its check name
     */
    async handleRestartService(req, res) {
        try {
            const { serviceName, action } = req.body;

            if (!serviceName) {
                return res.status(400).json({
                    status: 'error',
                    message: 'Service name is required'
                });
            }

            process.stderr.write(`[Dashboard] Restart request received for service: ${serviceName}, action: ${action}\n`);

            // Prefer the coordinator's host-side remediation dispatcher when the
            // service has a known auto-heal action. The coordinator runs natively
            // on the host and can spawn host processes (ETM, etc.) that this
            // container cannot reach via supervisorctl. If the proxy fails, fall
            // through to the local supervisorctl/npm command map below.
            const heal = AUTO_HEAL_MAP[serviceName];
            const remediationAction = (action && action !== 'restart') ? action : heal?.action;
            if (remediationAction) {
                const base = process.env.HEALTH_COORDINATOR_URL || 'http://host.docker.internal:3034';
                try {
                    const upstream = await fetch(`${base}/health/remediate`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ action: remediationAction, service: serviceName })
                    });
                    if (upstream.ok) {
                        const result = await upstream.json();
                        setTimeout(() => {
                            fetch(`${base}/health/refresh`, { method: 'POST' }).catch(() => {});
                        }, 2000);
                        return res.json({
                            status: result.success ? 'success' : 'error',
                            message: result.message || `Remediation ${remediationAction} dispatched`,
                            data: { service: serviceName, action: remediationAction, result, triggered_at: new Date().toISOString() }
                        });
                    }
                    process.stderr.write(`[Dashboard] coordinator remediate ${remediationAction} -> HTTP ${upstream.status}; falling back\n`);
                } catch (err) {
                    process.stderr.write(`[Dashboard] coordinator remediate proxy failed: ${err.message}; falling back\n`);
                }
            }

            // Fallback: local restart commands (legacy path for services the
            // coordinator can't reach, or when the coordinator is down).
            // Docker mode uses supervisorctl; native mode uses npm/bin commands.
            const isDocker = existsSync('/.dockerenv');
            const restartCommands = isDocker ? {
                constraint_monitor: 'supervisorctl restart backend-services:constraint-monitor',
                dashboard_server: 'supervisorctl restart web-services:health-dashboard-frontend',
                health_dashboard_api: 'supervisorctl restart web-services:health-dashboard',
                health_dashboard_frontend: 'supervisorctl restart web-services:health-dashboard-frontend',
            } : {
                constraint_monitor: `cd "${codingRoot}/integrations/constraint-monitor" && npm run restart`,
                dashboard_server: `cd "${codingRoot}/integrations/system-health-dashboard" && npm run restart`,
            };

            const command = restartCommands[serviceName];

            if (!command) {
                return res.status(400).json({
                    status: 'error',
                    message: `Unknown service: ${serviceName}`,
                    availableServices: Object.keys(restartCommands)
                });
            }

            // Execute restart command in background (non-blocking)
            process.stderr.write(`[Dashboard] Executing restart command: ${command}\n`);
            const restartProcess = spawn('/bin/bash', ['-c', command], {
                cwd: codingRoot,
                detached: true,
                stdio: 'ignore'
            });
            restartProcess.unref();

            // Schedule a coordinator refresh after the service has time to
            // start (Phase 33 / D-04: dashboard never spawns the verifier
            // script — it pings the coordinator instead).
            setTimeout(() => {
                const base = process.env.HEALTH_COORDINATOR_URL || 'http://host.docker.internal:3034';
                fetch(`${base}/health/refresh`, { method: 'POST' }).catch((err) => {
                    process.stderr.write(`[Dashboard] post-restart coordinator refresh failed: ${err.message}\n`);
                });
            }, 2000);

            res.json({
                status: 'success',
                message: `Service restart initiated: ${serviceName}`,
                data: {
                    service: serviceName,
                    action: action || 'restart',
                    triggered_at: new Date().toISOString(),
                    note: 'Health verification will run automatically to confirm service status'
                }
            });
        } catch (error) {
            process.stderr.write(`[Dashboard] Failed to restart service: ${error.message}\n${error.stack}\n`);
            res.status(500).json({
                status: 'error',
                message: 'Failed to restart service',
                error: error.message,
                details: error.stack
            });
        }
    }

    /**
     * Get UKB process status summary
     * Also checks workflow-progress.json for MCP-triggered workflows that run inline
     */
    async handleGetUKBStatus(req, res) {
        try {
            const ukbManager = new UKBProcessManager();
            const summary = ukbManager.getStatusSummary();

            // Also check workflow-progress.json for MCP-triggered inline workflows
            const progressPath = join(codingRoot, '.data', 'workflow-progress.json');
            let inlineWorkflowRunning = false;
            let inlineWorkflowStale = false;

            if (existsSync(progressPath)) {
                try {
                    const progress = JSON.parse(readFileSync(progressPath, 'utf8'));
                    if (progress.status === 'running') {
                        const lastUpdate = new Date(progress.lastUpdate).getTime();
                        const age = Date.now() - lastUpdate;
                        // Consider stale if no update in 2 minutes
                        if (age < 120000) {
                            inlineWorkflowRunning = true;
                        } else if (age < 300000) {
                            inlineWorkflowStale = true;
                        }
                    }
                } catch (e) {
                    // Ignore progress file read errors
                }
            }

            // Combine registered processes with inline workflow status
            const combinedSummary = {
                running: summary.running + (inlineWorkflowRunning ? 1 : 0),
                stale: summary.stale + (inlineWorkflowStale ? 1 : 0),
                frozen: summary.frozen,
                total: summary.total + (inlineWorkflowRunning || inlineWorkflowStale ? 1 : 0),
            };

            res.json({
                status: 'success',
                data: {
                    ...combinedSummary,
                    timestamp: new Date().toISOString()
                }
            });
        } catch (error) {
            console.error('Failed to get UKB status:', error);
            res.status(500).json({
                status: 'error',
                message: 'Failed to retrieve UKB status',
                error: error.message
            });
        }
    }

    /**
     * Get detailed UKB process list with step-level information
     * Includes both registered background processes AND inline MCP workflows
     */
    async handleGetUKBProcesses(req, res) {
        try {
            const ukbManager = new UKBProcessManager();
            const detailedStatus = ukbManager.getDetailedStatus();

            // Check workflow-progress.json for inline MCP-triggered workflows
            const progressPath = join(codingRoot, '.data', 'workflow-progress.json');
            let workflowProgress = null;

            if (existsSync(progressPath)) {
                try {
                    workflowProgress = JSON.parse(readFileSync(progressPath, 'utf8'));
                } catch (e) {
                    // Ignore progress file read errors
                }
            }

            // Bridge state machine format to legacy flat format
            if (workflowProgress) {
                const bridged = this.bridgeStateMachineToLegacy(workflowProgress);
                if (bridged) {
                    workflowProgress = bridged;
                }
            }

            // Check for active abort signal - if present, force cancelled status
            const abortPath = join(codingRoot, '.data', 'workflow-abort.json');
            let forceCancelled = false;
            if (existsSync(abortPath)) {
                try {
                    const abortSignal = JSON.parse(readFileSync(abortPath, 'utf8'));
                    if (abortSignal.abort) {
                        forceCancelled = true;
                        console.log('Active abort signal detected - forcing cancelled status');
                    }
                } catch {
                    // Ignore parse errors
                }
            }

            // Check if the workflow progress represents an inline workflow
            // that is NOT already in the registered processes list
            if (workflowProgress) {
                // ZOMBIE FIX: If abort signal exists, force cancelled status regardless of progress file
                if (forceCancelled) {
                    workflowProgress.status = 'cancelled';
                }

                const lastUpdate = new Date(workflowProgress.lastUpdate || workflowProgress.progress?.lastUpdate).getTime();
                const age = isNaN(lastUpdate) ? 0 : Date.now() - lastUpdate;
                const hasFailed = (workflowProgress.stepsFailed?.length || 0) > 0;

                // Check if this workflow is already represented in registered processes
                // Only consider ALIVE processes - dead/failed ones should not block detection
                const alreadyRegistered = detailedStatus.processes.some(
                    p => p.workflowName === workflowProgress.workflowName && p.pid !== 'mcp-inline' && p.isAlive
                );

                // Determine the actual status:
                // - If file says running but hasn't updated in 5+ minutes with failures, mark as failed
                // - If file says running but hasn't updated in 5+ minutes without failures, check completion
                let inferredStatus = workflowProgress.status;
                let health = 'healthy';

                if (workflowProgress.status === 'running') {
                    if (age > 300000) {
                        // Stale - hasn't updated in 5+ minutes
                        if (hasFailed) {
                            inferredStatus = 'failed';
                            health = 'dead';
                        } else if (workflowProgress.completedSteps >= workflowProgress.totalSteps) {
                            inferredStatus = 'completed';
                            health = 'dead';
                        } else {
                            health = 'frozen';
                        }
                    } else if (age > 120000) {
                        health = 'stale';
                    }
                }

                // FIXED: Only add workflows to active list if they are actually running
                // Terminal states (cancelled, completed, failed) should NOT appear in active list
                // They will appear in the History tab instead
                const isTerminalState = ['cancelled', 'completed', 'failed'].includes(inferredStatus);
                const isActiveState = inferredStatus === 'running' || inferredStatus === 'starting' || inferredStatus === 'cancelling';
                // Include terminal states for 30 minutes so dashboard can show final step statuses
                const isRecentTerminal = isTerminalState && age < 1800000;
                const isRelevant = isActiveState || isRecentTerminal || (age < 1800000 && !isTerminalState);

                if (isRelevant && !alreadyRegistered) {
                    // Compute totalSteps and completedSteps from stepsDetail if top-level fields are missing
                    // The workflow progress file stores step data in stepsDetail array, not as direct fields
                    let completedSteps = workflowProgress.completedSteps;
                    let totalSteps = workflowProgress.totalSteps;

                    if ((completedSteps === undefined || completedSteps === null || completedSteps === 0) &&
                        workflowProgress.stepsDetail && workflowProgress.stepsDetail.length > 0) {
                        totalSteps = workflowProgress.stepsDetail.length;
                        completedSteps = workflowProgress.stepsDetail.filter(s => s.status === 'completed').length;
                    }

                    completedSteps = completedSteps || 0;
                    totalSteps = totalSteps || 0;

                    // Check if we got invalid data (0/0 is not valid for a running workflow)
                    const isRaceCondition = totalSteps === 0 && inferredStatus === 'running';

                    if (isRaceCondition) {
                        // Use cached values from last valid read if available
                        if (this.lastValidWorkflowProgress &&
                            this.lastValidWorkflowProgress.workflowName === workflowProgress.workflowName &&
                            this.lastValidWorkflowProgress.totalSteps > 0) {
                            console.log('Using cached progress data (race condition detected - got 0/0 steps)');
                            completedSteps = this.lastValidWorkflowProgress.completedSteps;
                            totalSteps = this.lastValidWorkflowProgress.totalSteps;
                        } else {
                            console.warn('Race condition detected (0/0 steps) but no valid cache available');
                        }
                    } else if (totalSteps > 0) {
                        // Cache this valid progress for future race condition recovery
                        this.lastValidWorkflowProgress = {
                            workflowName: workflowProgress.workflowName,
                            completedSteps: completedSteps,
                            totalSteps: totalSteps,
                            timestamp: Date.now()
                        };
                    }

                    // Add a synthetic process entry for the inline MCP workflow
                    const inlineProcess = {
                        pid: 'mcp-inline',
                        workflowName: workflowProgress.workflowName,
                        team: workflowProgress.team || 'unknown',
                        repositoryPath: workflowProgress.repositoryPath || codingRoot,
                        startTime: workflowProgress.startTime || workflowProgress.progress?.startTime,
                        lastHeartbeat: workflowProgress.lastUpdate || workflowProgress.progress?.lastUpdate,
                        status: inferredStatus,
                        completedSteps: completedSteps,
                        totalSteps: totalSteps,
                        currentStep: workflowProgress.currentStep || workflowProgress.progress?.currentSubstepId || workflowProgress.progress?.currentStepName || null,
                        stepsCompleted: workflowProgress.stepsCompleted || workflowProgress.progress?.completedSteps || [],
                        stepsFailed: workflowProgress.stepsFailed || [],
                        elapsedSeconds: workflowProgress.elapsedSeconds || workflowProgress.progress?.elapsedSeconds || Math.round((Date.now() - new Date(workflowProgress.startTime || workflowProgress.progress?.startTime).getTime()) / 1000),
                        logFile: null,
                        isAlive: inferredStatus === 'running',
                        health: health,
                        heartbeatAgeSeconds: Math.round(age / 1000),
                        progressPercent: totalSteps > 0
                            ? Math.round((completedSteps / totalSteps) * 100)
                            : 0,
                        steps: this.buildStepInfo(workflowProgress),
                        isInlineMCP: true, // Flag to indicate this is an inline MCP workflow
                        batchProgress: workflowProgress.batchProgress || null, // Batch progress for batch workflows
                        batchIterations: workflowProgress.batchIterations || null, // Per-batch step tracking for tracer
                        // Single-step debugging mode state. One reader for all four
                        // fields — see readWorkflowDebugState for why the nested
                        // config cannot be trusted on its own.
                        ...readWorkflowDebugState(workflowProgress),
                        stepPaused: workflowProgress.stepPaused === true,
                        pausedAtStep: workflowProgress.pausedAtStep || null,
                        // Batch phase step count (derived from workflow YAML)
                        batchPhaseStepCount: workflowProgress.batchPhaseStepCount || null,
                    };

                    detailedStatus.processes.push(inlineProcess);

                    // Update summary counts based on inferred status
                    if (inferredStatus === 'running' && health === 'healthy') {
                        detailedStatus.summary.running++;
                        detailedStatus.summary.total++;
                    } else if (inferredStatus === 'running' && health === 'stale') {
                        detailedStatus.summary.stale++;
                        detailedStatus.summary.total++;
                    } else if (health === 'frozen') {
                        detailedStatus.summary.frozen++;
                        detailedStatus.summary.total++;
                    }
                    // Don't count completed/failed in running totals
                }
            }

            // Enhance any other running registered processes with progress data
            if (workflowProgress && detailedStatus.processes) {
                for (const proc of detailedStatus.processes) {
                    if (proc.isInlineMCP) continue; // Skip inline processes, already enriched

                    // Match progress to process based on workflow name
                    if (proc.status === 'running' && workflowProgress.workflowName === proc.workflowName) {
                        proc.completedSteps = workflowProgress.completedSteps || 0;
                        proc.totalSteps = workflowProgress.totalSteps || 0;
                        proc.currentStep = workflowProgress.currentStep || workflowProgress.progress?.currentSubstepId || workflowProgress.progress?.currentStepName || null;
                        proc.stepsCompleted = workflowProgress.stepsCompleted || workflowProgress.progress?.completedSteps || [];
                        proc.stepsFailed = workflowProgress.stepsFailed || [];
                        proc.elapsedSeconds = workflowProgress.elapsedSeconds || workflowProgress.progress?.elapsedSeconds || 0;
                        proc.batchProgress = workflowProgress.batchProgress || null;
                        proc.batchIterations = workflowProgress.batchIterations || null;

                        // Build step info array for the graph visualization
                        proc.steps = this.buildStepInfo(workflowProgress);

                        // Single-step debugging mode state (must include for all processes, not just inline)
                        proc.singleStepMode = workflowProgress.config?.singleStepMode === true || workflowProgress.singleStepMode === true;
                        proc.stepPaused = workflowProgress.stepPaused === true;
                        proc.pausedAtStep = workflowProgress.pausedAtStep || null;
                        proc.stepIntoSubsteps = workflowProgress.stepIntoSubsteps === true;

                        // LLM Mock mode
                        proc.mockLLM = workflowProgress.config?.mockLLM === true || workflowProgress.mockLLM === true;
                        proc.mockLLMDelay = workflowProgress.mockLLMDelay || 500;

                        // Batch phase step count
                        proc.batchPhaseStepCount = workflowProgress.batchPhaseStepCount || null;
                    }
                }
            }

            // Add a unique refresh key to each process to force React re-renders
            // This ensures the UI updates even when the step data content is the same
            const timestamp = Date.now();
            if (detailedStatus.processes) {
                for (const proc of detailedStatus.processes) {
                    proc._refreshKey = `${proc.pid}-${timestamp}`;
                }
            }
            detailedStatus._lastRefresh = timestamp;

            res.json({
                status: 'success',
                data: detailedStatus
            });
        } catch (error) {
            console.error('Failed to get UKB processes:', error);
            res.status(500).json({
                status: 'error',
                message: 'Failed to retrieve UKB processes',
                error: error.message
            });
        }
    }

    /**
     * SSE endpoint for real-time workflow state updates
     * Uses file system watching to push updates immediately when workflow state changes
     */
    handleUKBStream(req, res) {
        // Set up SSE headers
        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Connection', 'keep-alive');
        res.setHeader('X-Accel-Buffering', 'no'); // Disable nginx buffering
        res.flushHeaders();

        const progressPath = join(codingRoot, '.data', 'workflow-progress.json');
        let lastSig = '';
        let lastContent = '';
        let lastStatus = null;
        let pollTimer = null;

        // Cadence: tight while a workflow is active, relaxed when idle.
        // workflow-progress.json is ~600 KB, so reading + parsing it 10x/sec
        // per connected SSE client (Chrome holds the socket open even with
        // the lid closed) was burning ~5 % container CPU at idle. Stat-gating
        // turns idle ticks into a single sub-microsecond syscall.
        const FAST_MS = 100;   // active workflow
        const SLOW_MS = 1000;  // completed / failed / null

        const sendUpdate = () => {
            try {
                if (existsSync(progressPath)) {
                    const stat = statSync(progressPath);
                    const sig = `${stat.mtimeMs}-${stat.size}`;
                    if (sig !== lastSig) {
                        lastSig = sig;
                        const content = readFileSync(progressPath, 'utf8');
                        if (content !== lastContent) {
                            lastContent = content;
                            const progress = JSON.parse(content);
                            const bridged = this.bridgeStateMachineToLegacy(progress);
                            const dataToSend = bridged || progress;
                            lastStatus = dataToSend?.status || null;
                            process.stderr.write(`[SSE-TX] ${new Date().toISOString().slice(11,23)} step=${dataToSend.currentStep} details=${dataToSend.stepsDetail?.length || 0}\n`);
                            res.write(`data: ${JSON.stringify(dataToSend)}\n\n`);
                        }
                    }
                } else if (lastContent !== 'null') {
                    lastContent = 'null';
                    lastSig = '';
                    lastStatus = null;
                    res.write(`data: null\n\n`);
                }
            } catch (error) {
                // Ignore read errors during rapid updates
            } finally {
                const delay = (lastStatus === 'running' || lastStatus === 'paused')
                    ? FAST_MS
                    : SLOW_MS;
                pollTimer = setTimeout(sendUpdate, delay);
            }
        };

        sendUpdate();

        // Send heartbeat every 15 seconds to keep connection alive
        const heartbeat = setInterval(() => {
            try {
                res.write(': heartbeat\n\n');
            } catch {
                // Connection closed
            }
        }, 15000);

        // Cleanup on connection close
        req.on('close', () => {
            if (pollTimer) clearTimeout(pollTimer);
            clearInterval(heartbeat);
        });
    }

    /**
     * Bridge state machine WorkflowState format to legacy flat format.
     * The state machine writes typed discriminated union states. The dashboard
     * expects a flat object with numeric completedSteps, stepsDetail array, etc.
     *
     * Returns null if the input is not in state machine format (already legacy).
     */
    bridgeStateMachineToLegacy(state) {
        // Detect state machine format: has nested 'progress' object with 'completedSteps' as array
        if (!state || !state.progress || !Array.isArray(state.progress?.completedSteps)) {
            // Check for terminal states that lack a progress object
            if (state && state.status === 'completed' && state.workflowId) {
                const WAVE_STEPS = ['wave1', 'wave2', 'wave3', 'wave4'];
                // Use enriched stepsDetail if available from state machine accumulation
                const completedStepsDetail = (state.stepsDetail && Array.isArray(state.stepsDetail) && state.stepsDetail.length > 0)
                    ? state.stepsDetail.map(s => ({ ...s, status: s.status || 'completed' }))
                    : WAVE_STEPS.map(name => ({ name, status: 'completed' }));
                return {
                    status: 'completed',
                    workflowName: state.workflowName || 'wave-analysis',
                    team: state.team || resolveScope(),
                    completedSteps: state.completedSteps || 4,
                    totalSteps: 4,
                    stepsDetail: completedStepsDetail,
                    stepsCompleted: WAVE_STEPS,
                    stepsFailed: [],
                    duration: state.duration,
                    elapsedSeconds: state.duration || 0,
                    startTime: null,
                    lastUpdate: null,
                    currentStep: null,
                    singleStepMode: false,
                    stepPaused: false,
                    pausedAtStep: null,
                    mockLLM: false,
                    mockLLMDelay: 500,
                    batchProgress: null,
                    batchIterations: null,
                };
            }
            if (state && state.status === 'failed' && state.workflowId) {
                const WAVE_STEPS = ['wave1', 'wave2', 'wave3', 'wave4'];
                const failedStep = state.failedStep || 'unknown';
                return {
                    status: 'failed',
                    workflowName: state.workflowName || 'wave-analysis',
                    team: state.team || resolveScope(),
                    completedSteps: state.progress?.completedSteps?.length || 0,
                    totalSteps: 4,
                    stepsDetail: WAVE_STEPS.map(name => ({
                        name,
                        status: name === failedStep ? 'failed' : 'pending',
                    })),
                    stepsCompleted: state.progress?.completedSteps || [],
                    stepsFailed: [failedStep],
                    error: state.error,
                    elapsedSeconds: 0,
                    startTime: state.progress?.startTime || null,
                    lastUpdate: state.progress?.lastUpdate || null,
                    currentStep: failedStep,
                    singleStepMode: state.config?.singleStepMode === true,
                    stepPaused: false,
                    pausedAtStep: null,
                    mockLLM: state.config?.mockLLM === true,
                    mockLLMDelay: state.config?.mockLLMDelay || 500,
                    batchProgress: null,
                    batchIterations: null,
                };
            }
            if (state && state.status === 'cancelled' && state.workflowId) {
                const WAVE_STEPS = ['wave1', 'wave2', 'wave3', 'wave4'];
                return {
                    status: 'cancelled',
                    workflowName: state.workflowName || 'wave-analysis',
                    team: state.team || resolveScope(),
                    completedSteps: 0,
                    totalSteps: 4,
                    stepsDetail: WAVE_STEPS.map(name => ({ name, status: 'pending' })),
                    stepsCompleted: [],
                    stepsFailed: [],
                    cancelledAt: state.cancelledAt,
                    lastStep: state.lastStep,
                    elapsedSeconds: 0,
                    startTime: null,
                    lastUpdate: null,
                    currentStep: state.lastStep || null,
                    singleStepMode: state.config?.singleStepMode === true,
                    stepPaused: false,
                    pausedAtStep: null,
                    mockLLM: state.config?.mockLLM === true,
                    mockLLMDelay: state.config?.mockLLMDelay || 500,
                    batchProgress: null,
                    batchIterations: null,
                };
            }
            // Not state machine format and not a recognized terminal state
            return null;
        }

        const progress = state.progress;
        const config = state.config || {};

        // Wave-analysis has 4 waves as top-level steps
        const WAVE_STEPS = ['wave1', 'wave2', 'wave3', 'wave4'];
        const completedStepNames = new Set(progress.completedSteps || []);

        // Build stepsDetail array matching wave-analysis structure
        let stepsDetail;
        if (state.stepsDetail && Array.isArray(state.stepsDetail) && state.stepsDetail.length > 0) {
            // State machine has enriched stepsDetail from step-complete events — use directly
            const enrichedSteps = state.stepsDetail.map(step => ({
                ...step,
                status: step.status || 'completed',
            }));
            // Add any remaining pending waves not yet in stepsDetail
            const completedNames = new Set(enrichedSteps.map(s => s.name));
            for (const waveName of WAVE_STEPS) {
                if (!completedNames.has(waveName)) {
                    const waveIdx = WAVE_STEPS.indexOf(waveName);
                    enrichedSteps.push({
                        name: waveName,
                        status: progress.currentWave === waveIdx + 1 ? 'running' : 'pending',
                        startTime: progress.currentWave === waveIdx + 1 ? progress.startTime : null,
                    });
                }
            }
            stepsDetail = enrichedSteps;
        } else {
            // Fallback: build minimal stepsDetail from progress fields (backward compat)
            stepsDetail = WAVE_STEPS.map((waveName, idx) => {
                let status = 'pending';
                if (completedStepNames.has(waveName)) {
                    status = 'completed';
                } else if (progress.currentWave === idx + 1) {
                    status = 'running';
                }
                return {
                    name: waveName,
                    status,
                    startTime: status !== 'pending' ? progress.startTime : null,
                };
            });
        }

        return {
            status: state.status === 'paused' ? 'running' : state.status,
            workflowName: state.workflowName || 'wave-analysis',
            team: state.team || resolveScope(),
            startTime: progress.startTime,
            lastUpdate: progress.lastUpdate,
            currentStep: progress.currentSubstepId || progress.currentStepName,
            completedSteps: progress.completedSteps.length,
            totalSteps: WAVE_STEPS.length,
            stepsDetail,
            stepsCompleted: progress.completedSteps,
            stepsFailed: [],
            elapsedSeconds: progress.elapsedSeconds || 0,
            repositoryPath: null,
            // Single-step mode fields. These read ONLY the nested config until
            // now, which is the production defaults for every obs-api run — so a
            // debug run reported itself as neither mocked nor single-stepped.
            // `state` IS the raw progress file here, so the shared reader sees
            // both levels. See readWorkflowDebugState.
            ...readWorkflowDebugState(state),
            // stepPaused is set by wave-controller directly on the progress file root, not via state machine
            stepPaused: state.stepPaused === true || state.status === 'paused',
            pausedAtStep: state.pausedAtStep || (state.status === 'paused' && state.pausedAt ? state.pausedAt.step : null),
            // Wave-specific data for the trace modal
            currentWave: progress.currentWave,
            totalWaves: progress.totalWaves || 4,
            currentSubstepId: progress.currentSubstepId,
            batchProgress: null,
            batchIterations: null,
        };
    }

    /**
     * Build step info array from workflow progress for visualization
     * Uses stepsDetail if available (new format with timing), falls back to basic info
     * Now includes ALL known workflow steps with their actual status
     */
    buildStepInfo(progress) {
        // Detect wave-analysis format (has currentWave or wave step names)
        if (progress.currentWave || progress.stepsCompleted?.some(s => s.startsWith('wave'))) {
            return progress.stepsDetail || [];
        }

        // If we have detailed step info, use it directly
        if (progress.stepsDetail && Array.isArray(progress.stepsDetail)) {
            return progress.stepsDetail;
        }

        // Known workflow steps in order (for complete-analysis workflow)
        const KNOWN_STEPS = [
            'analyze_git_history',
            'analyze_vibe_history',
            'semantic_analysis',
            'web_search',
            'generate_insights',
            'generate_observations',
            'classify_with_ontology',
            'index_codebase',
            'link_documentation',
            'transform_code_entities',
            'quality_assurance',
            'persist_results',
            'deduplicate_insights',
            'validate_content',
        ];

        const completed = new Set(progress.stepsCompleted || []);
        const failed = new Set(progress.stepsFailed || []);
        const currentStep = progress.currentStep;

        // Build a map of step outputs from batchIterations (for batch workflows)
        const stepOutputsMap = {};
        if (progress.batchIterations && Array.isArray(progress.batchIterations)) {
            // Search through all batches to collect step outputs
            for (const batch of progress.batchIterations) {
                for (const step of batch.steps || []) {
                    if (step.outputs && Object.keys(step.outputs).length > 0) {
                        // Keep the most recent outputs for each step
                        stepOutputsMap[step.name] = {
                            outputs: step.outputs,
                            duration: step.duration,
                            tokensUsed: step.tokensUsed,
                            llmProvider: step.llmProvider,
                            llmCalls: step.llmCalls
                        };
                    }
                }
            }
        }

        // Build steps array with status for all known steps
        const steps = [];
        let reachedCurrent = false;

        for (const stepName of KNOWN_STEPS) {
            let status = 'pending';

            if (completed.has(stepName)) {
                status = 'completed';
            } else if (failed.has(stepName)) {
                status = 'failed';
            } else if (currentStep === stepName) {
                status = 'running';
                reachedCurrent = true;
            } else if (!reachedCurrent && !currentStep) {
                // If no current step set but workflow is still running,
                // infer which step should be running based on completed count
                const completedCount = completed.size;
                const stepIndex = KNOWN_STEPS.indexOf(stepName);

                // The step immediately after all completed steps should be running
                // (unless workflow is finished or failed)
                if (stepIndex === completedCount && progress.status === 'running') {
                    status = 'running';
                    reachedCurrent = true;
                }
            }

            // Include outputs from batchIterations if available
            const stepData = { name: stepName, status };
            if (stepOutputsMap[stepName]) {
                Object.assign(stepData, stepOutputsMap[stepName]);
            }
            steps.push(stepData);
        }

        // Also add any steps from completed/failed that aren't in KNOWN_STEPS
        for (const stepName of completed) {
            if (!KNOWN_STEPS.includes(stepName)) {
                steps.push({ name: stepName, status: 'completed' });
            }
        }
        for (const stepName of failed) {
            if (!KNOWN_STEPS.includes(stepName)) {
                steps.push({ name: stepName, status: 'failed' });
            }
        }

        return steps;
    }

    /**
     * Cleanup stale/frozen UKB processes
     */
    async handleUKBCleanup(req, res) {
        try {
            const { dryRun = false } = req.body;
            const ukbManager = new UKBProcessManager();
            const cleaned = ukbManager.cleanupStaleProcesses(dryRun);

            res.json({
                status: 'success',
                data: {
                    dryRun,
                    cleaned,
                    timestamp: new Date().toISOString()
                }
            });
        } catch (error) {
            console.error('Failed to cleanup UKB processes:', error);
            res.status(500).json({
                status: 'error',
                message: 'Failed to cleanup UKB processes',
                error: error.message
            });
        }
    }

    /**
     * Cancel/kill a running or frozen workflow
     * Writes abort signal file AND resets workflow-progress.json
     * For MCP-inline workflows, uses abort signal file (no PID to kill)
     */
    async handleCancelWorkflow(req, res) {
        try {
            const { killProcesses = false } = req.body;
            const progressPath = join(codingRoot, '.data', 'workflow-progress.json');
            const abortPath = join(codingRoot, '.data', 'workflow-abort.json');

            let previousState = null;
            let killedProcesses = [];
            let killedWorkflowPid = null;
            let usedAbortSignal = false;

            // The UKB workflows run INSIDE obs-api (it owns the km-core store),
            // so there is no PID to kill, and the run checks the state machine
            // in that process — not the files written below. Cancel it there
            // first. Best-effort: obs-api being down must not stop the reset.
            let inProcessCancel = null;
            try {
                const base = process.env.OBS_API_URL || 'http://host.docker.internal:12436';
                const resp = await fetch(`${base}/api/workflows/cancel`, {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({ reason: 'User cancelled via dashboard' }),
                    signal: AbortSignal.timeout(5000),
                });
                inProcessCancel = await resp.json();
            } catch (e) {
                inProcessCancel = { success: false, error: e.message };
            }

            // Read current state before resetting
            if (existsSync(progressPath)) {
                try {
                    previousState = JSON.parse(readFileSync(progressPath, 'utf8'));
                } catch (e) {
                    // Ignore parse errors
                }
            }

            // CRITICAL: Write abort signal file FIRST
            // This is checked by the coordinator before every progress write
            // Works for BOTH MCP-inline workflows and external processes
            if (previousState?.executionId || previousState?.workflowId) {
                const abortSignal = {
                    abort: true,
                    workflowId: previousState.executionId || previousState.workflowId,
                    workflowName: previousState.workflowName,
                    timestamp: new Date().toISOString(),
                    reason: 'User cancelled via dashboard'
                };
                writeFileSync(abortPath, JSON.stringify(abortSignal, null, 2));
                usedAbortSignal = true;
                console.log(`🛑 Wrote abort signal for workflow: ${abortSignal.workflowId}`);
            }

            // For numeric PIDs (non-MCP-inline), also try to kill the process
            if (killProcesses && previousState?.pid && typeof previousState.pid === 'number') {
                try {
                    const pid = previousState.pid;
                    // Check if process is still running
                    try {
                        process.kill(pid, 0); // Signal 0 = check if process exists
                        // Process exists, kill it with SIGTERM first
                        console.log(`🛑 Sending SIGTERM to workflow process PID ${pid}`);
                        process.kill(pid, 'SIGTERM');
                        killedWorkflowPid = pid;

                        // Give process time to terminate gracefully
                        await new Promise(resolve => setTimeout(resolve, 1000));

                        // Check if process is still running - if so, force kill with SIGKILL
                        try {
                            process.kill(pid, 0); // Check if still exists
                            console.log(`🛑 Process ${pid} still alive after SIGTERM, sending SIGKILL`);
                            process.kill(pid, 'SIGKILL');
                            await new Promise(resolve => setTimeout(resolve, 500));
                        } catch (checkErr) {
                            // Process terminated after SIGTERM - good
                            console.log(`✅ Process ${pid} terminated after SIGTERM`);
                        }
                    } catch (e) {
                        if (e.code !== 'ESRCH') {
                            // ESRCH = process doesn't exist, which is fine
                            console.warn(`Warning killing PID ${pid}: ${e.message}`);
                        }
                    }
                } catch (e) {
                    console.error(`Failed to kill workflow process: ${e.message}`);
                }
            }

            // Reset workflow progress to a CLEAN cancelled state
            // CRITICAL: All identifying fields must be cleared to prevent zombie detection
            const resetState = {
                status: 'cancelled',
                workflowName: previousState?.workflowName || null,
                workflowId: null, // Clear to prevent ghost detection
                executionId: null, // Clear to prevent ghost detection
                pid: null, // Clear to prevent process lookups
                previousStatus: previousState?.status || 'unknown',
                cancelledAt: new Date().toISOString(),
                stepsDetail: [],
                startTime: null, // Clear to prevent "Connecting..." state
                lastUpdate: new Date().toISOString(),
                // Keep some diagnostic info for history
                _cancelledWorkflowId: previousState?.executionId || previousState?.workflowId || null,
                _cancelledWorkflowName: previousState?.workflowName || null
            };

            writeFileSync(progressPath, JSON.stringify(resetState, null, 2));

            // Clear the cached valid workflow progress to prevent stale data
            this.lastValidWorkflowProgress = null;

            // Also cleanup any orphaned/stale processes
            if (killProcesses) {
                const ukbManager = new UKBProcessManager();
                killedProcesses = ukbManager.cleanupStaleProcesses(false);
            }

            // Clean up abort signal file after a longer delay (ensure coordinator sees it)
            // Extended to 15s to handle slow step completions
            setTimeout(() => {
                try {
                    if (existsSync(abortPath)) {
                        unlinkSync(abortPath);
                        console.log('🧹 Cleaned up abort signal file after cancellation');
                    }
                } catch (e) {
                    console.warn('Failed to cleanup abort signal file:', e.message);
                }
            }, 15000);

            console.log(`🛑 Workflow cancelled: ${previousState?.workflowName || 'unknown'} (was: ${previousState?.status || 'unknown'})${usedAbortSignal ? ' [abort signal sent]' : ''}`);

            res.json({
                status: 'success',
                data: {
                    cancelled: true,
                    previousWorkflow: previousState?.workflowName || null,
                    previousStatus: previousState?.status || 'unknown',
                    completedSteps: previousState?.completedSteps || 0,
                    totalSteps: previousState?.totalSteps || 0,
                    killedWorkflowPid,
                    killedStaleProcesses: killedProcesses.length,
                    usedAbortSignal,
                    inProcessCancel,
                    timestamp: new Date().toISOString()
                }
            });
        } catch (error) {
            console.error('Failed to cancel workflow:', error);
            res.status(500).json({
                status: 'error',
                message: 'Failed to cancel workflow',
                error: error.message
            });
        }
    }

    /**
     * Enable/disable single-step debugging mode for workflow execution
     * When enabled, workflow pauses after each step and waits for step-advance signal
     */
    async handleSingleStepMode(req, res) {
        try {
            const { enabled } = req.body;
            const progressPath = join(codingRoot, '.data', 'workflow-progress.json');

            // Read current progress (or create empty state)
            let progress = {};
            if (existsSync(progressPath)) {
                try {
                    progress = JSON.parse(readFileSync(progressPath, 'utf8'));
                } catch (e) {
                    // Start fresh
                }
            }

            // Update single-step mode state
            progress.singleStepMode = !!enabled;
            progress.singleStepUpdatedAt = new Date().toISOString();

            // If disabling, also clear any pause state
            if (!enabled) {
                progress.stepPaused = false;
                progress.pausedAtStep = null;
            }

            writeFileSync(progressPath, JSON.stringify(progress, null, 2));

            console.log(`🔧 Single-step mode ${enabled ? 'enabled' : 'disabled'}`);

            res.json({
                status: 'success',
                data: {
                    singleStepMode: progress.singleStepMode,
                    timestamp: progress.singleStepUpdatedAt
                }
            });
        } catch (error) {
            console.error('Failed to set single-step mode:', error);
            res.status(500).json({
                status: 'error',
                message: 'Failed to set single-step mode',
                error: error.message
            });
        }
    }

    /**
     * Advance to next step when in single-step mode
     * Clears the stepPaused flag to allow workflow to continue to next step
     */
    async handleStepAdvance(req, res) {
        try {
            const progressPath = join(codingRoot, '.data', 'workflow-progress.json');

            if (!existsSync(progressPath)) {
                return res.status(404).json({
                    status: 'error',
                    message: 'No workflow in progress'
                });
            }

            const progress = JSON.parse(readFileSync(progressPath, 'utf8'));

            if (!progress.singleStepMode && !progress.config?.singleStepMode) {
                return res.json({
                    status: 'success',
                    message: 'Single-step mode not enabled, nothing to advance',
                    data: { singleStepMode: false }
                });
            }

            if (!progress.stepPaused) {
                return res.json({
                    status: 'success',
                    message: 'Not currently paused',
                    data: { stepPaused: false, singleStepMode: true }
                });
            }

            // Clear pause flag to allow advancement
            const previousStep = progress.pausedAtStep;
            progress.stepPaused = false;
            progress.resumeRequestedAt = new Date().toISOString();
            // Handle step-into substeps mode
            // "Into" button: Set stepIntoSubsteps=true to pause at each sub-step
            // "Step" button: Set stepIntoSubsteps=false to skip sub-steps and go to next main step
            if (req.body && req.body.stepInto === true) {
                progress.stepIntoSubsteps = true;
            } else if (req.body && req.body.stepInto === false) {
                progress.stepIntoSubsteps = false;
            }
            // Keep pausedAtStep for reference until next step starts

            writeFileSync(progressPath, JSON.stringify(progress, null, 2));

            console.log(`▶️ Step advance requested (was paused at: ${previousStep})`);

            res.json({
                status: 'success',
                data: {
                    advanced: true,
                    previousStep,
                    timestamp: progress.resumeRequestedAt
                }
            });
        } catch (error) {
            console.error('Failed to advance step:', error);
            res.status(500).json({
                status: 'error',
                message: 'Failed to advance step',
                error: error.message
            });
        }
    }

    /**
     * Enable/disable LLM mock mode for workflow execution
     * When enabled, all LLM calls return plausible mock data instead of making real API calls
     * Useful for testing frontend logic without incurring API costs
     */
    async handleMockLLM(req, res) {
        try {
            const { enabled, delay } = req.body;
            const progressPath = join(codingRoot, '.data', 'workflow-progress.json');

            // Read current progress (or create empty state)
            let progress = {};
            if (existsSync(progressPath)) {
                try {
                    progress = JSON.parse(readFileSync(progressPath, 'utf8'));
                } catch (e) {
                    // Start fresh
                }
            }

            // Update mock LLM mode state
            progress.mockLLM = !!enabled;
            progress.mockLLMUpdatedAt = new Date().toISOString();

            // Optional: custom delay for mock responses (default 500ms)
            if (delay !== undefined && typeof delay === 'number') {
                progress.mockLLMDelay = Math.max(0, Math.min(5000, delay)); // Clamp between 0-5000ms
            }

            writeFileSync(progressPath, JSON.stringify(progress, null, 2));

            // Logging handled via existing pattern
            res.json({
                status: 'success',
                data: {
                    mockLLM: progress.mockLLM,
                    mockLLMDelay: progress.mockLLMDelay || 500,
                    timestamp: progress.mockLLMUpdatedAt
                }
            });
        } catch (error) {
            console.error('Failed to set LLM mock mode:', error);
            res.status(500).json({
                status: 'error',
                message: 'Failed to set LLM mock mode',
                error: error.message
            });
        }
    }

    /**
     * Get current LLM state (global mode and per-agent overrides)
     */
    async handleGetLLMState(req, res) {
        try {
            const progressPath = join(codingRoot, '.data', 'workflow-progress.json');

            let llmState = {
                globalMode: 'public',
                perAgentOverrides: {},
                updatedAt: null
            };

            if (existsSync(progressPath)) {
                try {
                    const progress = JSON.parse(readFileSync(progressPath, 'utf8'));
                    if (progress.llmState) {
                        llmState = {
                            globalMode: progress.llmState.globalMode || 'public',
                            perAgentOverrides: progress.llmState.perAgentOverrides || {},
                            updatedAt: progress.llmState.updatedAt || null
                        };
                    } else if (progress.mockLLM) {
                        // Legacy: convert mockLLM flag to llmState
                        llmState.globalMode = 'mock';
                    }
                } catch (e) {
                    // Use defaults
                }
            }

            res.json({
                status: 'success',
                data: llmState
            });
        } catch (error) {
            console.error('Failed to get LLM state:', error);
            res.status(500).json({
                status: 'error',
                message: 'Failed to get LLM state',
                error: error.message
            });
        }
    }

    /**
     * Set global LLM mode for all agents
     * @body mode: 'mock' | 'local' | 'public'
     */
    async handleSetGlobalLLMMode(req, res) {
        try {
            const { mode } = req.body;

            if (!['mock', 'local', 'public'].includes(mode)) {
                return res.status(400).json({
                    status: 'error',
                    message: 'Invalid mode. Must be one of: mock, local, public'
                });
            }

            const progressPath = join(codingRoot, '.data', 'workflow-progress.json');

            // Read current progress (or create empty state)
            let progress = {};
            if (existsSync(progressPath)) {
                try {
                    progress = JSON.parse(readFileSync(progressPath, 'utf8'));
                } catch (e) {
                    // Start fresh
                }
            }

            // Initialize or update llmState
            if (!progress.llmState) {
                progress.llmState = { globalMode: 'public', perAgentOverrides: {} };
            }

            progress.llmState.globalMode = mode;
            progress.llmState.updatedAt = new Date().toISOString();

            // Also update legacy mockLLM flag for backward compatibility
            progress.mockLLM = mode === 'mock';
            progress.mockLLMUpdatedAt = progress.llmState.updatedAt;

            writeFileSync(progressPath, JSON.stringify(progress, null, 2));

            res.json({
                status: 'success',
                data: {
                    globalMode: mode,
                    updatedAt: progress.llmState.updatedAt
                }
            });
        } catch (error) {
            console.error('Failed to set global LLM mode:', error);
            res.status(500).json({
                status: 'error',
                message: 'Failed to set global LLM mode',
                error: error.message
            });
        }
    }

    /**
     * Set LLM mode for a specific agent
     * @body agentId: string - The agent ID
     * @body mode: 'mock' | 'local' | 'public'
     */
    async handleSetAgentLLMMode(req, res) {
        try {
            const { agentId, mode } = req.body;

            if (!agentId || typeof agentId !== 'string') {
                return res.status(400).json({
                    status: 'error',
                    message: 'agentId is required'
                });
            }

            if (!['mock', 'local', 'public'].includes(mode)) {
                return res.status(400).json({
                    status: 'error',
                    message: 'Invalid mode. Must be one of: mock, local, public'
                });
            }

            const progressPath = join(codingRoot, '.data', 'workflow-progress.json');

            // Read current progress (or create empty state)
            let progress = {};
            if (existsSync(progressPath)) {
                try {
                    progress = JSON.parse(readFileSync(progressPath, 'utf8'));
                } catch (e) {
                    // Start fresh
                }
            }

            // Initialize llmState if not present
            if (!progress.llmState) {
                progress.llmState = { globalMode: 'public', perAgentOverrides: {} };
            }
            if (!progress.llmState.perAgentOverrides) {
                progress.llmState.perAgentOverrides = {};
            }

            progress.llmState.perAgentOverrides[agentId] = mode;
            progress.llmState.updatedAt = new Date().toISOString();

            writeFileSync(progressPath, JSON.stringify(progress, null, 2));

            res.json({
                status: 'success',
                data: {
                    agentId,
                    mode,
                    updatedAt: progress.llmState.updatedAt
                }
            });
        } catch (error) {
            console.error('Failed to set agent LLM mode:', error);
            res.status(500).json({
                status: 'error',
                message: 'Failed to set agent LLM mode',
                error: error.message
            });
        }
    }

    /**
     * Clear LLM mode override for a specific agent (revert to global)
     * @param agentId: string - The agent ID (from URL path)
     */
    async handleClearAgentLLMOverride(req, res) {
        try {
            const { agentId } = req.params;

            if (!agentId) {
                return res.status(400).json({
                    status: 'error',
                    message: 'agentId is required'
                });
            }

            const progressPath = join(codingRoot, '.data', 'workflow-progress.json');

            if (!existsSync(progressPath)) {
                return res.json({
                    status: 'success',
                    data: { agentId, cleared: false, reason: 'No progress file' }
                });
            }

            let progress = JSON.parse(readFileSync(progressPath, 'utf8'));

            if (!progress.llmState?.perAgentOverrides?.[agentId]) {
                return res.json({
                    status: 'success',
                    data: { agentId, cleared: false, reason: 'No override for this agent' }
                });
            }

            delete progress.llmState.perAgentOverrides[agentId];
            progress.llmState.updatedAt = new Date().toISOString();

            writeFileSync(progressPath, JSON.stringify(progress, null, 2));

            res.json({
                status: 'success',
                data: {
                    agentId,
                    cleared: true,
                    updatedAt: progress.llmState.updatedAt
                }
            });
        } catch (error) {
            console.error('Failed to clear agent LLM override:', error);
            res.status(500).json({
                status: 'error',
                message: 'Failed to clear agent LLM override',
                error: error.message
            });
        }
    }

    /**
     * Start a new UKB workflow
     */
    async handleStartUKBWorkflow(req, res) {
        try {
            const {
                workflowName = 'complete-analysis',
                team = 'coding',
                repositoryPath,
                // Debug/testing options
                singleStepMode = false,
                mockLLM = false,
                mockLLMDelay = 500,
                maxBatches
            } = req.body;
            const repoPath = repositoryPath || codingRoot;

            // Clean up any stale abort signal from previous cancelled workflow
            const abortPath = join(codingRoot, '.data', 'workflow-abort.json');
            if (existsSync(abortPath)) {
                try {
                    unlinkSync(abortPath);
                    console.log('🧹 Cleaned up stale abort signal file');
                } catch (e) {
                    console.warn('Failed to cleanup abort file:', e.message);
                }
            }

            // Initialize progress file with debug/test settings BEFORE starting workflow
            // This ensures the coordinator sees these settings from the very first step
            const progressPath = join(codingRoot, '.data', 'workflow-progress.json');

            // Check for existing active workflow and kill it before starting a new one
            if (existsSync(progressPath)) {
                try {
                    const existing = JSON.parse(readFileSync(progressPath, 'utf8'));
                    if (existing.status === 'running' || existing.status === 'starting') {
                        if (existing.pid && typeof existing.pid === 'number') {
                            try { process.kill(existing.pid, 'SIGTERM'); } catch (e) { /* already dead */ }
                        }
                        const existingAbortPath = join(codingRoot, '.data', 'workflow-abort.json');
                        writeFileSync(existingAbortPath, JSON.stringify({
                            abort: true,
                            workflowId: existing.workflowId || existing.executionId,
                            reason: 'Replaced by new workflow start'
                        }));
                        // Brief delay to let abort signal propagate
                        await new Promise(resolve => setTimeout(resolve, 500));
                        // Clean up abort file so new workflow doesn't immediately abort
                        try { unlinkSync(existingAbortPath); } catch (e) { /* ignore */ }
                    }
                } catch (e) {
                    // Ignore parse errors on stale progress file
                }
            }

            const workflowId = `wf-${Date.now()}-${Math.random().toString(36).substring(2, 8)}`;
            const initialProgress = {
                status: 'starting',
                workflowId,
                workflowName,
                team,
                repositoryPath: repoPath,
                // Debug/testing settings must be set BEFORE workflow starts
                singleStepMode: !!singleStepMode,
                mockLLM: !!mockLLM,
                mockLLMDelay: mockLLMDelay || 500,
                startTime: new Date().toISOString(),
                lastUpdate: new Date().toISOString()
            };
            writeFileSync(progressPath, JSON.stringify(initialProgress, null, 2));
            console.log(`🎬 Initialized progress file with singleStepMode=${singleStepMode}, mockLLM=${mockLLM}`);

            const ukbManager = new UKBProcessManager();
            const result = await ukbManager.startWorkflow(workflowName, team, repoPath);

            res.json({
                status: 'success',
                data: result
            });
        } catch (error) {
            console.error('Failed to start UKB workflow:', error);
            res.status(500).json({
                status: 'error',
                message: 'Failed to start UKB workflow',
                error: error.message
            });
        }
    }

    /**
     * Known project paths that may contain workflow reports: the tools checkout
     * plus every discovered repo (lib/teams/discover.mjs — host paths mapped to
     * this container's mounts) that has .data/workflow-reports.
     */
    getKnownProjectPaths() {
        const projectPaths = [codingRoot]; // Always include the tools checkout
        try {
            for (const repo of discoveredProjects({ codingRoot })) {
                if (resolvePath(repo.path) === resolvePath(codingRoot)) continue;
                if (existsSync(join(repo.path, '.data', 'workflow-reports'))) projectPaths.push(repo.path);
            }
        } catch (error) {
            console.warn('Failed to list discovered projects:', error.message);
        }
        return projectPaths;
    }

    /**
     * Get migration divergence data from comparison log.
     * Returns the most recent comparison entry, or empty divergences if no log exists.
     */
    handleGetMigrationDivergences(req, res) {
        try {
            const logPath = join(codingRoot, '.data', 'comparison-log.json');
            if (!existsSync(logPath)) {
                return res.json({ divergences: [] });
            }
            const logData = JSON.parse(readFileSync(logPath, 'utf8'));
            if (!Array.isArray(logData) || logData.length === 0) {
                return res.json({ divergences: [] });
            }
            // Return the last (most recent) entry
            const latest = logData[logData.length - 1];
            return res.json({
                divergences: latest.divergences || [],
                timestamp: latest.timestamp,
                legacyPath: latest.legacyPath,
                newPath: latest.newPath,
            });
        } catch (error) {
            return res.json({ divergences: [], error: error.message });
        }
    }

    /**
     * Get list of historical UKB workflow reports
     * Aggregates reports from ALL known projects, not just coding
     */
    handleGetUKBHistory(req, res) {
        try {
            const allReports = [];
            const projectPaths = this.getKnownProjectPaths();

            for (const projectPath of projectPaths) {
                const reportsDir = join(projectPath, '.data', 'workflow-reports');
                const projectName = projectPath.split('/').pop();

                if (!existsSync(reportsDir)) continue;

                const files = readdirSync(reportsDir)
                    .filter(f => f.endsWith('.md'));

                for (const filename of files) {
                    try {
                        const filePath = join(reportsDir, filename);
                        const content = readFileSync(filePath, 'utf8');

                        // Parse basic metadata from markdown
                        const workflowMatch = content.match(/\*\*Workflow:\*\*\s*(.+)/);
                        const executionIdMatch = content.match(/\*\*Execution ID:\*\*\s*(.+)/);
                        const statusMatch = content.match(/\*\*Status:\*\*\s*.*?(COMPLETED|FAILED|RUNNING)/i);
                        const startTimeMatch = content.match(/\*\*Start Time:\*\*\s*(.+)/);
                        const endTimeMatch = content.match(/\*\*End Time:\*\*\s*(.+)/);
                        const durationMatch = content.match(/\*\*Duration:\*\*\s*(.+)/);
                        const stepsMatch = content.match(/Steps Completed \| (\d+)\/(\d+)/);
                        const teamMatch = content.match(/"team":\s*"([^"]+)"/);
                        const repoMatch = content.match(/"repositoryPath":\s*"([^"]+)"/);

                        allReports.push({
                            id: filename.replace('.md', ''),
                            filename,
                            project: projectName, // Add source project for clarity
                            workflowName: workflowMatch?.[1]?.trim() || 'unknown',
                            executionId: executionIdMatch?.[1]?.trim() || filename.replace('.md', ''),
                            status: statusMatch?.[1]?.toLowerCase() || 'unknown',
                            startTime: startTimeMatch?.[1]?.trim() || null,
                            endTime: endTimeMatch?.[1]?.trim() || null,
                            duration: durationMatch?.[1]?.trim() || null,
                            completedSteps: stepsMatch ? parseInt(stepsMatch[1]) : 0,
                            totalSteps: stepsMatch ? parseInt(stepsMatch[2]) : 0,
                            team: teamMatch?.[1] || projectName,
                            repositoryPath: repoMatch?.[1] || projectPath
                        });
                    } catch (parseError) {
                        console.warn(`Failed to parse report ${filename}:`, parseError.message);
                    }
                }
            }

            // Sort all reports by timestamp (newest first), ignoring workflow type
            // Filename format: {workflow-type}-{timestamp}.md
            // Extract timestamp for sorting: 2025-12-12T08-06-36-145Z
            allReports.sort((a, b) => {
                const extractTimestamp = (filename) => {
                    const match = filename.match(/(\d{4}-\d{2}-\d{2}T[\d-]+Z)/);
                    return match ? match[1] : '';
                };
                return extractTimestamp(b.filename).localeCompare(extractTimestamp(a.filename));
            });

            // Optional filtering
            const { limit = 50, team, status, workflowName, project } = req.query;
            let filteredReports = allReports;

            if (team) {
                filteredReports = filteredReports.filter(r => r.team === team);
            }
            if (status) {
                filteredReports = filteredReports.filter(r => r.status === status.toLowerCase());
            }
            if (workflowName) {
                filteredReports = filteredReports.filter(r => r.workflowName === workflowName);
            }
            if (project) {
                filteredReports = filteredReports.filter(r => r.project === project);
            }

            res.json({
                status: 'success',
                data: filteredReports.slice(0, parseInt(limit)),
                total: filteredReports.length,
                projectsScanned: projectPaths.map(p => p.split('/').pop())
            });
        } catch (error) {
            console.error('Failed to get UKB history:', error);
            res.status(500).json({
                status: 'error',
                message: 'Failed to get UKB history',
                error: error.message
            });
        }
    }

    /**
     * Get detailed UKB workflow report by ID
     * Searches across all known project paths
     */
    handleGetUKBHistoryDetail(req, res) {
        try {
            const { reportId } = req.params;
            const projectPaths = this.getKnownProjectPaths();

            // Find the report file across all project paths
            let filePath = null;
            let projectName = null;

            // First try exact filename match
            for (const projectPath of projectPaths) {
                const candidatePath = join(projectPath, '.data', 'workflow-reports', `${reportId}.md`);
                if (existsSync(candidatePath)) {
                    filePath = candidatePath;
                    projectName = projectPath.split('/').pop();
                    break;
                }
            }

            // If not found by filename, search by execution ID inside report files
            if (!filePath) {
                for (const projectPath of projectPaths) {
                    const reportsDir = join(projectPath, '.data', 'workflow-reports');
                    if (!existsSync(reportsDir)) continue;

                    const files = readdirSync(reportsDir).filter(f => f.endsWith('.md'));
                    for (const file of files) {
                        const candidatePath = join(reportsDir, file);
                        try {
                            const content = readFileSync(candidatePath, 'utf8');
                            // Check if this report's execution ID matches
                            const executionIdMatch = content.match(/\*\*Execution ID:\*\*\s*(.+)/);
                            if (executionIdMatch && executionIdMatch[1].trim() === reportId) {
                                filePath = candidatePath;
                                projectName = projectPath.split('/').pop();
                                break;
                            }
                        } catch (e) {
                            // Skip unreadable files
                        }
                    }
                    if (filePath) break;
                }
            }

            if (!filePath) {
                return res.status(404).json({
                    status: 'error',
                    message: 'Report not found',
                    projectsSearched: projectPaths.map(p => p.split('/').pop())
                });
            }

            const content = readFileSync(filePath, 'utf8');

            // Parse full report details
            const workflowMatch = content.match(/\*\*Workflow:\*\*\s*(.+)/);
            const executionIdMatch = content.match(/\*\*Execution ID:\*\*\s*(.+)/);
            const statusMatch = content.match(/\*\*Status:\*\*\s*.*?(COMPLETED|FAILED|RUNNING)/i);
            const startTimeMatch = content.match(/\*\*Start Time:\*\*\s*(.+)/);
            const endTimeMatch = content.match(/\*\*End Time:\*\*\s*(.+)/);
            const durationMatch = content.match(/\*\*Duration:\*\*\s*(.+)/);
            const stepsMatch = content.match(/Steps Completed \| (\d+)\/(\d+)/);
            const entitiesCreatedMatch = content.match(/Entities Created \| (\d+)/);
            const entitiesUpdatedMatch = content.match(/Entities Updated \| (\d+)/);
            const teamMatch = content.match(/"team":\s*"([^"]+)"/);
            const repoMatch = content.match(/"repositoryPath":\s*"([^"]+)"/);

            // Parse recommendations
            const recommendationsSection = content.match(/## Recommendations\n\n([\s\S]*?)(?=\n## |$)/);
            const recommendations = recommendationsSection?.[1]
                ?.split('\n')
                .filter(line => line.match(/^\d+\./))
                .map(line => line.replace(/^\d+\.\s*/, '').trim()) || [];

            // Parse step details - split content by step sections
            const stepSections = content.split(/(?=### \d+\. )/);
            const steps = [];

            for (const section of stepSections) {
                const headerMatch = section.match(/### (\d+)\. (.+?)\n\n\*\*Agent:\*\*\s*(.+?)\n\*\*Action:\*\*\s*(.+?)\n\*\*Status:\*\*\s*.*?(success|failed|skipped)\n\*\*Duration:\*\*\s*(.+)/i);
                if (headerMatch) {
                    // Extract errors if present
                    const errorsMatch = section.match(/#### Errors\n\n([\s\S]*?)(?=\n---|\n###|$)/);
                    const errors = errorsMatch?.[1]
                        ?.split('\n')
                        .filter(line => line.startsWith('- '))
                        .map(line => line.replace(/^- /, '').trim()) || [];

                    // Extract outputs JSON if present
                    const outputsMatch = section.match(/#### Outputs\n\n```json\n([\s\S]*?)\n```/);
                    let outputs = null;
                    if (outputsMatch?.[1]) {
                        try {
                            outputs = JSON.parse(outputsMatch[1]);
                        } catch (e) {
                            // Invalid JSON, skip outputs
                        }
                    }

                    // Extract LLM metrics if present
                    const llmProviderMatch = section.match(/\*\*LLM Provider:\*\*\s*(.+)/);
                    const tokensUsedMatch = section.match(/\*\*Tokens Used:\*\*\s*(\d+)/);
                    const llmCallsMatch = section.match(/\*\*LLM Calls:\*\*\s*(\d+)/);

                    steps.push({
                        index: parseInt(headerMatch[1]),
                        name: headerMatch[2],
                        agent: headerMatch[3],
                        action: headerMatch[4],
                        status: headerMatch[5].toLowerCase(),
                        duration: headerMatch[6],
                        errors: errors.length > 0 ? errors : undefined,
                        outputs: outputs,
                        llmProvider: llmProviderMatch?.[1]?.trim() || undefined,
                        tokensUsed: tokensUsedMatch ? parseInt(tokensUsedMatch[1]) : undefined,
                        llmCalls: llmCallsMatch ? parseInt(llmCallsMatch[1]) : undefined,
                    });
                }
            }

            // Load batch checkpoints for accumulated totals.
            //
            // batch-checkpoints.json is ONE current, project-wide file — not a
            // per-run artifact. Two things follow, and the gate below is built
            // around both:
            //
            //  1. Whether a run had batches is a property of the run, not of its
            //     NAME. This used to test `workflowName.includes('batch')`. That
            //     happens to be true today (only batch-analysis.yaml declares the
            //     batch steps) but it is a substring match on a display string:
            //     renaming the workflow would silently blank these cards, and the
            //     failure would look like missing data rather than a broken gate.
            //  2. Attaching the file wholesale to whichever report matched
            //     credited every such run with every batch the project has EVER
            //     completed, including batches from other runs.
            //
            // So attribute by provenance instead: a batch belongs to this report
            // if it completed inside the report's own [start, end] window. A run
            // that processed no batches gets no card — which is the same outcome
            // the name test produced for wave-analysis, reached for a reason that
            // stays true if anything is renamed.
            const projectDir = dirname(dirname(filePath)); // Go from workflow-reports to .data to project
            const checkpointsPath = join(projectDir, 'batch-checkpoints.json');
            let accumulatedStats = null;
            let batchSummary = null;
            let persistedKnowledge = null;

            if (existsSync(checkpointsPath)) {
                try {
                    const checkpointsData = JSON.parse(readFileSync(checkpointsPath, 'utf8'));

                    const batches = selectBatchesForReport(checkpointsData.completedBatches, {
                        startTime: startTimeMatch?.[1]?.trim(),
                        endTime: endTimeMatch?.[1]?.trim(),
                        team: teamMatch?.[1],
                        checkpointTeam: checkpointsData.team,
                    });

                    // Build batch summary - aggregate stats per agent across all batches
                    if (batches.length > 0) {
                        // Derived from the SAME scoped set as batchSummary, so the
                        // two totals in one response can never disagree.
                        accumulatedStats = {
                            totalCommits: batches.reduce((sum, b) => sum + (b.stats?.commits || 0), 0),
                            totalSessions: batches.reduce((sum, b) => sum + (b.stats?.sessions || 0), 0),
                            totalTokensUsed: batches.reduce((sum, b) => sum + (b.stats?.tokensUsed || 0), 0),
                            totalEntitiesCreated: batches.reduce((sum, b) => sum + (b.stats?.entitiesCreated || 0), 0),
                            totalEntitiesUpdated: batches.reduce((sum, b) => sum + (b.stats?.entitiesUpdated || 0), 0),
                            totalRelationsAdded: batches.reduce((sum, b) => sum + (b.stats?.relationsAdded || 0), 0),
                        };
                        batchSummary = {
                            totalBatches: batches.length,
                            totalCommits: batches.reduce((sum, b) => sum + (b.stats?.commits || 0), 0),
                            totalSessions: batches.reduce((sum, b) => sum + (b.stats?.sessions || 0), 0),
                            totalEntities: batches.reduce((sum, b) => sum + (b.stats?.entitiesCreated || 0), 0),
                            totalRelations: batches.reduce((sum, b) => sum + (b.stats?.relationsAdded || 0), 0),
                            batchesWithSessions: batches.filter(b => (b.stats?.sessions || 0) > 0).length,
                            dateRange: {
                                start: batches[0]?.dateRange?.start || null,
                                end: batches[batches.length - 1]?.dateRange?.end || null
                            }
                        };
                    }

                    // Load final persisted knowledge stats (after deduplication)
                    const team = checkpointsData.team || 'coding';
                    const exportPath = join(projectDir, 'knowledge-export', `${team}.json`);
                    if (existsSync(exportPath)) {
                        const exportData = JSON.parse(readFileSync(exportPath, 'utf8'));
                        const entityTypes = {};
                        (exportData.entities || []).forEach(e => {
                            entityTypes[e.entityType] = (entityTypes[e.entityType] || 0) + 1;
                        });
                        persistedKnowledge = {
                            entities: (exportData.entities || []).length,
                            relations: (exportData.relations || []).length,
                            entityTypes,
                            deduplicationRatio: batchSummary?.totalEntities > 0
                                ? ((1 - (exportData.entities || []).length / batchSummary.totalEntities) * 100).toFixed(1)
                                : null
                        };
                    }

                    // Build aggregated step data - totals per agent type across the
                    // batches attributed to THIS report (same scoped set as above;
                    // it also guards the batchSummary deref, which is null when the
                    // run processed no batches).
                    if (batchSummary && batches.length > 0) {
                        batchSummary.aggregatedSteps = {
                            git_history: {
                                totalCommits: batches.reduce((sum, b) => sum + (b.stats?.commits || 0), 0),
                                batchesProcessed: batches.length
                            },
                            vibe_history: {
                                totalSessions: batches.reduce((sum, b) => sum + (b.stats?.sessions || 0), 0),
                                batchesWithSessions: batches.filter(b => (b.stats?.sessions || 0) > 0).length,
                                batchesProcessed: batches.length
                            },
                            semantic_analysis: {
                                totalEntities: batches.reduce((sum, b) => sum + (b.stats?.entitiesCreated || 0), 0),
                                totalRelations: batches.reduce((sum, b) => sum + (b.stats?.relationsAdded || 0), 0),
                                batchesProcessed: batches.length
                            },
                            kg_operators: {
                                // conv: Convert raw entities to KG format
                                totalProcessed: batches.reduce((sum, b) => sum + (b.stats?.operatorResults?.conv?.processed || 0), 0),
                                // aggr: Classify entities as core vs non-core
                                totalCoreEntities: batches.reduce((sum, b) => sum + (b.stats?.operatorResults?.aggr?.core || 0), 0),
                                // embed: Generate embeddings for similarity
                                totalEmbedded: batches.reduce((sum, b) => sum + (b.stats?.operatorResults?.embed?.embedded || 0), 0),
                                // dedup: Merge duplicate entities
                                totalMerged: batches.reduce((sum, b) => sum + (b.stats?.operatorResults?.dedup?.merged || 0), 0),
                                // pred: Predict and add edges/relations
                                totalEdgesAdded: batches.reduce((sum, b) => sum + (b.stats?.operatorResults?.pred?.edgesAdded || 0), 0),
                                // merge: Final entity additions
                                totalEntitiesAdded: batches.reduce((sum, b) => sum + (b.stats?.operatorResults?.merge?.entitiesAdded || 0), 0),
                                batchesProcessed: batches.length
                            },
                            // content_validation: Uses persisted knowledge as source of truth
                            content_validation: persistedKnowledge ? {
                                entitiesValidated: persistedKnowledge.entities,
                                relationsValidated: persistedKnowledge.relations,
                                validationComplete: true
                            } : null
                        };
                    }
                } catch (e) {
                    console.warn('Could not load batch checkpoints:', e.message);
                }
            }

            // Extract completedBatches for tracer batch iteration display.
            // Scoped by the same provenance rule as batchSummary — the tracer must
            // show the batches THIS run processed, not every batch in the file.
            let completedBatches = null;
            if (existsSync(checkpointsPath)) {
                try {
                    const checkpointsData = JSON.parse(readFileSync(checkpointsPath, 'utf8'));
                    const scoped = selectBatchesForReport(checkpointsData.completedBatches, {
                        startTime: startTimeMatch?.[1]?.trim(),
                        endTime: endTimeMatch?.[1]?.trim(),
                        team: teamMatch?.[1],
                        checkpointTeam: checkpointsData.team,
                    });
                    if (scoped.length > 0) {
                        completedBatches = scoped;
                    }
                } catch (e) {
                    // Already loaded above, this is just a fallback
                }
            }

            // For wave-analysis workflows, try to load rich trace data from trace-history JSON
            // This provides wave, agentInstances, entityFlow, llmCallEvents etc. for 3-level trace view
            const isWaveWorkflow = (workflowMatch?.[1]?.trim() || '').includes('wave');
            let enrichedSteps = steps;
            if (isWaveWorkflow) {
                try {
                    const traceDir = join(projectDir, 'trace-history');
                    if (existsSync(traceDir)) {
                        // Find trace file matching this report's start time
                        const traceFiles = readdirSync(traceDir)
                            .filter(f => f.endsWith('.json') && f.includes('wave'))
                            .sort()
                            .reverse(); // newest first
                        // Match by start time if available, otherwise use most recent
                        const reportStart = startTimeMatch?.[1]?.trim();
                        let traceFile = traceFiles[0]; // default: most recent
                        if (reportStart) {
                            for (const tf of traceFiles) {
                                try {
                                    const td = JSON.parse(readFileSync(join(traceDir, tf), 'utf-8'));
                                    if (td.startTime && new Date(td.startTime).getTime() === new Date(reportStart).getTime()) {
                                        traceFile = tf;
                                        break;
                                    }
                                } catch { /* skip */ }
                            }
                        }
                        if (traceFile) {
                            const traceData = JSON.parse(readFileSync(join(traceDir, traceFile), 'utf-8'));
                            if (traceData.stepsDetail && traceData.stepsDetail.length > 0) {
                                enrichedSteps = traceData.stepsDetail;
                            }
                        }
                    }
                } catch (e) {
                    console.warn('Could not load trace history for wave workflow:', e.message);
                }
            }

            res.json({
                status: 'success',
                data: {
                    id: reportId,
                    workflowName: workflowMatch?.[1]?.trim() || 'unknown',
                    executionId: executionIdMatch?.[1]?.trim() || reportId,
                    status: statusMatch?.[1]?.toLowerCase() || 'unknown',
                    startTime: startTimeMatch?.[1]?.trim() || null,
                    endTime: endTimeMatch?.[1]?.trim() || null,
                    duration: durationMatch?.[1]?.trim() || null,
                    completedSteps: stepsMatch ? parseInt(stepsMatch[1]) : 0,
                    totalSteps: stepsMatch ? parseInt(stepsMatch[2]) : 0,
                    entitiesCreated: entitiesCreatedMatch ? parseInt(entitiesCreatedMatch[1]) : 0,
                    entitiesUpdated: entitiesUpdatedMatch ? parseInt(entitiesUpdatedMatch[1]) : 0,
                    team: teamMatch?.[1] || 'unknown',
                    repositoryPath: repoMatch?.[1] || 'unknown',
                    recommendations,
                    steps: enrichedSteps,
                    rawContent: content,
                    // Aggregated data from all batches
                    accumulatedStats,
                    batchSummary,
                    // Final persisted knowledge (after deduplication)
                    persistedKnowledge,
                    // Raw completed batches for tracer batch iteration display
                    completedBatches
                }
            });
        } catch (error) {
            console.error('Failed to get UKB history detail:', error);
            res.status(500).json({
                status: 'error',
                message: 'Failed to get UKB history detail',
                error: error.message
            });
        }
    }

    /**
     * Get current batch processing progress
     * Reads from .data/batch-progress.json written by BatchScheduler
     */
    async handleGetBatchProgress(req, res) {
        try {
            const progressPath = join(codingRoot, '.data', 'batch-progress.json');

            if (!existsSync(progressPath)) {
                return res.json({
                    status: 'success',
                    data: {
                        status: 'idle',
                        message: 'No batch processing in progress',
                        currentBatch: null,
                        completedBatches: 0,
                        totalBatches: 0,
                        accumulatedStats: {
                            entities: 0,
                            relations: 0,
                            tokensUsed: 0
                        }
                    }
                });
            }

            const progress = JSON.parse(readFileSync(progressPath, 'utf8'));
            const age = Date.now() - new Date(progress.lastUpdate || progress.startedAt).getTime();

            // Determine health status
            let health = 'healthy';
            if (progress.status === 'running') {
                if (age > 300000) {
                    health = 'frozen';
                } else if (age > 120000) {
                    health = 'stale';
                }
            }

            res.json({
                status: 'success',
                data: {
                    ...progress,
                    health,
                    ageMs: age,
                    timestamp: new Date().toISOString()
                }
            });
        } catch (error) {
            console.error('Failed to get batch progress:', error);
            res.status(500).json({
                status: 'error',
                message: 'Failed to retrieve batch progress',
                error: error.message
            });
        }
    }

    /**
     * Get history of completed batches
     * Reads from batch checkpoint manager data
     */
    async handleGetBatchHistory(req, res) {
        try {
            const checkpointsPath = join(codingRoot, '.data', 'batch-checkpoints.json');

            if (!existsSync(checkpointsPath)) {
                return res.json({
                    status: 'success',
                    data: {
                        checkpoints: [],
                        total: 0
                    }
                });
            }

            const checkpointData = JSON.parse(readFileSync(checkpointsPath, 'utf8'));
            const { limit = 50, team } = req.query;

            let checkpoints = checkpointData.checkpoints || [];

            // Filter by team if specified
            if (team) {
                checkpoints = checkpoints.filter(c => c.team === team);
            }

            // Sort by completion time (newest first)
            checkpoints.sort((a, b) => new Date(b.completedAt) - new Date(a.completedAt));

            res.json({
                status: 'success',
                data: {
                    checkpoints: checkpoints.slice(0, parseInt(limit)),
                    total: checkpoints.length,
                    lastCompleted: checkpointData.lastCompletedBatch || null,
                    accumulatedStats: checkpointData.accumulatedStats || null
                }
            });
        } catch (error) {
            console.error('Failed to get batch history:', error);
            res.status(500).json({
                status: 'error',
                message: 'Failed to retrieve batch history',
                error: error.message
            });
        }
    }

    /**
     * Get DAG structure for batch operator pipeline visualization
     * Returns the 6 Tree-KG operators and their relationships
     */
    async handleGetBatchDAG(req, res) {
        try {
            // Load model-tiers.yaml for operator tier information
            const configDir = join(codingRoot, 'integrations/semantic-analysis/config');
            const modelTiersPath = join(configDir, 'model-tiers.yaml');

            let operatorTiers = {};
            if (existsSync(modelTiersPath)) {
                const modelTiers = parseYaml(readFileSync(modelTiersPath, 'utf-8'));
                operatorTiers = modelTiers.operator_tiers || {};
            }

            // Define the operator DAG structure
            const operators = [
                {
                    id: 'conv',
                    name: 'Context Convolution',
                    shortName: 'Conv',
                    description: 'Enriches entity descriptions with temporal context from commits and sessions',
                    tier: operatorTiers.conv || 'premium',
                    position: { row: 0, col: 0 }
                },
                {
                    id: 'aggr',
                    name: 'Entity Aggregation',
                    shortName: 'Aggr',
                    description: 'Assigns core/non-core roles based on significance scoring',
                    tier: operatorTiers.aggr || 'standard',
                    position: { row: 0, col: 1 }
                },
                {
                    id: 'embed',
                    name: 'Node Embedding',
                    shortName: 'Embed',
                    description: 'Generates vector embeddings for similarity comparison',
                    tier: operatorTiers.embed || 'fast',
                    position: { row: 0, col: 2 }
                },
                {
                    id: 'dedup',
                    name: 'Deduplication',
                    shortName: 'Dedup',
                    description: 'Merges equivalent entities with role consistency',
                    tier: operatorTiers.dedup || 'standard',
                    position: { row: 1, col: 0 }
                },
                {
                    id: 'pred',
                    name: 'Edge Prediction',
                    shortName: 'Pred',
                    description: 'Predicts relationships using weighted scoring (α·cos + β·AA + γ·CA)',
                    tier: operatorTiers.pred || 'premium',
                    position: { row: 1, col: 1 }
                },
                {
                    id: 'merge',
                    name: 'Structure Merge',
                    shortName: 'Merge',
                    description: 'Fuses batch results into accumulated knowledge graph',
                    tier: operatorTiers.merge || 'standard',
                    position: { row: 1, col: 2 }
                }
            ];

            // Define the operator edges (pipeline flow)
            const edges = [
                { from: 'conv', to: 'aggr', type: 'pipeline' },
                { from: 'aggr', to: 'embed', type: 'pipeline' },
                { from: 'embed', to: 'dedup', type: 'pipeline' },
                { from: 'dedup', to: 'pred', type: 'pipeline' },
                { from: 'pred', to: 'merge', type: 'pipeline' }
            ];

            // Get current progress to annotate operator status
            const progressPath = join(codingRoot, '.data', 'batch-progress.json');
            let operatorStatuses = {};

            if (existsSync(progressPath)) {
                try {
                    const progress = JSON.parse(readFileSync(progressPath, 'utf8'));
                    if (progress.currentBatch?.operators) {
                        operatorStatuses = progress.currentBatch.operators;
                    }
                } catch (e) {
                    // Ignore parse errors
                }
            }

            // Annotate operators with status
            const annotatedOperators = operators.map(op => ({
                ...op,
                status: operatorStatuses[op.id]?.status || 'pending',
                duration: operatorStatuses[op.id]?.duration || null,
                progress: operatorStatuses[op.id]?.progress || null
            }));

            res.json({
                status: 'success',
                data: {
                    operators: annotatedOperators,
                    edges,
                    pipelineOrder: ['conv', 'aggr', 'embed', 'dedup', 'pred', 'merge']
                }
            });
        } catch (error) {
            console.error('Failed to get batch DAG:', error);
            res.status(500).json({
                status: 'error',
                message: 'Failed to retrieve batch DAG',
                error: error.message
            });
        }
    }

    /**
     * Pause batch processing after current batch completes
     * Writes a pause flag to the progress file
     */
    async handlePauseBatch(req, res) {
        try {
            const progressPath = join(codingRoot, '.data', 'batch-progress.json');

            if (!existsSync(progressPath)) {
                return res.status(404).json({
                    status: 'error',
                    message: 'No batch processing in progress'
                });
            }

            const progress = JSON.parse(readFileSync(progressPath, 'utf8'));

            if (progress.status !== 'running') {
                return res.json({
                    status: 'success',
                    message: 'Batch processing is not running',
                    data: { status: progress.status }
                });
            }

            // Set pause flag
            progress.pauseRequested = true;
            progress.pauseRequestedAt = new Date().toISOString();
            progress.lastUpdate = new Date().toISOString();

            writeFileSync(progressPath, JSON.stringify(progress, null, 2));

            console.log('🔇 Batch processing pause requested');

            res.json({
                status: 'success',
                message: 'Pause requested - will pause after current batch completes',
                data: {
                    pauseRequested: true,
                    currentBatch: progress.currentBatch?.id || null,
                    completedBatches: progress.completedBatches
                }
            });
        } catch (error) {
            console.error('Failed to pause batch processing:', error);
            res.status(500).json({
                status: 'error',
                message: 'Failed to pause batch processing',
                error: error.message
            });
        }
    }

    /**
     * Resume paused batch processing
     * Clears pause flag and optionally triggers continuation
     */
    async handleResumeBatch(req, res) {
        try {
            const progressPath = join(codingRoot, '.data', 'batch-progress.json');

            if (!existsSync(progressPath)) {
                return res.status(404).json({
                    status: 'error',
                    message: 'No batch processing state found'
                });
            }

            const progress = JSON.parse(readFileSync(progressPath, 'utf8'));

            // Clear pause flag
            progress.pauseRequested = false;
            progress.pauseRequestedAt = null;
            progress.lastUpdate = new Date().toISOString();

            // If status was paused, update to running
            if (progress.status === 'paused') {
                progress.status = 'running';
                progress.resumedAt = new Date().toISOString();
            }

            writeFileSync(progressPath, JSON.stringify(progress, null, 2));

            console.log('▶️ Batch processing resumed');

            res.json({
                status: 'success',
                message: 'Batch processing resumed',
                data: {
                    status: progress.status,
                    currentBatch: progress.currentBatch?.id || null,
                    completedBatches: progress.completedBatches,
                    totalBatches: progress.totalBatches
                }
            });
        } catch (error) {
            console.error('Failed to resume batch processing:', error);
            res.status(500).json({
                status: 'error',
                message: 'Failed to resume batch processing',
                error: error.message
            });
        }
    }

    /**
     * Trace history endpoint (Phase 12 - pipeline observability)
     * GET /api/trace-history       - List available trace summaries
     * GET /api/trace-history?file=X - Return full trace detail for one file
     */
    async handleTraceHistory(req, res) {
        const SAFE_FILENAME = /^[\w\-:.]+\.json$/;
        try {
            const traceDir = join(codingRoot, '.data', 'trace-history');

            if (!existsSync(traceDir)) {
                return res.status(404).json({ error: 'No trace history directory found', traces: [] });
            }

            const fileParam = req.query.file;

            // Single file detail request
            if (fileParam) {
                if (!SAFE_FILENAME.test(fileParam)) {
                    return res.status(400).json({ error: 'Invalid filename' });
                }

                const filePath = join(traceDir, fileParam);
                if (!existsSync(filePath)) {
                    return res.status(404).json({ error: 'Trace file not found' });
                }

                const content = readFileSync(filePath, 'utf-8');
                const data = JSON.parse(content);
                return res.json(data);
            }

            // List all traces
            const files = readdirSync(traceDir)
                .filter(f => f.endsWith('.json'))
                .sort()
                .reverse(); // newest first (filenames include timestamps)

            const traces = [];
            for (const file of files) {
                try {
                    const content = readFileSync(join(traceDir, file), 'utf-8');
                    const data = JSON.parse(content);
                    const stepsDetail = data.stepsDetail || data.steps || [];

                    let totalLLMCalls = 0;
                    let totalTokens = 0;
                    let produced = 0;
                    let persisted = 0;

                    for (const step of stepsDetail) {
                        totalLLMCalls += step.llmCalls || 0;
                        totalTokens += step.tokensUsed || 0;
                        if (step.entityFlow) {
                            produced += step.entityFlow.produced || 0;
                            persisted += step.entityFlow.persisted || 0;
                        }
                    }

                    traces.push({
                        filename: file,
                        workflowName: data.workflowName || 'unknown',
                        startTime: data.startTime || '',
                        endTime: data.endTime || '',
                        status: data.status || 'unknown',
                        totalLLMCalls,
                        totalTokens,
                        entityCounts: { produced, persisted },
                    });
                } catch {
                    // Skip malformed files
                }
            }

            return res.json({ traces });
        } catch (err) {
            return res.status(500).json({ error: err.message || 'Unknown error' });
        }
    }

    /**
     * Get CGR index freshness (Phase 13)
     * Returns last indexed timestamp, entity count, and Memgraph availability
     */
    async handleGetCGRFreshness(req, res) {
        try {
            // Graphify-backed: no database to probe. Freshness comes from the
            // graph.json presence + the metadata sidecar. `memgraphRunning` is
            // kept in the response shape (frontend gates on it) and now means
            // "a code graph exists". graphify supports real incremental updates,
            // so incrementalRefreshAvailable is always true when a graph exists.
            const graphifyOut = process.env.GRAPHIFY_OUT || join(codingRoot, '.data', 'graphify', 'graphify-out');
            const graphJson = join(graphifyOut, 'graph.json');
            const metaFile = join(graphifyOut, '..', 'metadata.json');
            const graphExists = existsSync(graphJson);

            if (!graphExists) {
                return res.json({
                    status: 'success',
                    data: { memgraphRunning: false }
                });
            }

            let lastIndexedAt = null;
            let entityCount = 0;
            if (existsSync(metaFile)) {
                try {
                    const meta = JSON.parse(readFileSync(metaFile, 'utf-8'));
                    lastIndexedAt = meta.indexed_at || null;
                    entityCount = (meta.nodes || 0) + (meta.edges || 0);
                } catch {
                    // ignore parse error
                }
            }
            // Fall back to graph.json mtime if the sidecar is missing.
            if (!lastIndexedAt) {
                try { lastIndexedAt = new Date(statSync(graphJson).mtimeMs).toISOString(); } catch {}
            }

            res.json({
                status: 'success',
                data: {
                    lastIndexedAt,
                    entityCount,
                    incrementalRefreshAvailable: true,
                    memgraphRunning: true
                }
            });
        } catch (error) {
            console.error('Failed to get CGR freshness:', error);
            res.status(500).json({
                status: 'error',
                message: 'Failed to retrieve CGR freshness',
                error: error.message
            });
        }
    }

    /**
     * Lazily build + mtime-cache the graphify graph index. Returns null when no
     * graph.json exists yet. The parse is the expensive part (~62 MB); we only
     * redo it when the file's mtime changes (i.e. after a re-index).
     */
    _getGraphIndex() {
        const graphifyOut = process.env.GRAPHIFY_OUT || join(codingRoot, '.data', 'graphify', 'graphify-out');
        const graphJson = join(graphifyOut, 'graph.json');
        if (!existsSync(graphJson)) return null;
        const mtimeMs = statSync(graphJson).mtimeMs;
        if (GRAPH_INDEX_CACHE && GRAPH_INDEX_CACHE.mtimeMs === mtimeMs) {
            return GRAPH_INDEX_CACHE.index;
        }
        const t0 = Date.now();
        const labelsPath = join(graphifyOut, '.graphify_labels.json');
        const index = buildGraphifyIndex(graphJson, labelsPath);
        index.indexMs = Date.now() - t0;
        index.heapMb = Math.round(process.memoryUsage().heapUsed / 1048576);
        GRAPH_INDEX_CACHE = { mtimeMs, index };
        return index;
    }

    /** Sanitize a scope like `integrations/km-core` into a filesystem slug. */
    _scopeSlug(scope) {
        return String(scope).replace(/[^A-Za-z0-9._-]+/g, '__').replace(/^_+|_+$/g, '');
    }

    _graphifyOut() {
        return process.env.GRAPHIFY_OUT || join(codingRoot, '.data', 'graphify', 'graphify-out');
    }

    /**
     * Derive the scope for a code node's source_file: first path segment, but
     * `integrations/<component>` (two segments) so the huge integrations tree
     * splits into per-component scopes. Root-level files (no `/`) are skipped.
     */
    _scopeForSourceFile(sf) {
        if (!sf || !sf.includes('/')) return null;
        const segs = sf.split('/');
        if (segs[0] === 'integrations' && segs.length >= 3) return 'integrations/' + segs[1];
        return segs[0];
    }

    /**
     * GET /api/cgr/code-scopes — the code areas the user can view, each with its
     * code-symbol count. Only `file_type === 'code'` nodes count (documents are
     * excluded — this is a CODE graph). Scopes under graphify's ~5k node-level
     * cap render as a full node-level graph.
     */
    async handleGetCodeScopes(req, res) {
        try {
            const index = this._getGraphIndex();
            if (!index) {
                return res.json({ status: 'success', data: [] });
            }
            const counts = new Map();
            for (const n of index.nodesById.values()) {
                if (n.ft !== 'code') continue;
                const scope = this._scopeForSourceFile(n.sf);
                if (!scope) continue;
                counts.set(scope, (counts.get(scope) || 0) + 1);
            }
            const VIZ_CAP = 5000;
            const scopes = [...counts.entries()]
                .filter(([, c]) => c >= 25) // drop root-file / trivial noise
                .sort((a, b) => b[1] - a[1])
                .map(([scope, codeNodes]) => ({
                    scope,
                    slug: this._scopeSlug(scope),
                    codeNodes,
                    nodeLevel: codeNodes <= VIZ_CAP,
                }));
            res.json({ status: 'success', data: scopes });
        } catch (error) {
            console.error('Failed to list code scopes:', error);
            res.status(500).json({ status: 'error', message: 'Failed to list code scopes', error: error.message });
        }
    }

    /**
     * POST /api/cgr/code-graph-html { scope } — generate graphify's OWN native
     * graph.html for a CODE-ONLY subgraph scoped to `scope`. Async: returns
     * immediately; poll /api/cgr/code-graph-html/progress. Cached per scope and
     * invalidated when graph.json is re-indexed (mtime).
     */
    async handleGenerateCodeGraphHtml(req, res) {
        try {
            const scope = ((req.body && req.body.scope) || '').trim();
            if (!scope) return res.status(400).json({ status: 'error', message: 'scope required' });
            const slug = this._scopeSlug(scope);
            const graphifyOut = this._graphifyOut();
            const graphJson = join(graphifyOut, 'graph.json');
            if (!existsSync(graphJson)) {
                return res.status(404).json({ status: 'error', message: 'no code graph — run a re-index first' });
            }
            const viewDir = join(graphifyOut, 'code-views', slug);
            const htmlPath = join(viewDir, 'graph.html');

            // Serve cached HTML when it's newer than the source graph.
            try {
                if (existsSync(htmlPath) && statSync(htmlPath).mtimeMs >= statSync(graphJson).mtimeMs) {
                    CODE_HTML_JOBS.set(slug, { status: 'done', phase: 'cached', scope, updatedAt: new Date().toISOString() });
                    return res.json({ status: 'success', data: { slug, state: 'ready', cached: true } });
                }
            } catch { /* fall through to regenerate */ }

            const existing = CODE_HTML_JOBS.get(slug);
            if (existing && existing.status === 'running') {
                return res.json({ status: 'success', data: { slug, state: 'running' } });
            }

            CODE_HTML_JOBS.set(slug, { status: 'running', phase: 'filtering', scope, updatedAt: new Date().toISOString() });
            res.json({ status: 'success', data: { slug, state: 'running' } });

            // Run the pipeline off the response path.
            this._buildScopedCodeHtml({ scope, slug, graphifyOut, graphJson, viewDir, htmlPath })
                .catch((err) => {
                    console.error('code-graph-html generation failed:', err);
                    CODE_HTML_JOBS.set(slug, { status: 'error', phase: 'failed', error: String((err && err.message) || err), scope, updatedAt: new Date().toISOString() });
                });
        } catch (error) {
            console.error('Failed to start code-graph-html generation:', error);
            res.status(500).json({ status: 'error', message: 'Failed to start generation', error: error.message });
        }
    }

    /**
     * Pipeline: filter graph.json → code-only nodes in `scope` (+ induced edges),
     * write a scoped labels file, run graphify's native `export html` on it
     * (node-level), then inline vis-network so the output is self-contained.
     */
    async _buildScopedCodeHtml({ scope, slug, graphifyOut, graphJson, viewDir, htmlPath }) {
        const setPhase = (phase) => CODE_HTML_JOBS.set(slug, { status: 'running', phase, scope, updatedAt: new Date().toISOString() });

        mkdirSync(viewDir, { recursive: true });

        // 1. Filter to code-only nodes within the scope; induce edges among them.
        setPhase('filtering');
        const raw = JSON.parse(readFileSync(graphJson, 'utf-8'));
        const prefix = scope.endsWith('/') ? scope : scope + '/';
        const keep = new Set();
        const nodes = [];
        for (const n of raw.nodes || []) {
            if (n.file_type !== 'code') continue;
            const sf = n.source_file || '';
            if (sf === scope || sf.startsWith(prefix)) { keep.add(n.id); nodes.push(n); }
        }
        if (nodes.length === 0) throw new Error('no code nodes for scope ' + scope);
        const links = (raw.links || []).filter((l) => keep.has(l.source) && keep.has(l.target));
        const filtered = {
            directed: raw.directed ?? false,
            multigraph: raw.multigraph ?? false,
            graph: raw.graph ?? {},
            nodes,
            links,
            built_at_commit: raw.built_at_commit,
        };
        writeFileSync(join(viewDir, 'graph.json'), JSON.stringify(filtered));

        // 2. Scoped labels: only the communities actually present in the subgraph
        //    (so graphify's sidebar lists ~this scope's communities, not all 4067).
        const globalLabelsPath = join(graphifyOut, '.graphify_labels.json');
        const scopedLabels = {};
        if (existsSync(globalLabelsPath)) {
            const globalLabels = JSON.parse(readFileSync(globalLabelsPath, 'utf-8'));
            const present = new Set(nodes.map((n) => String(n.community)));
            for (const cid of present) if (globalLabels[cid] !== undefined) scopedLabels[cid] = globalLabels[cid];
        }
        const scopedLabelsPath = join(viewDir, '.graphify_labels.json');
        writeFileSync(scopedLabelsPath, JSON.stringify(scopedLabels));

        // 3. graphify's OWN html exporter, node-level. GRAPHIFY_OUT points at the
        //    scoped dir so it reconstructs communities from THIS subgraph (its
        //    global .graphify_analysis.json isn't picked up), giving accurate
        //    per-scope community counts.
        setPhase('rendering');
        const graphifyBin = '/coding/integrations/graphify/.venv/bin/graphify';
        await new Promise((resolve, reject) => {
            const child = spawn(graphifyBin, [
                'export', 'html',
                '--graph', join(viewDir, 'graph.json'),
                '--labels', scopedLabelsPath,
                '--node-limit', '100000',
            ], { cwd: codingRoot, env: { ...process.env, GRAPHIFY_OUT: viewDir }, stdio: 'ignore' });
            child.on('error', reject);
            child.on('close', (code) => (code === 0 ? resolve() : reject(new Error('graphify export html exited ' + code))));
        });
        if (!existsSync(htmlPath)) throw new Error('graphify did not produce graph.html');

        // 4. Inline the vendored vis-network so graph.html is fully self-contained
        //    (graphify links it from unpkg with an SRI hash — fragile behind a
        //    corporate proxy / offline). Replace the <script src=unpkg…> tag.
        setPhase('inlining');
        const visPath = join(__dirname, VIS_NETWORK_VENDOR_REL);
        if (existsSync(visPath)) {
            const vis = readFileSync(visPath, 'utf-8');
            let html = readFileSync(htmlPath, 'utf-8');
            html = html.replace(
                /<script\s+src="https:\/\/unpkg\.com\/vis-network@[^"]*"[\s\S]*?<\/script>/i,
                () => '<script>\n' + vis + '\n</script>'
            );
            writeFileSync(htmlPath, html);
        }

        CODE_HTML_JOBS.set(slug, { status: 'done', phase: 'ready', scope, updatedAt: new Date().toISOString() });
    }

    /** GET /api/cgr/code-graph-html/progress?scope= — poll generation state. */
    async handleGetCodeGraphHtmlProgress(req, res) {
        try {
            const scope = (req.query.scope || '').trim();
            if (!scope) return res.status(400).json({ status: 'error', message: 'scope required' });
            const slug = this._scopeSlug(scope);
            const job = CODE_HTML_JOBS.get(slug);
            if (job) return res.json({ status: 'success', data: { slug, ...job } });
            // No in-memory job (e.g. after a restart): report ready if a fresh
            // HTML exists on disk.
            const graphifyOut = this._graphifyOut();
            const htmlPath = join(graphifyOut, 'code-views', slug, 'graph.html');
            const graphJson = join(graphifyOut, 'graph.json');
            try {
                if (existsSync(htmlPath) && existsSync(graphJson) && statSync(htmlPath).mtimeMs >= statSync(graphJson).mtimeMs) {
                    return res.json({ status: 'success', data: { slug, status: 'done', phase: 'cached' } });
                }
            } catch { /* ignore */ }
            res.json({ status: 'success', data: { slug, status: 'idle' } });
        } catch (error) {
            res.status(500).json({ status: 'error', message: 'Failed to read progress', error: error.message });
        }
    }

    /** GET /api/cgr/code-graph-html/view?scope= — serve the generated graph.html. */
    async handleViewCodeGraphHtml(req, res) {
        try {
            const scope = (req.query.scope || '').trim();
            if (!scope) return res.status(400).send('scope required');
            const slug = this._scopeSlug(scope);
            const htmlPath = join(this._graphifyOut(), 'code-views', slug, 'graph.html');
            if (!existsSync(htmlPath)) return res.status(404).send('not generated — POST /api/cgr/code-graph-html first');
            res.setHeader('Content-Type', 'text/html; charset=utf-8');
            res.setHeader('Cache-Control', 'no-store');
            res.sendFile(htmlPath);
        } catch (error) {
            res.status(500).send('Failed to serve graph: ' + error.message);
        }
    }

    /**
     * Get Code Graph RAG cache status
     * Runs the staleness check script and returns cache status
     * Falls back to cache-metadata.json if script fails (e.g., no .git in Docker)
     */
    async handleGetCGRStatus(req, res) {
        try {
            const cgrDir = join(codingRoot, 'integrations', 'code-graph-rag');
            const stalenessScript = join(cgrDir, 'scripts', 'check-cache-staleness.sh');
            const metadataFile = join(cgrDir, 'shared-data', 'cache-metadata.json');

            // Helper to read cache metadata as fallback
            const readCacheMetadata = () => {
                if (existsSync(metadataFile)) {
                    try {
                        const metadata = JSON.parse(readFileSync(metadataFile, 'utf-8'));
                        return {
                            available: true,
                            cacheStatus: 'unknown',
                            isStale: null,  // Can't determine without git
                            commitsBehind: null,
                            cachedCommit: metadata.commit_short || metadata.commit_hash?.substring(0, 7),
                            currentCommit: null,  // Can't get without git
                            indexedAt: metadata.indexed_at,
                            repoName: metadata.repo_name,
                            stats: metadata.stats,
                            message: 'Cache exists (staleness check unavailable - no git access)',
                            timestamp: new Date().toISOString()
                        };
                    } catch (e) {
                        return null;
                    }
                }
                return null;
            };

            if (!existsSync(stalenessScript)) {
                // No script - try reading metadata directly
                const metadata = readCacheMetadata();
                if (metadata) {
                    return res.json({ status: 'success', data: metadata });
                }
                return res.json({
                    status: 'success',
                    data: {
                        available: false,
                        message: 'CGR cache staleness script not found',
                        cacheStatus: 'unknown'
                    }
                });
            }

            try {
                const result = execSync(`"${stalenessScript}" "${codingRoot}"`, {
                    encoding: 'utf-8',
                    timeout: 10000
                });

                const staleness = JSON.parse(result);

                res.json({
                    status: 'success',
                    data: {
                        available: true,
                        cacheStatus: staleness.status,
                        isStale: staleness.is_stale,
                        commitsBehind: staleness.commits_behind,
                        cachedCommit: staleness.cached_commit,
                        currentCommit: staleness.current_commit,
                        indexedAt: staleness.indexed_at,
                        repoName: staleness.repo_name,
                        threshold: staleness.threshold,
                        message: staleness.message,
                        timestamp: new Date().toISOString()
                    }
                });
            } catch (execError) {
                // Script may exit with code 1 (stale) or 2 (no cache)
                if (execError.stdout) {
                    try {
                        const staleness = JSON.parse(execError.stdout);
                        res.json({
                            status: 'success',
                            data: {
                                available: true,
                                cacheStatus: staleness.status,
                                isStale: staleness.is_stale,
                                commitsBehind: staleness.commits_behind,
                                cachedCommit: staleness.cached_commit,
                                currentCommit: staleness.current_commit,
                                indexedAt: staleness.indexed_at,
                                repoName: staleness.repo_name,
                                threshold: staleness.threshold,
                                message: staleness.message,
                                timestamp: new Date().toISOString()
                            }
                        });
                        return;
                    } catch (parseError) {
                        // Fall through to fallback
                    }
                }

                // Fallback: try reading cache metadata directly (useful in Docker where .git isn't available)
                const metadata = readCacheMetadata();
                if (metadata) {
                    return res.json({ status: 'success', data: metadata });
                }

                res.json({
                    status: 'success',
                    data: {
                        available: true,
                        cacheStatus: 'error',
                        isStale: true,
                        message: `Check failed: ${execError.message}`,
                        timestamp: new Date().toISOString()
                    }
                });
            }
        } catch (error) {
            console.error('Failed to get CGR status:', error);
            res.status(500).json({
                status: 'error',
                message: 'Failed to retrieve CGR cache status',
                error: error.message
            });
        }
    }

    /**
     * Get CGR reindex progress
     * Reads from the progress file written by reindex-with-metadata.sh
     */
    async handleGetCGRProgress(req, res) {
        try {
            const graphifyOut = process.env.GRAPHIFY_OUT || join(codingRoot, '.data', 'graphify', 'graphify-out');
            const progressPath = join(graphifyOut, '..', 'progress.json');

            if (!existsSync(progressPath)) {
                return res.json({
                    status: 'success',
                    data: {
                        status: 'idle',
                        message: 'No reindexing in progress',
                        phase: null,
                        step: 0,
                        totalSteps: 0
                    }
                });
            }

            const progress = JSON.parse(readFileSync(progressPath, 'utf8'));
            const age = progress.updatedAt
                ? Date.now() - new Date(progress.updatedAt).getTime()
                : (progress.completedAt ? Date.now() - new Date(progress.completedAt).getTime() : 0);

            // If status is running but hasn't updated in >5 minutes, mark as stale
            let inferredStatus = progress.status;
            if (progress.status === 'running' && age > 300000) {
                inferredStatus = 'stale';
            }

            res.json({
                status: 'success',
                data: {
                    ...progress,
                    inferredStatus,
                    ageMs: age,
                    timestamp: new Date().toISOString()
                }
            });
        } catch (error) {
            console.error('Failed to get CGR progress:', error);
            res.status(500).json({
                status: 'error',
                message: 'Failed to retrieve CGR reindex progress',
                error: error.message
            });
        }
    }

    /**
     * Trigger Code Graph RAG reindexing
     * Runs the indexing command AND updates cache metadata in the background
     */
    async handleCGRReindex(req, res) {
        try {
            // Graphify-backed re-index. graphify lives in this same container, so
            // we spawn the reindex script directly (no cross-container hop). Mode
            // "update" = incremental AST (fast); "full" = code + docs via proxy.
            const reindexScript = join(codingRoot, 'scripts', 'graphify-reindex.sh');
            const targetRepo = '/workspace/coding';
            const mode = (req.body && req.body.mode === 'full') ? 'full' : 'update';

            if (!existsSync(reindexScript)) {
                return res.status(404).json({
                    status: 'error',
                    message: 'graphify reindex script not found',
                    path: reindexScript
                });
            }

            // Concurrent-run guard: a reindex already running would otherwise
            // stack (two server passes, 2x wall-clock — the double-click bug).
            // Reject if progress.json says "running" and is fresh (<15 min).
            const progressPath = join(codingRoot, '.data', 'graphify', 'progress.json');
            if (existsSync(progressPath)) {
                try {
                    const prog = JSON.parse(readFileSync(progressPath, 'utf8'));
                    const ageMs = Date.now() - new Date(prog.updatedAt).getTime();
                    if (prog.status === 'running' && Number.isFinite(ageMs) && ageMs < 15 * 60 * 1000) {
                        return res.status(409).json({
                            status: 'error',
                            message: 'A graphify re-index is already running',
                            data: { phase: prog.phase, since: prog.updatedAt }
                        });
                    }
                } catch { /* unreadable progress → allow */ }
            }

            // Detached background run; writes .data/graphify/progress.json and
            // metadata.json. graphify's MCP server hot-reloads graph.json on change.
            const indexProcess = spawn('/bin/bash', [reindexScript, targetRepo, mode], {
                cwd: codingRoot,
                detached: true,
                stdio: 'ignore'
            });
            indexProcess.unref();

            res.json({
                status: 'success',
                message: 'Graphify re-index started in background',
                data: {
                    startedAt: new Date().toISOString(),
                    targetRepo,
                    mode,
                    note: mode === 'update'
                        ? 'Incremental AST update — usually under a minute. Poll /api/cgr/progress.'
                        : 'Full re-extract incl. docs — may take several minutes. Poll /api/cgr/progress.'
                }
            });
        } catch (error) {
            console.error('Failed to start graphify re-index:', error);
            res.status(500).json({
                status: 'error',
                message: 'Failed to start graphify re-index',
                error: error.message
            });
        }
    }

    handleError(err, req, res, next) {
        console.error('Unhandled error in System Health API server:', {
            error: err.message,
            stack: err.stack,
            url: req.url,
            method: req.method
        });

        res.status(500).json({
            status: 'error',
            message: 'Internal server error'
        });
    }

    async start() {
        return new Promise((resolve, reject) => {
            this.server = createServer(this.app);

            // Track open sockets so graceful shutdown can drain idle
            // keep-alive connections instead of waiting for them to close
            // on their own — supervisor's SIGKILL grace is finite.
            this.server.on('connection', (socket) => {
                this._openSockets.add(socket);
                socket.once('close', () => this._openSockets.delete(socket));
            });

            this.setupWebSocketServer();

            this.server.listen(this.port, (error) => {
                if (error) {
                    console.error('❌ Failed to start System Health API server', { error: error.message, port: this.port });
                    reject(error);
                } else {
                    process.stderr.write(`✅ System Health API server started on port ${this.port}\n`);
                    this.startAutoConsolidation();
                    resolve();
                }
            });
        });
    }

    /**
     * Setup WebSocket server for bidirectional workflow event communication
     * Handles events from coordinator and commands from dashboard
     */
    setupWebSocketServer() {
        this.wss = new WebSocketServer({ noServer: true });

        // Handle WebSocket upgrade requests
        this.server.on('upgrade', (request, socket, head) => {
            const pathname = new URL(request.url, `http://${request.headers.host}`).pathname;

            if (pathname === '/api/ukb/ws') {
                this.wss.handleUpgrade(request, socket, head, (ws) => {
                    this.wss.emit('connection', ws, request);
                });
            } else {
                socket.destroy();
            }
        });

        // Handle new WebSocket connections
        this.wss.on('connection', (ws, request) => {
            process.stderr.write('[WebSocket] Client connected\n');
            this.wsClients.add(ws);

            // Send last known state snapshot to new client (SSE-03: reconnection support)
            if (this.lastKnownState) {
                this.sendToClient(ws, {
                    type: 'STATE_SNAPSHOT',
                    payload: { state: this.lastKnownState }
                });
            }

            // Also send any buffered legacy events for backward compatibility
            for (const event of this.workflowEventBuffer) {
                this.sendToClient(ws, event);
            }

            // Handle incoming commands from dashboard
            ws.on('message', (data) => {
                try {
                    const command = JSON.parse(data.toString());
                    this.handleWorkflowCommand(command);
                } catch (error) {
                    process.stderr.write(`[WebSocket] Failed to parse command: ${error.message}\n`);
                }
            });

            // Handle client disconnect
            ws.on('close', () => {
                process.stderr.write('[WebSocket] Client disconnected\n');
                this.wsClients.delete(ws);
            });

            ws.on('error', (error) => {
                process.stderr.write(`[WebSocket] Client error: ${error.message}\n`);
                this.wsClients.delete(ws);
            });

            // Send heartbeat every 30 seconds
            const heartbeatInterval = setInterval(() => {
                if (ws.readyState === ws.OPEN) {
                    this.sendToClient(ws, {
                        type: 'HEARTBEAT',
                        payload: {
                            workflowId: null,
                            status: 'idle',
                            timestamp: new Date().toISOString()
                        }
                    });
                }
            }, 30000);

            ws.on('close', () => clearInterval(heartbeatInterval));
        });

        // Setup SSE client to forward typed state events from backend
        this.setupWorkflowEventStream();
    }

    /**
     * Connect to backend /workflow-events SSE endpoint and forward typed state
     * events to WebSocket clients. Replaces the old file-polling approach.
     *
     * On each SSE event:
     *   1. Parse the typed WorkflowSSEEvent (state-change | initial-state)
     *   2. Cache state in this.lastKnownState for new WS client connections
     *   3. Broadcast STATE_SNAPSHOT to all WS clients
     *   4. Emit legacy event types (WORKFLOW_STARTED etc.) for backward compat
     */
    setupWorkflowEventStream() {
        const sseUrl = 'http://localhost:3848/workflow-events';
        let reconnectDelay = 1000;
        const maxReconnectDelay = 30000;

        const connect = () => {
            process.stderr.write(`[SSE] Connecting to ${sseUrl}\n`);

            // One reconnect per connection attempt. 'error' and 'end' can both
            // fire for the same dead socket (an aborted stream emits 'error'
            // then 'end'), and scheduling twice would double the client count
            // on every restart of the semantic-analysis service.
            let reconnectScheduled = false;
            const scheduleReconnect = (why) => {
                if (reconnectScheduled) return;
                reconnectScheduled = true;
                process.stderr.write(`[SSE] ${why}, reconnecting in ${reconnectDelay}ms\n`);
                setTimeout(connect, reconnectDelay);
                reconnectDelay = Math.min(reconnectDelay * 2, maxReconnectDelay);
            };

            const req = httpGet(sseUrl, (res) => {
                if (res.statusCode !== 200) {
                    process.stderr.write(`[SSE] Unexpected status ${res.statusCode}, retrying in ${reconnectDelay}ms\n`);
                    res.resume();
                    setTimeout(connect, reconnectDelay);
                    reconnectDelay = Math.min(reconnectDelay * 2, maxReconnectDelay);
                    return;
                }

                // Connected successfully, reset reconnect delay
                reconnectDelay = 1000;
                process.stderr.write('[SSE] Connected to /workflow-events\n');

                let buffer = '';

                res.setEncoding('utf8');
                res.on('data', (chunk) => {
                    buffer += chunk;

                    // Process complete SSE messages (terminated by \n\n)
                    let boundary;
                    while ((boundary = buffer.indexOf('\n\n')) !== -1) {
                        const message = buffer.slice(0, boundary);
                        buffer = buffer.slice(boundary + 2);

                        // Parse SSE fields
                        let eventType = null;
                        let eventData = null;

                        for (const line of message.split('\n')) {
                            if (line.startsWith('event: ')) {
                                eventType = line.slice(7).trim();
                            } else if (line.startsWith('data: ')) {
                                eventData = line.slice(6);
                            } else if (line.startsWith(': ')) {
                                // Comment/heartbeat -- ignore
                            }
                        }

                        if (!eventData || !eventType) continue;

                        try {
                            const parsed = JSON.parse(eventData);
                            this.handleSSEEvent(eventType, parsed);
                        } catch (err) {
                            process.stderr.write(`[SSE] Failed to parse event data: ${err.message}\n`);
                        }
                    }
                });

                res.on('end', () => {
                    scheduleReconnect('Connection closed');
                });

                // Previously this only logged. A restart of the semantic-analysis
                // service aborts the stream, which emits 'error' WITHOUT 'end' --
                // so the dashboard's workflow feed stayed dead until the dashboard
                // itself was restarted. Reconnect here too.
                res.on('error', (err) => {
                    scheduleReconnect(`Stream error: ${err.message}`);
                });
            });

            req.on('error', (err) => {
                scheduleReconnect(`Connection error: ${err.message}`);
            });
        };

        connect();
    }

    /**
     * Handle a parsed SSE event from /workflow-events.
     * Forwards typed state snapshot to WS clients and emits legacy events.
     */
    handleSSEEvent(eventType, parsed) {
        const state = parsed.state;
        if (!state) return;

        // Cache for new WebSocket client connections
        this.lastKnownState = state;

        // Broadcast typed STATE_SNAPSHOT to all WS clients
        const snapshot = { type: 'STATE_SNAPSHOT', payload: { state } };
        if (eventType === 'state-change' && parsed.transition) {
            snapshot.payload.transition = parsed.transition;
        }
        this.broadcastEvent(snapshot);

        // Emit legacy event types for backward compatibility with existing React code
        // These will be removed in Phase 18 when dashboard is rewritten
        const currentStatus = state.status;
        const prevStatus = this.previousStatus;

        if (currentStatus === 'running' && prevStatus !== 'running') {
            this.broadcastEvent({
                type: 'WORKFLOW_STARTED',
                payload: {
                    workflowId: state.config?.workflowId || 'unknown',
                    workflowName: state.config?.workflowName || 'unknown',
                    team: state.config?.team || 'coding',
                    startTime: state.startedAt || new Date().toISOString(),
                    timestamp: new Date().toISOString()
                }
            });
        }

        if (currentStatus === 'paused' && prevStatus !== 'paused') {
            this.broadcastEvent({
                type: 'WORKFLOW_PAUSED',
                payload: {
                    workflowId: state.config?.workflowId || 'unknown',
                    pausedAtStep: state.currentStepName || 'unknown',
                    reason: state.pauseReason || 'single_step',
                    timestamp: new Date().toISOString()
                }
            });
        }

        if (currentStatus === 'completed' && prevStatus !== 'completed') {
            this.broadcastEvent({
                type: 'WORKFLOW_COMPLETED',
                payload: {
                    workflowId: state.config?.workflowId || 'unknown',
                    duration: state.duration || 0,
                    timestamp: new Date().toISOString()
                }
            });
        }

        if (currentStatus === 'failed' && prevStatus !== 'failed') {
            this.broadcastEvent({
                type: 'WORKFLOW_FAILED',
                payload: {
                    workflowId: state.config?.workflowId || 'unknown',
                    error: state.error || 'Unknown error',
                    failedAtStep: state.currentStepName,
                    duration: state.duration || 0,
                    timestamp: new Date().toISOString()
                }
            });
        }

        this.previousStatus = currentStatus;
    }

    /**
     * Send a message to a specific WebSocket client
     */
    sendToClient(ws, message) {
        if (ws.readyState === ws.OPEN) {
            ws.send(JSON.stringify(message));
        }
    }

    /**
     * Broadcast an event to all connected WebSocket clients
     */
    broadcastEvent(event) {
        const message = JSON.stringify(event);
        console.log(`[WebSocket-TX] ${event.type}`);

        for (const client of this.wsClients) {
            if (client.readyState === client.OPEN) {
                client.send(message);
            }
        }

        // Buffer recent events for new clients (keep last 50)
        this.workflowEventBuffer.push(event);
        if (this.workflowEventBuffer.length > 50) {
            this.workflowEventBuffer.shift();
        }
    }

    /**
     * Handle workflow commands from dashboard
     * Writes to progress file for coordinator to read (temporary bridge)
     */
    async handleWorkflowCommand(command) {
        console.log(`[WebSocket-RX] Command: ${command.type}`);
        const progressPath = join(codingRoot, '.data', 'workflow-progress.json');

        try {
            switch (command.type) {
                case 'STEP_ADVANCE':
                    // Write resume signal to progress file (must clear stepPaused like REST handler)
                    if (existsSync(progressPath)) {
                        const progress = JSON.parse(readFileSync(progressPath, 'utf8'));
                        const previousStep = progress.pausedAtStep;
                        const wasStepInto = progress.stepIntoSubsteps;
                        progress.stepPaused = false;
                        progress.resumeRequestedAt = new Date().toISOString();
                        if (command.payload?.stepInto === true) {
                            progress.stepIntoSubsteps = true;
                            if (progress.config) progress.config.stepIntoSubsteps = true;
                        } else if (command.payload?.stepInto === false) {
                            progress.stepIntoSubsteps = false;
                            if (progress.config) progress.config.stepIntoSubsteps = false;
                        }
                        writeFileSync(progressPath, JSON.stringify(progress, null, 2));
                        process.stderr.write(`[WebSocket] Step advance: stepPaused=false, stepInto=${progress.stepIntoSubsteps} (was at: ${previousStep}, was stepInto: ${wasStepInto})\n`);
                        // Acknowledge step advance so client clears isTransitionInFlight
                        this.broadcastEvent({
                            type: 'STEP_ACK',
                            payload: { previousStep, stepInto: !!command.payload?.stepInto }
                        });
                    }
                    break;

                case 'SET_SINGLE_STEP_MODE':
                    if (existsSync(progressPath)) {
                        const progress = JSON.parse(readFileSync(progressPath, 'utf8'));
                        progress.singleStepMode = command.payload.enabled;
                        progress.singleStepUpdatedAt = new Date().toISOString();
                        // Also update config.singleStepMode if config exists
                        if (progress.config) {
                            progress.config.singleStepMode = command.payload.enabled;
                        }
                        // If disabling, clear pause state so workflow resumes immediately
                        if (!command.payload.enabled) {
                            progress.stepPaused = false;
                            progress.pausedAtStep = null;
                            process.stderr.write(`[WebSocket] Single-step DISABLED: cleared stepPaused, workflow will resume\n`);
                        }
                        writeFileSync(progressPath, JSON.stringify(progress, null, 2));
                        process.stderr.write(`[WebSocket] Single-step mode set to: ${command.payload.enabled}\n`);
                        // Confirm the change
                        this.broadcastEvent({
                            type: 'PREFERENCES_UPDATED',
                            payload: {
                                workflowId: progress.workflowId || 'unknown',
                                preferences: { singleStepMode: command.payload.enabled },
                                timestamp: new Date().toISOString()
                            }
                        });
                    }
                    break;

                case 'SET_STEP_INTO_SUBSTEPS':
                    if (existsSync(progressPath)) {
                        const progress = JSON.parse(readFileSync(progressPath, 'utf8'));
                        progress.stepIntoSubsteps = command.payload.enabled;
                        writeFileSync(progressPath, JSON.stringify(progress, null, 2));
                        console.log(`[WebSocket] Step-into-substeps set to: ${command.payload.enabled}`);
                        this.broadcastEvent({
                            type: 'PREFERENCES_UPDATED',
                            payload: {
                                workflowId: progress.workflowId || 'unknown',
                                preferences: { stepIntoSubsteps: command.payload.enabled },
                                timestamp: new Date().toISOString()
                            }
                        });
                    }
                    break;

                case 'SET_MOCK_LLM':
                    if (existsSync(progressPath)) {
                        const progress = JSON.parse(readFileSync(progressPath, 'utf8'));
                        progress.mockLLM = command.payload.enabled;
                        if (command.payload.delay !== undefined) {
                            progress.mockLLMDelay = command.payload.delay;
                        }
                        progress.mockLLMUpdatedAt = new Date().toISOString();
                        writeFileSync(progressPath, JSON.stringify(progress, null, 2));
                        console.log(`[WebSocket] Mock LLM set to: ${command.payload.enabled}`);
                        this.broadcastEvent({
                            type: 'PREFERENCES_UPDATED',
                            payload: {
                                workflowId: progress.workflowId || 'unknown',
                                preferences: {
                                    mockLLM: command.payload.enabled,
                                    mockLLMDelay: command.payload.delay
                                },
                                timestamp: new Date().toISOString()
                            }
                        });
                    }
                    break;

                case 'CANCEL_WORKFLOW':
                    // Write abort signal
                    const abortPath = join(codingRoot, '.data', 'workflow-abort.json');
                    writeFileSync(abortPath, JSON.stringify({
                        abort: true,
                        workflowId: command.payload.workflowId,
                        reason: command.payload.reason || 'User cancelled',
                        timestamp: new Date().toISOString()
                    }, null, 2));
                    console.log('[WebSocket] Workflow cancel requested');
                    break;

                case 'PAUSE_WORKFLOW':
                    if (existsSync(progressPath)) {
                        const progress = JSON.parse(readFileSync(progressPath, 'utf8'));
                        progress.singleStepMode = true;
                        progress.singleStepUpdatedAt = new Date().toISOString();
                        writeFileSync(progressPath, JSON.stringify(progress, null, 2));
                        console.log('[WebSocket] Workflow pause requested');
                    }
                    break;

                case 'RESUME_WORKFLOW':
                    if (existsSync(progressPath)) {
                        const progress = JSON.parse(readFileSync(progressPath, 'utf8'));
                        progress.resumeRequestedAt = new Date().toISOString();
                        writeFileSync(progressPath, JSON.stringify(progress, null, 2));
                        console.log('[WebSocket] Workflow resume requested');
                    }
                    break;

                default:
                    console.warn(`[WebSocket] Unknown command type: ${command.type}`);
            }
        } catch (error) {
            console.error(`[WebSocket] Failed to handle command ${command.type}:`, error);
        }
    }

    /**
     * Read the consolidator's heartbeat file. Returns null when no run is
     * active. When a run IS active, returns { pid, startedAt, lastHeartbeat,
     * ageMs, alive, lastMessage, args } — the dashboard uses this so its
     * status survives its own restarts.
     */
    _readConsolidationHeartbeat() {
        try {
            if (!existsSync(this.consolidationHeartbeatPath)) return null;
            const data = JSON.parse(readFileSync(this.consolidationHeartbeatPath, 'utf8'));
            const now = Date.now();
            const last = new Date(data.lastHeartbeat || 0).getTime();
            const ageMs = now - last;
            // stderrAgeMs is the time since the worker last *spoke* (wrote a
            // stderr line), distinct from ageMs which only proves the process
            // is alive. Old heartbeats (pre-fix) lack lastStderrAt — fall back
            // to ageMs so the orphan sweep behaves the same as before.
            const stderrAt = data.lastStderrAt ? new Date(data.lastStderrAt).getTime() : last;
            const stderrAgeMs = now - stderrAt;
            // Verify the PID is actually alive — kill(0) throws when the
            // process is gone, which means the file is stale (the child
            // died ungracefully without cleaning up).
            let alive = false;
            try { process.kill(data.pid, 0); alive = true; } catch { alive = false; }
            return {
                pid: data.pid,
                alive,
                startedAt: data.startedAt,
                lastHeartbeat: data.lastHeartbeat,
                ageMs,
                lastStderrAt: data.lastStderrAt,
                stderrAgeMs,
                lastMessage: data.lastMessage,
                args: data.args
            };
        } catch {
            return null;
        }
    }

    /**
     * Sweep stale or orphaned consolidator runs at startup.
     *
     * Two failure modes the heartbeat lets us recover from:
     *   1. PID is alive but heartbeat is older than the hard timeout — the
     *      child is wedged on a hung LLM call. Send SIGTERM (escalate to
     *      SIGKILL) and clean the file. Without this, dashboard restarts
     *      orphan the child and there's no one left to enforce the timeout.
     *   2. PID is dead but heartbeat exists — the child crashed ungracefully
     *      and never deleted its own file. Just remove it.
     *
     * Called once on startup; not on a timer (the running dashboard's own
     * timeout enforcer covers the live case).
     */
    _sweepConsolidationOrphans() {
        const STALE_AGE_MS = 6 * 60 * 1000;
        const hb = this._readConsolidationHeartbeat();
        if (!hb) return;
        if (!hb.alive) {
            process.stderr.write(`[Consolidate] Cleaning stale heartbeat for dead PID ${hb.pid}\n`);
            try { unlinkSync(this.consolidationHeartbeatPath); } catch { /* ignore */ }
            return;
        }
        if (hb.ageMs > STALE_AGE_MS) {
            process.stderr.write(`[Consolidate] Killing orphan consolidator PID ${hb.pid} (heartbeat ${Math.round(hb.ageMs / 1000)}s old)\n`);
            try { process.kill(hb.pid, 'SIGTERM'); } catch { /* may already be dead */ }
            // Give it 5s to exit cleanly, then SIGKILL.
            setTimeout(() => {
                try { process.kill(hb.pid, 0); process.kill(hb.pid, 'SIGKILL'); } catch { /* gone */ }
                try { unlinkSync(this.consolidationHeartbeatPath); } catch { /* ignore */ }
            }, 5000).unref();
            return;
        }
        // Heartbeat is alive AND fresh — another dashboard instance might be
        // running, or the previous instance crashed but the child is still
        // healthy. Either way, leave it alone.
        process.stderr.write(`[Consolidate] Found running consolidator PID ${hb.pid} (heartbeat ${Math.round(hb.ageMs / 1000)}s old) — leaving alone\n`);
    }

    /**
     * Run the consolidation pipeline as a detached child process.
     *
     * The dashboard used to import ObservationConsolidator and run it
     * in-process. That meant any dashboard restart (auto-heal, supervisor
     * SIGKILL) cut the consolidator off mid-LLM-call, leaving the SQLite
     * WAL inconsistent for the next consumer. By spawning a child:
     *
     *   - The child holds its own DB handle and SIGTERM handler.
     *   - A dashboard SIGTERM does not propagate to the child (it spawns
     *     in its own process group).
     *   - The dashboard still awaits the child to surface results to
     *     callers, but if the dashboard is killed the child finishes
     *     independently and exits cleanly.
     *
     * @param {string[]} flags - extra CLI flags for consolidate-observations.js
     * @param {object} [opts]
     * @param {AbortSignal} [opts.signal] - cancels the wait, not the child
     * @returns {Promise<{ok:boolean, [k:string]: any}>}
     */
    _spawnConsolidator(flags = [], opts = {}) {
        // Hard cap so a stuck LLM call can't hang the dashboard endpoint
        // forever. The CLI's per-LLM-call timeout is 3 min and a typical
        // 2-obs run completes in seconds, so 6 min is generous.
        const HARD_TIMEOUT_MS = opts.timeoutMs ?? 6 * 60 * 1000;

        return new Promise((resolve, reject) => {
            const script = join(codingRoot, 'scripts', 'consolidate-observations.js');
            const child = spawn(process.execPath, [script, '--json', ...flags], {
                cwd: codingRoot,
                detached: true,
                stdio: ['ignore', 'pipe', 'pipe'],
            });
            // Detach from the dashboard's process group so a SIGTERM
            // delivered to the dashboard doesn't propagate here.
            try { child.unref(); } catch { /* ignore */ }

            let stdout = '';
            let stderr = '';
            let settled = false;
            child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
            child.stderr.on('data', (chunk) => {
                stderr += chunk.toString();
                process.stderr.write(`[Consolidate-child] ${chunk}`);
            });

            const settle = (fn) => {
                if (settled) return;
                settled = true;
                clearTimeout(killTimer);
                if (opts.signal) opts.signal.removeEventListener('abort', onAbort);
                fn();
            };

            // Timeout: SIGTERM first, escalate to SIGKILL after a grace,
            // then reject so the caller can surface a clear error.
            const killTimer = setTimeout(() => {
                process.stderr.write(`[Consolidate-child] timeout after ${HARD_TIMEOUT_MS}ms — sending SIGTERM\n`);
                try { child.kill('SIGTERM'); } catch { /* ignore */ }
                setTimeout(() => {
                    try { child.kill('SIGKILL'); } catch { /* ignore */ }
                }, 5000).unref();
            }, HARD_TIMEOUT_MS);

            const onAbort = () => settle(() => resolve({ ok: false, aborted: true }));
            if (opts.signal) opts.signal.addEventListener('abort', onAbort, { once: true });

            child.on('error', (err) => settle(() => reject(err)));
            child.on('close', (code, signal) => {
                // Honor the result JSON whenever the child managed to write
                // it — even if a signal killed it post-success. The earlier
                // policy of rejecting on any non-zero exit caused
                // "Consolidation failed" UI errors after work that had
                // actually completed. The CLI prints exactly one final
                // result struct as the last non-empty stdout line in
                // --json mode.
                const lines = stdout.trim().split('\n').filter(Boolean);
                let parsed = null;
                if (lines.length > 0) {
                    try { parsed = JSON.parse(lines[lines.length - 1]); } catch { /* not JSON */ }
                }
                if (parsed && parsed.ok) {
                    return settle(() => resolve(parsed));
                }
                if (code === 0) {
                    return settle(() => resolve(parsed || { ok: true }));
                }
                const reason = signal ? `killed by ${signal}` : `exit code ${code}`;
                settle(() => reject(new Error(`consolidate-observations ${reason}: ${stderr.slice(-500)}`)));
            });
        });
    }

    // Runtime-tunable cadence for the auto-consolidation daemon. Read from the
    // proxy's llm-settings.json (consolidationCadence block) each time the
    // interval gate is evaluated, so the dashboard Cost tab can change how often
    // consolidation runs — or pause it — with no restart. Falls back to the
    // historical hardcoded defaults if the proxy is unreachable.
    async _fetchConsolidationCadence() {
        const base = process.env.LLM_CLI_PROXY_URL || 'http://host.docker.internal:12435';
        const fallback = { enabled: true, checkIntervalMinutes: 30, undigestedThreshold: 10 };
        try {
            const r = await fetch(`${base}/api/llm/settings`);
            if (!r.ok) return fallback;
            const j = await r.json();
            const c = j?.settings?.consolidationCadence;
            if (!c || typeof c !== 'object') return fallback;
            return {
                enabled: c.enabled !== false,
                checkIntervalMinutes: Number(c.checkIntervalMinutes) > 0 ? Number(c.checkIntervalMinutes) : 30,
                undigestedThreshold: Number(c.undigestedThreshold) >= 0 ? Number(c.undigestedThreshold) : 10,
            };
        } catch {
            return fallback;
        }
    }

    /**
     * Auto-consolidation daemon — a short base tick (60s) that reads the
     * runtime cadence (enabled / checkIntervalMinutes / undigestedThreshold)
     * from the proxy settings and gates the actual consolidation on it. The
     * interval and threshold are therefore runtime-tunable from the Cost tab
     * without re-arming the timer or restarting the service.
     */
    startAutoConsolidation() {
        const BASE_TICK_MS = 60 * 1000; // evaluate the cadence gate once a minute
        this._lastConsolidationCheckAt = 0;

        const check = async () => {
            if (this.consolidationRunning) return;
            // Skip new runs once shutdown begins so SIGTERM can drain.
            if (this._shuttingDown) return;
            try {
                const cadence = await this._fetchConsolidationCadence();
                if (!cadence.enabled) return;
                // Interval gate: only look for undigested work every N minutes.
                const now = Date.now();
                if (now - this._lastConsolidationCheckAt < cadence.checkIntervalMinutes * 60 * 1000) return;
                this._lastConsolidationCheckAt = now;

                // Pull undigested-past-days count from the host Observations API
                // rather than opening the SQLite file across the bind-mount.
                const status = await this._fetchObsApi('/api/consolidation/status');
                if (!status) return;
                const pastUndigested = Number(status.pendingPast) || 0;

                if (pastUndigested >= cadence.undigestedThreshold) {
                    process.stderr.write(`[AutoConsolidate] ${pastUndigested} undigested observations from past days (threshold ${cadence.undigestedThreshold}, interval ${cadence.checkIntervalMinutes}min) — triggering consolidation via host API\n`);
                    this.consolidationRunning = true;
                    const base = process.env.OBS_API_URL || 'http://host.docker.internal:12436';
                    this._activeConsolidation = (async () => {
                        try {
                            const r = await fetch(`${base}/api/consolidation/run`, {
                                method: 'POST',
                                headers: { 'Content-Type': 'application/json' },
                                body: JSON.stringify({}),
                            });
                            const result = await r.json();
                            if (r.ok && result?.ok !== false) {
                                process.stderr.write(`[AutoConsolidate] Done: ${result.digests || 0} digests, ${result.created || 0} insights created, ${result.updated || 0} updated\n`);
                            } else {
                                process.stderr.write(`[AutoConsolidate] API returned error: ${result?.error || r.status}\n`);
                            }
                        } catch (err) {
                            process.stderr.write(`[AutoConsolidate] Failed: ${err.message}\n`);
                        }
                    })();
                    try { await this._activeConsolidation; } finally {
                        this._activeConsolidation = null;
                        this.consolidationRunning = false;
                    }
                }
            } catch (err) {
                process.stderr.write(`[AutoConsolidate] Check error: ${err.message}\n`);
            }
        };

        // Let services settle before the first cadence evaluation, then tick
        // once a minute; the interval gate inside check() enforces the
        // runtime-configured checkIntervalMinutes.
        this._lastConsolidationCheckAt = Date.now() - (28 * 60 * 1000); // first real check ~2min in at default 30min cadence
        this.autoConsolidationInterval = setInterval(check, BASE_TICK_MS);
        process.stderr.write(`[AutoConsolidate] Daemon started — cadence read live from proxy consolidationCadence (default 30min / threshold 10)\n`);
    }

    async stop({ deadlineMs = 25000 } = {}) {
        // Mark draining so the auto-consolidation tick and the
        // /api/consolidation/run endpoint stop accepting new work.
        this._shuttingDown = true;

        if (this.autoConsolidationInterval) {
            clearInterval(this.autoConsolidationInterval);
            this.autoConsolidationInterval = null;
        }

        // Wait for any in-flight consolidation. SQLite WAL stays consistent
        // as long as the writer's `db.close()` runs to completion — which
        // is what the consolidator's transaction + close path guarantees.
        // Bound this wait so a stuck LLM call can't hold supervisor past
        // its SIGKILL grace.
        if (this._activeConsolidation) {
            const drainDeadline = Math.max(1000, deadlineMs - 5000);
            process.stderr.write(`[Shutdown] Waiting up to ${drainDeadline}ms for in-flight consolidation\n`);
            await Promise.race([
                this._activeConsolidation.catch(() => { /* surfaced in handler */ }),
                new Promise((r) => setTimeout(r, drainDeadline)),
            ]);
            if (this._activeConsolidation) {
                process.stderr.write('[Shutdown] Drain deadline hit — proceeding with shutdown\n');
            }
        }

        // observations.db is no longer opened in this process — all reads
        // and the retrieval pipeline live on the host Observations API.

        // Close HTTP server with a hard deadline. server.close() waits for
        // active sockets to drain, so destroy them after a short grace —
        // otherwise a hung keep-alive connection can outlast supervisor's
        // SIGKILL window.
        await new Promise((resolve) => {
            if (!this.server) return resolve();
            const closeDeadline = Math.min(deadlineMs, 5000);
            const forceTimer = setTimeout(() => {
                process.stderr.write(`[Shutdown] HTTP close deadline hit, destroying ${this._openSockets.size} open sockets\n`);
                for (const s of this._openSockets) {
                    try { s.destroy(); } catch { /* ignore */ }
                }
            }, closeDeadline);
            this.server.close(() => {
                clearTimeout(forceTimer);
                process.stderr.write('System Health API server stopped\n');
                resolve();
            });
        });
    }

    /**
     * Get workflow definitions from YAML (Single Source of Truth)
     * Returns agents and workflow for dashboard DAG visualization
     */
    async handleGetWorkflowDefinitions(req, res) {
        try {
            const configDir = join(codingRoot, 'integrations/semantic-analysis/config');

            // Load agents.yaml
            const agentsPath = join(configDir, 'agents.yaml');
            if (!existsSync(agentsPath)) {
                return res.status(404).json({
                    status: 'error',
                    message: 'agents.yaml not found',
                    path: agentsPath
                });
            }

            const agentsYaml = parseYaml(readFileSync(agentsPath, 'utf-8'));

            // Load available workflows
            const workflowsDir = join(configDir, 'workflows');
            const workflows = [];

            if (existsSync(workflowsDir)) {
                const files = readdirSync(workflowsDir).filter(f => f.endsWith('.yaml'));
                for (const file of files) {
                    const workflowPath = join(workflowsDir, file);
                    const workflowYaml = parseYaml(readFileSync(workflowPath, 'utf-8'));
                    workflows.push({
                        name: file.replace('.yaml', ''),
                        ...workflowYaml
                    });
                }
            }

            res.json({
                status: 'success',
                data: {
                    orchestrator: agentsYaml.orchestrator,
                    agents: agentsYaml.agents,
                    stepMappings: agentsYaml.step_mappings,
                    substepIdMappings: agentsYaml.substep_id_mappings || {},
                    agentSubSteps: agentsYaml.agent_substeps || {},
                    workflows: workflows
                }
            });
        } catch (error) {
            console.error('Failed to load workflow definitions:', error);
            res.status(500).json({
                status: 'error',
                message: error.message
            });
        }
    }

    /**
     * Get a specific workflow definition by name
     */
    async handleGetWorkflowDefinition(req, res) {
        try {
            const { workflowName } = req.params;
            const configDir = join(codingRoot, 'integrations/semantic-analysis/config');

            // Load agents.yaml for context
            const agentsPath = join(configDir, 'agents.yaml');
            if (!existsSync(agentsPath)) {
                return res.status(404).json({
                    status: 'error',
                    message: 'agents.yaml not found'
                });
            }

            const agentsYaml = parseYaml(readFileSync(agentsPath, 'utf-8'));

            // Load specific workflow
            const workflowPath = join(configDir, 'workflows', `${workflowName}.yaml`);
            if (!existsSync(workflowPath)) {
                return res.status(404).json({
                    status: 'error',
                    message: `Workflow '${workflowName}' not found`,
                    availableWorkflows: this.getAvailableWorkflows(configDir)
                });
            }

            const workflowYaml = parseYaml(readFileSync(workflowPath, 'utf-8'));

            res.json({
                status: 'success',
                data: {
                    orchestrator: agentsYaml.orchestrator,
                    agents: agentsYaml.agents,
                    stepMappings: agentsYaml.step_mappings,
                    workflow: workflowYaml
                }
            });
        } catch (error) {
            console.error('Failed to load workflow definition:', error);
            res.status(500).json({
                status: 'error',
                message: error.message
            });
        }
    }

    /**
     * Get workflow timing statistics for progress estimation
     * Returns historical averages for step durations, batch times, etc.
     */
    async handleGetWorkflowStatistics(req, res) {
        try {
            const statisticsPath = join(codingRoot, '.data/step-timing-statistics.json');

            if (!existsSync(statisticsPath)) {
                return res.json({
                    status: 'success',
                    data: null,
                    message: 'No timing statistics available yet'
                });
            }

            const statistics = JSON.parse(readFileSync(statisticsPath, 'utf-8'));
            res.json({
                status: 'success',
                data: statistics
            });
        } catch (error) {
            console.error('Failed to load workflow statistics:', error);
            res.status(500).json({
                status: 'error',
                message: error.message
            });
        }
    }

    /**
     * Update workflow timing statistics after a workflow completes
     * Uses exponential moving average (EMA) for adaptive learning
     */
    async handleUpdateWorkflowStatistics(req, res) {
        try {
            const { workflowName, batchDurationMs, finalizationDurationMs, totalBatches, stepDurations } = req.body;

            if (!workflowName) {
                return res.status(400).json({
                    status: 'error',
                    message: 'workflowName is required'
                });
            }

            const statisticsPath = join(codingRoot, '.data/step-timing-statistics.json');
            const EMA_ALPHA = 0.2; // Weight for new samples

            // Load existing statistics or create new
            let statistics = {
                version: 1,
                lastUpdated: new Date().toISOString(),
                workflowTypes: {}
            };

            if (existsSync(statisticsPath)) {
                statistics = JSON.parse(readFileSync(statisticsPath, 'utf-8'));
            }

            // Initialize workflow type if not exists
            if (!statistics.workflowTypes[workflowName]) {
                statistics.workflowTypes[workflowName] = {
                    sampleCount: 0,
                    lastSampleDate: null,
                    steps: {},
                    avgBatchDurationMs: 0,
                    avgFinalizationDurationMs: 0,
                    avgTotalBatches: 0
                };
            }

            const workflowStats = statistics.workflowTypes[workflowName];

            // Update batch duration using EMA
            if (batchDurationMs !== undefined && totalBatches > 0) {
                const perBatchDuration = batchDurationMs / totalBatches;
                if (workflowStats.sampleCount === 0) {
                    workflowStats.avgBatchDurationMs = perBatchDuration;
                } else {
                    workflowStats.avgBatchDurationMs = Math.round(
                        EMA_ALPHA * perBatchDuration + (1 - EMA_ALPHA) * workflowStats.avgBatchDurationMs
                    );
                }
            }

            // Update finalization duration using EMA
            if (finalizationDurationMs !== undefined) {
                if (workflowStats.sampleCount === 0) {
                    workflowStats.avgFinalizationDurationMs = finalizationDurationMs;
                } else {
                    workflowStats.avgFinalizationDurationMs = Math.round(
                        EMA_ALPHA * finalizationDurationMs + (1 - EMA_ALPHA) * workflowStats.avgFinalizationDurationMs
                    );
                }
            }

            // Update total batches average
            if (totalBatches !== undefined) {
                if (workflowStats.sampleCount === 0) {
                    workflowStats.avgTotalBatches = totalBatches;
                } else {
                    workflowStats.avgTotalBatches = Math.round(
                        EMA_ALPHA * totalBatches + (1 - EMA_ALPHA) * workflowStats.avgTotalBatches
                    );
                }
            }

            // Update step-level statistics
            if (stepDurations && typeof stepDurations === 'object') {
                for (const [stepName, duration] of Object.entries(stepDurations)) {
                    if (!workflowStats.steps[stepName]) {
                        workflowStats.steps[stepName] = {
                            avgDurationMs: duration,
                            minDurationMs: duration,
                            maxDurationMs: duration,
                            sampleCount: 1,
                            recentDurations: [duration]
                        };
                    } else {
                        const step = workflowStats.steps[stepName];
                        step.avgDurationMs = Math.round(
                            EMA_ALPHA * duration + (1 - EMA_ALPHA) * step.avgDurationMs
                        );
                        step.minDurationMs = Math.min(step.minDurationMs, duration);
                        step.maxDurationMs = Math.max(step.maxDurationMs, duration);
                        step.sampleCount += 1;
                        step.recentDurations = [...(step.recentDurations || []), duration].slice(-10);
                    }
                }
            }

            // Update metadata
            workflowStats.sampleCount += 1;
            workflowStats.lastSampleDate = new Date().toISOString();
            statistics.lastUpdated = new Date().toISOString();

            // Save updated statistics
            writeFileSync(statisticsPath, JSON.stringify(statistics, null, 2));

            res.json({
                status: 'success',
                message: 'Statistics updated',
                data: {
                    workflowName,
                    sampleCount: workflowStats.sampleCount,
                    avgBatchDurationMs: workflowStats.avgBatchDurationMs,
                    avgFinalizationDurationMs: workflowStats.avgFinalizationDurationMs
                }
            });
        } catch (error) {
            console.error('Failed to update workflow statistics:', error);
            res.status(500).json({
                status: 'error',
                message: error.message
            });
        }
    }

    /**
     * Get list of available workflow names
     */
    getAvailableWorkflows(configDir) {
        const workflowsDir = join(configDir, 'workflows');
        if (!existsSync(workflowsDir)) {
            return [];
        }
        return readdirSync(workflowsDir)
            .filter(f => f.endsWith('.yaml'))
            .map(f => f.replace('.yaml', ''));
    }

    // ── Observations API (Phase 23) ────────────────────────────────────
    //
    // The dashboard no longer opens observations.db directly. All reads go
    // through the host-side Observations API (default http://host.docker.internal:12436)
    // to keep a single owner of the SQLite file and avoid WAL/SHM corruption
    // across the Docker bind-mount boundary.

    /**
     * Forward a request to the host Observations API and pipe the response back.
     * Preserves status codes so 503/500 from upstream surface unchanged.
     */
    async _forwardObsApi(req, res, pathAndQuery) {
        const base = process.env.OBS_API_URL || 'http://host.docker.internal:12436';
        const url = `${base}${pathAndQuery}`;
        try {
            const upstream = await fetch(url, { method: 'GET' });
            const body = await upstream.text();
            // Phase 35: non-mutating tap on the response body. If body parses as JSON AND
            // declares cold-store participation, emit one stderr line. The `body` string is
            // NOT re-stringified — `res.send(body)` below sends the exact bytes received from
            // upstream, preserving non-JSON 4xx bodies and any whitespace/ordering nuances.
            try {
                const parsed = JSON.parse(body);
                if (parsed && parsed._metadata && parsed._metadata.fromColdStore === true) {
                    const coldRows = parsed._metadata.coldRows || 0;
                    const sqliteRows = parsed._metadata.sqliteRows || 0;
                    process.stderr.write(
                        `[Dashboard:ColdStore] ${pathAndQuery.split('?')[0]} served ${coldRows} cold + ${sqliteRows} sqlite (boundary=${parsed._metadata.retentionBoundary})\n`
                    );
                }
            } catch {
                // body is not JSON (e.g. 4xx HTML error page from upstream). That is fine —
                // we just do not emit a cold-store line for it. The body still flows through
                // unchanged below.
            }
            res.status(upstream.status).type(upstream.headers.get('content-type') || 'application/json').send(body);
        } catch (err) {
            process.stderr.write(`[ObservationsAPI] forward to ${url} failed: ${err.message}\n`);
            res.status(502).json({ error: 'Observations API unreachable' });
        }
    }

    /**
     * Forward a POST/PUT/DELETE to the host obs-api with an optional JSON
     * body. Streams the upstream status + body back to the client. Used
     * by mutation endpoints (e.g. /api/insights/:id/resynthesize). Long
     * timeouts here are deliberate — re-synthesis triggers a fresh LLM
     * call which can take 5–30s.
     */
    async _forwardObsApiMutation(req, res, pathAndQuery, method = 'POST') {
        const base = process.env.OBS_API_URL || 'http://host.docker.internal:12436';
        const url = `${base}${pathAndQuery}`;
        try {
            const upstream = await fetch(url, {
                method,
                headers: { 'Content-Type': 'application/json' },
                body: req.body ? JSON.stringify(req.body) : undefined,
                // 90s — covers the slowest single-insight LLM re-synthesis
                // (≈30s typical) with margin. The obs-api side has its own
                // 360s fetch timeout against the LLM proxy; we cap shorter
                // here so the browser doesn't hold an open socket forever.
                signal: AbortSignal.timeout(90_000),
            });
            const body = await upstream.text();
            res.status(upstream.status).type(upstream.headers.get('content-type') || 'application/json').send(body);
        } catch (err) {
            process.stderr.write(`[ObservationsAPI] ${method} to ${url} failed: ${err.message}\n`);
            res.status(502).json({ error: 'Observations API unreachable or timed out' });
        }
    }

    /**
     * Fetch JSON from the host Observations API. Returns null on failure.
     * Used by in-process consumers (e.g. AutoConsolidate daemon).
     */
    async _fetchObsApi(pathAndQuery) {
        const base = process.env.OBS_API_URL || 'http://host.docker.internal:12436';
        try {
            const r = await fetch(`${base}${pathAndQuery}`);
            if (!r.ok) return null;
            return await r.json();
        } catch {
            return null;
        }
    }

    /**
     * GET /api/observations — forwards to host Observations API.
     * Query params: agent, from, to, project, q, quality, limit, offset
     */
    handleGetObservations(req, res) {
        return this._forwardObsApi(req, res, `/api/coding/observations${req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : ''}`);
    }

    /**
     * GET /api/observations/projects — distinct project names for filter dropdown.
     */
    handleGetObservationProjects(req, res) {
        return this._forwardObsApi(req, res, '/api/observations/projects');
    }

    /**
     * GET /api/digests/projects — distinct project names for the digests filter dropdown.
     */
    handleGetDigestProjects(req, res) {
        return this._forwardObsApi(req, res, '/api/digests/projects');
    }

    /**
     * GET /api/insights/projects — distinct project names for the insights filter dropdown.
     */
    handleGetInsightProjects(req, res) {
        return this._forwardObsApi(req, res, '/api/insights/projects');
    }

    /**
     * GET /api/projects — union of distinct projects across observations,
     * digests, and insights.
     */
    handleGetAllProjects(req, res) {
        return this._forwardObsApi(req, res, '/api/projects');
    }

    /**
     * GET /api/lsl/projects — projects that have an LSL history tree.
     */
    handleGetLslProjects(req, res) {
        try {
            res.json({ projects: lslDiscoverProjects(codingRoot).map((p) => p.project) });
        } catch (error) {
            res.status(500).json({ error: error.message });
        }
    }

    /**
     * GET /api/lsl/sessions — chains, newest first.
     * Reads only each chain's head, so it stays cheap over ~20k files.
     */
    handleGetLslSessions(req, res) {
        try {
            const limit = Math.min(Number(req.query.limit) || 100, 500);
            const months = Math.min(Number(req.query.months) || 2, 24);
            const project = req.query.project || undefined;
            res.json({ sessions: lslListSessions(codingRoot, { project, limit, months }) });
        } catch (error) {
            res.status(500).json({ error: error.message });
        }
    }

    /**
     * GET /api/lsl/sessions/:id — parsed entries for one chain.
     * A legacy markdown chain is converted IN MEMORY by the same parser and
     * writer the backfill uses, so this doubles as a preview of the conversion.
     */
    handleGetLslSession(req, res) {
        try {
            const data = lslReadSession(codingRoot, req.params.id);
            if (!data) return res.status(404).json({ error: 'session not found' });
            res.json(data);
        } catch (error) {
            res.status(500).json({ error: error.message });
        }
    }

    /**
     * GET /api/lsl/sessions/:id/export.html — full-fidelity transcript render.
     */
    handleGetLslSessionHtml(req, res) {
        try {
            // The transcript is an iframe inside a themed dashboard, so it has
            // to be told which theme to paint. Anything but an explicit 'light'
            // falls back to pi's own dark shell.
            const theme = req.query.theme === 'light' ? 'light' : 'dark';
            const html = lslRenderSessionHtml(codingRoot, req.params.id, { theme });
            if (!html) return res.status(404).send('session not found');
            res.setHeader('Content-Type', 'text/html; charset=utf-8');
            res.send(html);
        } catch (error) {
            res.status(500).send(`<pre>${error.message}</pre>`);
        }
    }

    /**
     * GET /api/lsl/promptset/:psId — every slice of one prompt set.
     * The query markdown could only answer with `grep -l ps_X *.md`.
     */
    handleGetLslPromptSet(req, res) {
        try {
            res.json({ promptSetId: req.params.psId, hits: lslFindPromptSet(codingRoot, req.params.psId) });
        } catch (error) {
            res.status(500).json({ error: error.message });
        }
    }

    /**
     * GET /api/digests — paginated daily digests with filtering.
     */
    handleGetDigests(req, res) {
        return this._forwardObsApi(req, res, `/api/coding/digests${req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : ''}`);
    }

    /**
     * GET /api/insights — all project insights.
     */
    handleGetInsights(req, res) {
        return this._forwardObsApi(req, res, `/api/coding/insights${req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : ''}`);
    }

    /**
     * GET /api/insights/:id/lineage — the digests an insight was synthesized
     * from, each with its observation ids. Forwards to obs-api.
     */
    handleGetInsightLineage(req, res) {
        return this._forwardObsApi(req, res, `/api/coding/insights/${encodeURIComponent(req.params.id)}/lineage`);
    }

    /**
     * GET /api/projects/:project/coverage — per-project truthfulness + coverage
     * summary used by the dashboard's Coverage tab. Forwards to obs-api.
     */
    handleGetProjectCoverage(req, res) {
        const project = encodeURIComponent(req.params.project || '');
        return this._forwardObsApi(req, res, `/api/projects/${project}/coverage`);
    }

    /**
     * POST /api/insights/:id/resynthesize — regenerate one insight's
     * summary from its source digests against the current codebase.
     * Triggered by the Insights page's per-card Update button.
     */
    handleResynthesizeInsight(req, res) {
        const id = encodeURIComponent(req.params.id || '');
        return this._forwardObsApiMutation(req, res, `/api/insights/${id}/resynthesize`, 'POST');
    }

    /**
     * GET /api/consolidation/status — overview of consolidation state.
     */
    handleGetConsolidationStatus(req, res) {
        return this._forwardObsApi(req, res, '/api/consolidation/status');
    }

    /**
     * POST /api/consolidation/run — forwards to host Observations API.
     * The host service runs consolidation in-process (single owner of
     * observations.db) and coalesces concurrent triggers itself.
     */
    async handleRunConsolidation(req, res) {
        if (this._shuttingDown) {
            return res.status(503).json({ error: 'Server is shutting down' });
        }
        const base = process.env.OBS_API_URL || 'http://host.docker.internal:12436';
        try {
            const upstream = await fetch(`${base}/api/consolidation/run`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(req.body || {}),
            });
            const body = await upstream.text();
            res.status(upstream.status).type(upstream.headers.get('content-type') || 'application/json').send(body);
        } catch (err) {
            process.stderr.write(`[ConsolidationAPI] forward error: ${err.message}\n`);
            res.status(502).json({ error: 'Observations API unreachable' });
        }
    }

    /**
     * POST /api/retrieve — forwards to host Observations API.
     * Retrieval (fastembed + Qdrant + keyword search + RRF) runs on the host
     * alongside the SQLite owner. Container has no direct DB access.
     */
    async handleRetrieve(req, res) {
        const base = process.env.OBS_API_URL || 'http://host.docker.internal:12436';
        try {
            const upstream = await fetch(`${base}/api/retrieve`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(req.body || {}),
            });
            const body = await upstream.text();
            res.status(upstream.status).type(upstream.headers.get('content-type') || 'application/json').send(body);
        } catch (err) {
            process.stderr.write(`[RetrievalAPI] forward error: ${err.message}\n`);
            res.status(502).json({ error: 'Observations API unreachable' });
        }
    }

    /**
     * GET /api/retrieve-capture?task_id=...[&turn=N] — the structured per-item KB
     * capture for a run. Read straight from the bind-mounted .data written by the
     * obs-api /api/retrieve handler; degrade to an empty set on miss (a run that
     * predates the capture, or an agent that injects no KB block).
     *
     * TWO on-disk formats. Current: `<id>.jsonl`, one append-only line per TURN
     * ({turn, capturedAt, meta, items, trace}). Legacy: `<id>.json`, a single object
     * holding only the session's LAST turn (the pre-per-turn writer overwrote it on
     * every retrieval). `.jsonl` wins when both exist.
     *
     * Response shape is back-compatible: top-level `items`/`meta` are the SELECTED
     * turn — `&turn=N`, else the last — so the existing explainer keeps working
     * untouched, while `turns[]` carries the full per-turn history for the new turn
     * selector and `trace` feeds the drop-off funnel.
     */
    /**
     * Window-match fallback for /api/context-breakdown (see route comment).
     * Scans the bind-mounted .data/llm-proxy/context-breakdown/ dir for the
     * largest capture whose capturedAt lies inside the run's [window_start,
     * window_end] (±5 min slack), whose model is compatible with the run's,
     * and whose id belongs to the same agent-class as the run's id. Returns
     * the capture tagged with matched_by:'window' provenance, or null.
     */
    windowMatchContextBreakdown(taskId, query) {
        const startMs = Date.parse(String(query.window_start || ''));
        const endMs = Date.parse(String(query.window_end || ''));
        if (!Number.isFinite(startMs)) return null;
        const SLACK = 5 * 60 * 1000;
        const lo = startMs - SLACK;
        const hi = (Number.isFinite(endMs) ? endMs : Date.now()) + SLACK;

        // Model compatibility: dots/dashes vary per wire (claude-opus-4-8 vs
        // claude-opus-4.8) and the proxy maps the "-fast" alias onto the base
        // model on its send path — normalize both away before comparing.
        const normModel = (m) => String(m || '').toLowerCase().replace(/[^a-z0-9]/g, '').replace(/fast$/, '');
        const wantModel = normModel(query.model);

        // Agent-class from the id shape. Captures record no agent, but the span
        // id prefix is deterministic per client: ses_* = opencode sessions,
        // agent-* = claude subagents, bare UUID = claude foreground. Matching
        // across classes would put another agent's buffer under this run.
        const idClass = (id) => {
            if (/^ses_/.test(id)) return 'opencode';
            if (/^agent-/.test(id)) return 'claude';
            if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) return 'claude';
            return 'other';
        };
        const agentParam = String(query.agent || '').toLowerCase();
        // Copilot (and any other agent) is excluded from window matching: its run
        // ids are bare UUIDs — indistinguishable from claude capture ids — so a
        // window match could put a claude buffer under a copilot run. Ambient
        // copilot captures land under the SAME session uuid the run row uses
        // (reconciler slot), so the exact-id path serves copilot; no fallback.
        let wantClass;
        if (agentParam === 'opencode' || agentParam === 'claude') wantClass = agentParam;
        else if (agentParam) return null;
        else wantClass = idClass(taskId);

        const dir = join(codingRoot, '.data', 'llm-proxy', 'context-breakdown');
        let best = null;
        try {
            for (const f of readdirSync(dir)) {
                if (!f.endsWith('.json')) continue;
                const captureId = f.slice(0, -5);
                if (captureId === taskId) continue; // exact id already missed at the proxy
                if (wantClass !== 'other' && idClass(captureId) !== wantClass) continue;
                let cap;
                try {
                    cap = JSON.parse(readFileSync(join(dir, f), 'utf8'));
                } catch { continue; }
                const at = Date.parse(cap.capturedAt || '');
                if (!Number.isFinite(at) || at < lo || at > hi) continue;
                if ((cap.total_bytes ?? 0) <= 0) continue;
                if (wantModel && normModel(cap.model) && normModel(cap.model) !== wantModel) continue;
                if (!best || cap.total_bytes > best.total_bytes) best = { ...cap, matched_capture_id: captureId };
            }
        } catch {
            return null;
        }
        if (!best) return null;
        return {
            ...best,
            matched_by: 'window',
            matched_captured_at: best.capturedAt,
            matched_model: best.model,
        };
    }

    async handleRetrieveCapture(req, res) {
        const taskId = String(req.query.task_id || '').trim();
        if (!taskId) return res.status(400).json({ error: 'task_id is required' });
        const dir = join(codingRoot, '.data', 'retrieval-captures');
        const empty = { task_id: taskId, items: [], meta: null, turns: [] };
        try {
            // Shared with the obs-api writer so the two processes cannot drift on
            // format, sanitizer or legacy-fallback rules.
            const turns = readCaptures({ dir, taskId });
            if (turns.length === 0) return res.json(empty);

            // Selected turn: explicit &turn=N (matched on the recorded ordinal), else
            // the last. An out-of-range N falls back to the last rather than 404ing.
            const wantTurn = req.query.turn !== undefined ? Number(req.query.turn) : null;
            const selected = (Number.isInteger(wantTurn)
                ? turns.find((t) => t.turn === wantTurn)
                : null) ?? turns[turns.length - 1];

            res.json({
                task_id: taskId,
                turn: selected.turn ?? 0,
                capturedAt: selected.capturedAt ?? null,
                meta: selected.meta ?? null,
                items: Array.isArray(selected.items) ? selected.items : [],
                trace: selected.trace ?? null,
                turns,
            });
        } catch (err) {
            process.stderr.write(`[RetrievalAPI] capture read error: ${err.message}\n`);
            res.json(empty);
        }
    }
}

// Start the server if run directly
runIfMain(import.meta.url, () => {
    const portConfig = loadPortConfiguration();
    const server = new SystemHealthAPIServer(portConfig.apiPort, portConfig.dashboardPort);

    server.start().catch(error => {
        console.error('Failed to start System Health API server:', error);
        process.exit(1);
    });

    // Handle shutdown signals. supervisord's stopwaitsecs (default 10s)
    // sets the SIGKILL clock — our stop() bounds itself well under that.
    let shuttingDown = false;
    const SHUTDOWN_DEADLINE_MS = 25000;
    const shutdown = (signal) => {
        if (shuttingDown) return;
        shuttingDown = true;
        process.stderr.write(`Received ${signal}, shutting down System Health API server...\n`);

        // Hard ceiling: if stop() hangs past the deadline, exit anyway.
        // Better a forced exit with WAL flushed by stop()'s prelude than
        // a SIGKILL-induced WAL corruption from supervisor.
        const fail = setTimeout(() => {
            process.stderr.write('[Shutdown] Deadline exceeded — forcing exit\n');
            process.exit(1);
        }, SHUTDOWN_DEADLINE_MS).unref();

        server.stop({ deadlineMs: SHUTDOWN_DEADLINE_MS - 2000 }).then(() => {
            clearTimeout(fail);
            process.stderr.write('System Health API server shutdown complete\n');
            process.exit(0);
        }, (err) => {
            clearTimeout(fail);
            process.stderr.write(`[Shutdown] stop() rejected: ${err?.message || err}\n`);
            process.exit(1);
        });
    };

    process.on('SIGINT', () => shutdown('SIGINT'));
    process.on('SIGTERM', () => shutdown('SIGTERM'));
});

export { SystemHealthAPIServer };
