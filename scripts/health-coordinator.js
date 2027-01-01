/**
 * Health Coordinator — Phase 33 single-owner SoT for system health.
 *
 * Owns:
 *   - In-memory health state (the canonical SoT; see /health/state shape).
 *   - HTTP endpoints: GET /health, GET /health/state, POST /signals, POST /health/refresh.
 *   - 5s tick scheduler that runs the full check registry: docker .State.Health.Status
 *     passthrough (R7), PSM-backed db_health + service liveness, LSL staleness pass,
 *     and per-rule iteration over all four categories (databases/services/processes/files)
 *     in `config/health-verification-rules.json` (D-05). Per-check error isolation: a
 *     throwing check tags its slice as 'unknown' — never 'healthy' (SPEC R6).
 *   - Per-session LSL tracking with 15s staleness threshold and 5min eviction (D-10).
 *
 * Replaces the four legacy host daemons (deleted in plan 33-07):
 *   - the system watchdog (legacy launchd: com.coding.system-watchdog)
 *   - the per-session process supervisor
 *   - the global service coordinator
 *   - the per-project LSL coordinator
 *
 * Defense-in-depth: the rules `bind_mount_freshness` (D-06) and `supervisord_status`
 * (D-08) are SKIPPED with a WARN log even if config still contains them — plan 33-06
 * deletes them from config; coordinator must not process them in any plan ordering.
 *
 * Pattern source: scripts/observations-api-server.mjs (single-owner HTTP gateway).
 * Bind: loopback (IPv4 + IPv6) plus docker0 on native Linux, via lib/network/local-only.mjs.
 * Containers reach it through host.docker.internal, which Docker Desktop forwards to the
 * host's loopback and native Linux Docker resolves to docker0.
 *
 * @module scripts/health-coordinator
 */

import express from 'express';
import { localOnly, listenLocal } from '../lib/network/local-only.mjs';
import path from 'node:path';
import fs from 'node:fs';
import { spawnSync, spawn, execFile, execSync } from 'node:child_process';
import { promisify } from 'node:util';
const execFileAsync = promisify(execFile);
import { fileURLToPath } from 'node:url';
import { runIfMain } from '../lib/utils/esm-cli.js';
import { hardenProcessGit } from '../lib/history/host-git-env.mjs';
// This daemon runs git in projects a boxed agent can write to: never a hook or command they name.
hardenProcessGit();
import { checkRetiredLevelDb } from '../lib/health/retired-leveldb.mjs';
import { isContainedRunDir } from '../lib/experiments/run-dirs.mjs';
import { absorbScans, status as quarantineStatus } from '../lib/quarantine/index.mjs';
import { createRotatingLogger } from '../lib/utils/log-rotator.js';
import { logsDir, promptTracesDir, stateDir, stateFile } from '../lib/paths/index.mjs';
import { dropOldFiles, TRACE_KEEP_DAYS, trimLogs } from '../lib/runtime/trim-logs.mjs';
import { resolveRulePath } from '../lib/health/rule-path.mjs';
import { decideProxydetoxHeal, neededProbes } from '../lib/network/proxydetox-heal-decision.mjs';
import { restartProxydetox } from '../lib/network/proxydetox-restart.mjs';
import { classifyTickGap } from '../lib/network/tick-gap.mjs';
import opencodeStores from '../lib/lsl/opencode-dbs.cjs';
import { startNetworkChangeWatcher, networkChangeRecent } from '../lib/network/network-change-watcher.mjs';
import { settleLocation, OPEN_DEMOTION_CONFIRM_TICKS } from '../lib/network/location-hysteresis.mjs';
import {
  REACHABILITY_HOST, PAC_HOST, FUNCTIONAL_FAIL_THRESHOLD,
  probePortListening, readProxyEnabledByUser, probeProxyFunctional, probeKerberosTicket, requestKerberosTicket, countFunctionalFailures,
  publishedFunctional, probeVpnConnected, probePacResolves, probePacOnSite, classifyLocation,
  networkProbeIntervalMs,
} from '../lib/network/location-probe.mjs';
import { hidIdleMs, humanPresentByHid, HUMAN_HID_IDLE_MAX_MS } from '../lib/presence/hid-idle.mjs';
import { isAgentProcess } from '../lib/agents/agent-process.mjs';
import { settleModeFlip, classifyNetClass } from '../lib/network/proxy-mode-flip.mjs';
import { decidePostKickstartRecovery } from '../lib/network/post-kickstart-recovery.mjs';
import { loadFeatures, FeatureConfigError, loadProfiles, profileAliases, configPaths } from '../lib/features/index.mjs';
import { discover as discoverRepos } from '../lib/teams/discover.mjs';
import { restart as restartDaemon } from '../lib/features/daemons.mjs';
import { createRequire } from 'node:module';
import { setFeatures, setProfile, setSettings } from '../lib/features/write.mjs';
import { checkSnapshot } from '../lib/features/snapshot.cjs';
import { createReleaseWatch, notes as releaseNotes, startUpdate, updateStatus, withLiveVersion } from '../lib/install/release-check.mjs';
import {
  reclassifyTimeoutAsUnknown, debounceDbStatus,
  classifyProxyHttpFailure, isProxyRestartActionable,
} from '../lib/network/probe-result-semantics.mjs';
import {
  decideKickstart, hostOfflineFrom, isFreshProbeOutcome, KICKSTART_DEBOUNCE_MS,
} from '../lib/network/kickstart-gate.mjs';
import { probeHttpHealth, probeTcpPort, PROBE_TIMEOUT_ERROR } from '../lib/utils/service-probe.js';
import net from 'node:net';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import ProcessStateManager from './process-state-manager.js';
import { getTimeWindow, utcToLocalTime } from './timezone-utils.js';
import { fetchAndAudit } from '../lib/knowledge/structural-anchors.mjs';
import { autoConsolidationEnabled } from '../lib/knowledge/consolidation-cadence.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const PORT = parseInt(process.env.HEALTH_COORDINATOR_PORT || '3033', 10);
const TICK_MS = parseInt(process.env.HEALTH_COORDINATOR_TICK_MS || '5000', 10);
const STARTED_AT = Date.now();
const LOG_PATH = path.join(logsDir(), 'health-coordinator.log');
const RULES_PATH = path.join(REPO_ROOT, 'config', 'health-verification-rules.json');
const DOCKER_INSPECT_TIMEOUT_MS = 5_000;

// Rules whose presence is an error per Phase 33 design (D-06, D-08).
// Defense-in-depth: even if config still contains them (plan 33-06 deletes them),
// the coordinator MUST NOT process them. Per SPEC R5 (narrow heals only) and
// R7 (Docker owns container health) + D-08 (drop container-process supervision).
const FORBIDDEN_RULE_NAMES = new Set(['bind_mount_freshness', 'supervisord_status']);

// Heartbeat staleness threshold (D-10): >15s without a heartbeat → status: 'stopped'
const HEARTBEAT_STALENESS_MS = 15_000;
// Eviction window after entering 'stopped' (D-10): drop after 5 min in stopped
const EVICT_AFTER_STOPPED_MS = 5 * 60 * 1000;

// Phase 36-01: cache session_duration once at module init. timezone-utils'
// getTimeWindow() re-reads config/live-logging-config.json on EVERY call — at
// 5s tick × 24h = 17 280 reads/day. This cached value is used as a fallback
// when getTimeWindow throws AND is wired as a future hand-off for any consumer
// that needs the value without paying the per-call I/O cost. The standalone
// callers of getTimeWindow (statusline, LSL filename generation) are
// unchanged — per CLAUDE.md "Never modify working APIs for TypeScript
// compliance; fix types instead" we don't touch timezone-utils.js.
// Default: 60 min = 3 600 000 ms. Matches config/live-logging-config.json.
let LSL_SESSION_DURATION_MS = 3_600_000;
try {
  const _lslConfigPath = path.join(
    process.env.CODING_TOOLS_PATH || process.env.CODING_REPO || REPO_ROOT,
    'config',
    'live-logging-config.json'
  );
  const _lslConfig = JSON.parse(fs.readFileSync(_lslConfigPath, 'utf8'));
  if (_lslConfig?.live_logging?.session_duration) {
    LSL_SESSION_DURATION_MS = _lslConfig.live_logging.session_duration;
  }
} catch (_err) {
  // Keep default; bootstrap log not yet available at this point in module init.
}

// Test-only injection hook (RESEARCH §10, used by injection.test.sh).
// When set, the named check throws on next tick. Coordinator surfaces 'unknown',
// never 'healthy' (SPEC R6). Comma-separated list of check names.
//
// LEGACY: process.env.HEALTH_COORDINATOR_INJECT_THROW set via launchctl setenv.
// Phase 33-12 empirically falsified launchd's plist-vs-domain env precedence —
// `launchctl setenv` does NOT override plist-declared empty defaults on macOS
// Sequoia (Darwin 25.4.0). See 33-12-SUMMARY for the 3 independent reproductions.
// The env-var path is kept for backward compat / dev-time use, but production
// AC#13 testing now goes through POST /test/inject (loopback-gated).
const INJECT_THROW = (process.env.HEALTH_COORDINATOR_INJECT_THROW || '')
  .split(',').map(s => s.trim()).filter(Boolean);

// Phase 33-15: in-memory injection flags for AC#13 (replaces 33-12's plist
// propagation approach which was falsified empirically — see 33-12-SUMMARY).
// POST /test/inject sets these; POST /test/reset clears them. Loopback only.
// Keys are check kinds: 'db_health' | 'docker_health' | 'container' (alias for
// docker_health) | 'lsl' | 'services' | 'tick' | `services.${name}`.
// Values are modes: 'throw' (raise) | 'fail' (return degraded result).
const injectionFlags = new Map();

/**
 * Unified injection-flag lookup. Honors BOTH the in-memory flag map (set by
 * POST /test/inject — preferred AC#13 path) AND the legacy env var (kept for
 * backward compat / dev-time use). Either path triggers the injection.
 *
 * Returns the mode ('throw' | 'fail') if active for the kind, otherwise null.
 *
 * Kind aliases:
 *   - 'container' → 'docker_health' (SPEC R7 names .container.healthcheck;
 *     the existing INJECT_THROW kind is docker_health). A POST /test/inject
 *     with kind='container' lights up the docker_health check site as well.
 *
 * @param {string} kind - Check kind to query.
 * @returns {string|null} Mode if active, else null.
 */
function shouldInject(kind) {
  // In-memory flag wins (newer + per-process; no env propagation issues).
  const memMode = injectionFlags.get(kind);
  if (memMode) return memMode;
  // 'container' ↔ 'docker_health' alias: if either is set in memory, the
  // docker_health check site fires (and vice versa for callers querying
  // 'container' directly — though no production caller does this today).
  if (kind === 'docker_health' && injectionFlags.has('container')) {
    return injectionFlags.get('container');
  }
  if (kind === 'container' && injectionFlags.has('docker_health')) {
    return injectionFlags.get('docker_health');
  }
  // Legacy env-var path: comma-separated list of kinds, mode is always 'throw'.
  if (INJECT_THROW.includes(kind)) return 'throw';
  // Honor the alias for the env-var path too.
  if (kind === 'docker_health' && INJECT_THROW.includes('container')) return 'throw';
  if (kind === 'container' && INJECT_THROW.includes('docker_health')) return 'throw';
  return null;
}

// The log folder may not exist yet on a fresh install.
try { fs.mkdirSync(path.dirname(LOG_PATH), { recursive: true }); } catch { /* race-safe */ }
const log = createRotatingLogger({ logPath: LOG_PATH, prefix: 'HealthCoordinator' });

/**
 * In-memory canonical SoT. Single writer = this process; readers fetch via HTTP.
 *
 * Per SPEC AC #3, /health/state MUST contain top-level keys:
 *   container, services, lsl, lsl_by_project, processes, generated_at, coordinator_uptime_s
 *
 * `databases` is an additional top-level slot used by the injection test path
 * (HEALTH_COORDINATOR_INJECT_THROW=db_health → databases.status = 'unknown').
 *
 * @type {{
 *   container: { healthcheck: string, last_probe_end: string | null },
 *   services:  Array<{ name: string, status: string, last_seen: number | null }>,
 *   lsl: Record<string, {
 *     status: string,
 *     lastBeat: number,
 *     stoppedAt?: number,
 *     projectPath: string,
 *     projectName?: string,
 *     transcriptPath?: string,
 *     agent?: string,
 *     source?: string
 *   }>,
 *   lsl_by_project: Record<string, string>,
 *   processes: Array<{ name: string, pid: number | null, status: string }>,
 *   databases: { status: string },
 *   generated_at: string,
 *   coordinator_uptime_s: number
 * }}
 */
const currentState = {
  container: { healthcheck: 'unknown', last_probe_end: null },
  services: [],
  lsl: {},
  lsl_by_project: {},
  // Phase 36-01: canonical LSL time-window for the current poll tick (HHMM-HHMM,
  // e.g. '0900-1000'). Published so future consumers (LLM proxy / dashboard /
  // statusline) can drop their per-call getTimeWindow() reads in favour of a
  // single canonical source. Wave 1 is observation-only — existing consumers
  // continue local computation (see CONTEXT.md "Out of scope"). Reads 'unknown'
  // on any compute error (SPEC R6 — never substitute synthetic 'healthy').
  // Top-level sibling of `lsl` and `lsl_by_project` to avoid colliding with the
  // sid:project keys inside `lsl` (PATTERNS.md Section 1 anomaly).
  lsl_meta: { current_window: 'unknown' },
  processes: [],
  databases: { status: 'unknown' },
  files: [],
  // Observation/digest/insight pipeline freshness — drives the [📚] statusline
  // badge. Replaces the legacy `knowledgeExtraction` field that was read from
  // a per-project health file the ETM stopped writing at the Phase 33 cutover.
  // Status: 'unknown' before first probe · 'healthy' / 'stale' / 'stalled' /
  // 'unreachable' / 'disabled' after.
  knowledge_pipeline: {
    status: 'unknown',
    lastObservationAt: null,
    lastDigestAt: null,
    lastInsightAt: null,
    totals: null,
    last_probe_end: null
  },
  // Structural-anchor invariant over the knowledge graph: every knowledge row
  // must carry at least one structural edge (contains / parent-child /
  // has_insight / includes). Provenance does NOT count — capturedBy + mentions
  // are 89% of the edges and are hidden by default in the viewer, so a row
  // holding only those is connected in the data and a floating dot on screen.
  //
  // `orphans` (degree 0) and `stranded` (provenance-only) are reported
  // SEPARATELY on purpose: the viewer header shows the first, the operator
  // sees the second, and conflating them is what let ~81 visible strays hide
  // behind "orphans 14" for weeks.
  //
  // Probed on its own slow interval — it reads the whole graph (~2k entities,
  // ~28k relations), far too heavy for the 5s tick.
  // Status: 'unknown' before first probe · 'healthy' (invariant holds) ·
  // 'degraded' (violations) · 'unreachable' (obs-api did not answer).
  graph_integrity: {
    status: 'unknown',
    unanchored: null,
    orphans: null,
    stranded: null,
    by_class: null,
    // Parent-METADATA invariant — a separate question from the edge invariant
    // above, reported alongside it and (by default) not driving `status`.
    missing_parent: null,
    dangling_parent: null,
    parent_by_class: null,
    // Parent-EDGE invariant (drives status): declared parent exists, no edge from it.
    unlinked_parent: null,
    last_probe_end: null
  },
  // Phase 51 Plan 11 — sub-agent capture freshness across all four agents.
  // Reads the per-agent heartbeat files sub-agent-live-state-*.json in stateDir()
  // via lib/lsl/registry-reader.mjs (the same helper Plan 51-10's statusline
  // uses). status: 'unknown' before first probe · 'healthy' if at least one
  // live daemon has a fresh heartbeat · 'degraded' if all heartbeats are
  // stale (>90s) or missing. The set mirrors lib/lsl/adapters AGENTS: only
  // agents with a real sub-agent sweep adapter appear here.
  sub_agent_capture: {
    status: 'unknown',
    live_registrations: {
      claude: { running: 0, last_heartbeat_age_ms: null },
      opencode: { running: 0, last_heartbeat_age_ms: null },
      copilot: { running: 0, last_heartbeat_age_ms: null }
    },
    last_sweep_at: null,
    last_sweep_summary: null,
    registry_size: 0,
    copilot_lsl_incomplete_marker: true,
    last_probe_end: null
  },
  // Proxy semantic-readiness — drives the [🧠] statusline badge (Plan 34-05)
  // and the dashboard proxy-health card (Plan 34-05). semantic_ok=true only
  // after a successful POST /api/complete round-trip with content containing
  // "OK". networkMode mirrors the proxy's published value (vpn|public|unknown).
  // auto_heal_status follows D-06 cooldown FSM (wired in Plan 34-03).
  // Prompt-complexity classifier — what it has DONE, not whether it is
  // configured. Polled from the proxy's own in-process counters, which reset
  // when it restarts; that is deliberate (see the endpoint's comment), and it
  // is what makes these safe to render on a surface that refreshes on its own
  // schedule. `downgraded` only ever grows between restarts, so a stale read
  // undercounts and can never show the wrong state.
  classifier: {
    enabled: false,                      // config says on AND impl is not 'none'
    impl: 'none',                        // none | local-llm | service
    downgraded: 0,                       // turns moved to a cheaper band since proxy boot
    asked: 0,                            // turns a verdict was actually sought for
    failed: 0,                           // verdicts that errored (fail-open: band kept)
    last_poll: null,                     // ISO; null means never successfully polled
  },
  // What actually ran on hardware we own. Deliberately NOT folded into
  // `classifier` above: a turn the classifier downgraded usually still runs on
  // a metered account (off-VPN, `small` resolves to gh-copilot/haiku), and the
  // background services that DO reach a local box were never classified at all
  // because their band is fixed in config. Different sets, different counters.
  // Counted by the proxy against the provider that ANSWERED, so a failed
  // offload that fell back to a paid account is not counted as local.
  execution: {
    completions: 0,                      // successful completions since proxy boot
    local: 0,                            // of those, served by an on-device/on-prem account
    last_poll: null,                     // ISO; null means never successfully polled
  },
  proxy: {
    semantic_ok: null,                   // null until first probe; true|false after — cheap haiku/copilot probe (drives auto-heal FSM)
    last_round_trip_ms: null,            // int, last completion latency
    networkMode: 'unknown',              // 'vpn' | 'corporate' | 'public' | 'unknown'
    auto_heal_status: 'healthy',         // 'healthy'|'kickstart_pending'|'cooldown'|'host_offline'|'disabled' (Plan 34-03 transitions)
    kickstart_count: 0,                  // running counter since coordinator boot (D-14 soak gate)
    kickstart_timestamps: [],            // sliding window for D-06 cooldown FSM
    // Epoch ms of the last dispatch by ANY of the five restart paths, including
    // the ones exempt from the cooldown cap. The cap alone was satisfiable in
    // 68ms because it counts and does not measure time; this is what makes the
    // paths aware of each other. See lib/network/kickstart-gate.mjs.
    last_kickstart_dispatch_at: null,
    // The probe outcome the auto-heal FSM has already acted on. The FSM is
    // called from three places, one of them every tick, and used to count
    // invocations rather than outcomes — so a single failed probe was counted
    // as many failures as it had callers.
    last_evaluated_probe_end: null,
    consecutive_failures: 0,             // resets on success
    last_probe_end: null,                // ISO timestamp of last semantic probe completion
    reason: null,                        // last failure classification: 'http_<code>'|'timeout'|'empty_content'|'oksub_missing'|null
    // 3b multi-tier semantic-readiness — does the ACTUALLY CONFIGURED semantic
    // pipeline work, not just "is the proxy reachable on a cheap path". Probe
    // sends process: 'observation-writer' so the proxy's processOverrides logic
    // picks the same route observations would take. Informational only — does
    // NOT drive the auto-heal FSM (an Anthropic 429 on sonnet is not a proxy
    // outage; restarting wouldn't help).
    semantic_strong_ok: null,            // null until first probe; true|false after — heavy-tier probe via configured route
    semantic_strong_round_trip_ms: null,
    semantic_strong_last_probe_end: null,
    semantic_strong_reason: null,
    // Strong-probe escalation: count consecutive RECOVERABLE failures
    // (network_* / http_5xx). Unlike the cheap-probe FSM at evaluateAutoHealFSM,
    // this counter is the basis for kickstart dispatch when the cheap probe
    // is passing but the configured pipeline is broken in a way a proxy
    // restart can fix (e.g. stale HTTPS_PROXY from a launchd KeepAlive
    // restart — the 2026-05-21 9-hr observation silence root cause).
    // Resets on success or non-recoverable reason (timeout/4xx/empty/oksub).
    consecutive_strong_network_failures: 0,
    // Passthrough self-heal (2026-07-26): tracks the /v1/messages passthrough
    // path that `bin/coding` foreground claude uses (ANTHROPIC_BASE_URL=:12435)
    // — a path NEITHER probe above exercises. Counts consecutive frozen-dead-
    // proxy signatures (passthrough 502 while direct egress to Anthropic works).
    // Resets on any other outcome. See pollProxyPassthrough().
    passthrough_ok: null,                // null until first probe; true|false after
    passthrough_reason: null,            // 'frozen_proxy_502'|'http_<code>'|'network'|'genuine_outage'|null
    passthrough_last_probe_end: null,
    consecutive_passthrough_frozen: 0
  },
  // Network environment detection — single source of truth for CN/VPN/home
  // and local proxy (px/proxydetox) status. Polled every 30s.
  // Consumers: LLM proxy, statusline, dashboard.
  network: {
    location: 'unknown',                 // 'corporate' | 'vpn' | 'open' | 'unknown'
    proxy_running: false,                // true if px/proxydetox listening on 127.0.0.1:3128
    proxy_functional: false,             // true if proxy can actually reach external hosts
    internet_reachable: false,           // true if we can reach github.com (directly or via proxy)
    consecutive_functional_failures: 0,  // debounce: raw functional-probe failures in a row (hysteresis)
    last_network_change_at: null,        // epoch ms of the OS's last network-change notification
    kerberos_ticket: null,               // klist -s: true / false / null (cannot tell) — the corporate proxy's login
    class_change_at: null,               // epoch ms the location last moved between open and corporate/VPN
    class_change_heal_due: false,        // one proxydetox restart still owed to that change (proxydetox-heal-decision rule 3b)
    last_probe_end: null                 // ISO timestamp
  },
  generated_at: new Date(STARTED_AT).toISOString(),
  coordinator_uptime_s: 0
};

/**
 * Load the rules file. Schema preserved per SPEC R8.
 * @returns {object|null} Rules object, or null with logged warning if missing/malformed.
 */
function loadRules() {
  try {
    const raw = fs.readFileSync(RULES_PATH, 'utf8');
    const rules = JSON.parse(raw);
    if (!rules.rules || typeof rules.rules !== 'object') {
      log(`rules file missing top-level "rules" object`, 'ERROR');
      return null;
    }
    return rules;
  } catch (err) {
    log(`failed to load ${RULES_PATH}: ${err.message}`, 'ERROR');
    return null;
  }
}

let RULES = loadRules();

/**
 * The resolved feature set, refreshed on each tick's read.
 *
 * Cached by the resolver on mtime, so calling it per sweep costs a stat().
 * Resolves OPEN on a broken config: the coordinator's job is to report on the
 * system, and silently skipping every feature-tagged check because a YAML file
 * was briefly unreadable would turn a config typo into a monitoring blackout.
 */
/** Is session logging on for the project at this path? Fails open, like currentFeatures. */
function lslOnFor(projectPath) {
  try {
    const req = createRequire(import.meta.url);
    const id = req('../lib/teams/config.cjs').projectIdFor(projectPath);
    return loadFeatures().projects?.[id]?.lsl?.enabled !== false;
  } catch {
    return true;
  }
}

function currentFeatures() {
  try {
    const resolved = loadFeatures();
    return Object.fromEntries(
      Object.entries(resolved.features).map(([id, f]) => [id, f.enabled]),
    );
  } catch {
    return null;
  }
}

/**
 * Is a rule's feature active? `feature` is an id, or a list meaning ANY-OF —
 * qdrant backs both the knowledge base and the constraint monitor, so its check
 * must survive while either is on.
 *
 * @param {string|string[]} feature
 * @param {Record<string, boolean>|null} features null = unresolvable, fail open
 */
function ruleFeatureActive(feature, features) {
  if (!features) return true;
  const ids = Array.isArray(feature) ? feature : [feature];
  // An id this build does not know is treated as active, so a rules file from a
  // newer version cannot silently disable checks here.
  return ids.some((id) => features[id] === undefined || features[id] === true);
}


/**
 * Iterate over each enabled rule in a category. Per-rule errors are caught and
 * logged so one throwing rule cannot poison the rest of the category iteration.
 * SPEC R6: outer catch logs only — the inner check function tags its own slice
 * with 'unknown' (never 'healthy') on failure.
 *
 * @param {string} category - 'databases' | 'services' | 'processes' | 'files'
 * @param {(name: string, rule: object) => Promise<void>} fn
 */
async function forEachEnabledRule(category, fn) {
  if (!RULES?.rules?.[category]) return;
  const features = currentFeatures();
  for (const [name, rule] of Object.entries(RULES.rules[category])) {
    if (FORBIDDEN_RULE_NAMES.has(name)) {
      log(`skipping forbidden rule '${name}' (Phase 33 D-06/D-08)`, 'WARN');
      continue;
    }
    if (!rule || rule.enabled === false) continue;
    // A rule whose feature is switched off is skipped entirely — not reported
    // as failing. Checking a service the user deliberately stopped would paint
    // the dashboard and the status line red for a system that is working
    // exactly as configured, which is the single loudest way to make a
    // pared-down install look broken.
    if (rule.feature && !ruleFeatureActive(rule.feature, features)) continue;
    try {
      await fn(name, rule);
    } catch (err) {
      log(`check '${category}.${name}' threw: ${err.message}`, 'ERROR');
    }
  }
}

// PSM instance — single coordinator-owned manager (matches CONTEXT "Reusable Assets").
// PSM exposes: registerService, isProcessAlive, checkDatabaseHealth, getHealthStatus.
const psm = new ProcessStateManager({ codingRoot: REPO_ROOT });
let psmReady = false;
psm.initialize().then(() => { psmReady = true; }).catch(err => {
  log(`PSM init failed: ${err.message}`, 'ERROR');
});

/**
 * Read Docker container healthcheck status (SPEC R7). Surfaces Docker's own
 * answer verbatim. Never substitutes 'healthy' on error.
 *
 * Equivalent shell command:
 *   docker inspect coding-services --format '{{.State.Health.Status}}'
 *
 * @returns {{ healthcheck: string, last_probe_end: string | null }}
 */
function pollDockerHealth() {
  const mode = shouldInject('docker_health');
  if (mode === 'throw') {
    throw new Error('forced (shouldInject docker_health=throw)');
  }
  if (mode === 'fail') {
    return { healthcheck: 'unknown', last_probe_end: null };
  }
  try {
    const result = spawnSync('docker',
      ['inspect', 'coding-services', '--format', '{{.State.Health.Status}}'],
      { encoding: 'utf8', timeout: DOCKER_INSPECT_TIMEOUT_MS }
    );
    if (result.status !== 0) {
      // Docker daemon down or container not found / no healthcheck declared
      return { healthcheck: 'unknown', last_probe_end: null };
    }
    const healthcheck = (result.stdout || '').trim() || 'none';
    return { healthcheck, last_probe_end: new Date().toISOString() };
  } catch (err) {
    log(`docker inspect failed: ${err.message}`, 'ERROR');
    return { healthcheck: 'unknown', last_probe_end: null };
  }
}

/**
 * Apply a heartbeat / status signal to the in-memory state.
 *
 * Plan 33-02 (skeleton) accepts three discriminator kinds:
 *   - 'lsl_heartbeat'  — per-session LSL beat (D-09 + D-10)
 *   - 'service_status' — generic service heartbeat (registry filled in 33-03)
 *   - 'db_health'      — DB-health rollup
 *
 * Unknown kinds are tolerated at this stage (logged as WARN); plan 33-03 tightens
 * the schema once the full check registry lands.
 *
 * @param {{ kind: string, session_id?: string, source?: string, status?: string, payload?: any, ts?: number }} signal
 */
function ingestSignal(signal) {
  if (!signal || typeof signal !== 'object') {
    throw new Error('signal body must be an object');
  }
  if (typeof signal.kind !== 'string' || signal.kind.length === 0) {
    throw new Error('signal requires a string `kind`');
  }
  const ts = typeof signal.ts === 'number' ? signal.ts : Date.now();
  switch (signal.kind) {
    case 'lsl_heartbeat': {
      if (!signal.session_id) throw new Error('lsl_heartbeat requires session_id');
      const sid = String(signal.session_id);
      const projectPath = signal.payload?.projectPath || 'unknown';
      const projectName = path.basename(projectPath);
      const status = signal.status === 'stopped' ? 'stopped' : 'running';
      // Compound key: many ETMs can share a CLAUDE_SESSION_ID inherited from a
      // parent shell while watching different projects. Keying by sid alone
      // collapses them into one last-writer-wins entry; compound key gives
      // each (session, project) pair its own slot so all projects surface in
      // the rollup and the per-pane lookup can pick the right one.
      const key = `${sid}:${projectName}`;

      // A CLEAN STOP evicts immediately — it does NOT serve the 5-minute
      // EVICT_AFTER_STOPPED_MS window. The two ways an entry reaches 'stopped'
      // mean different things and must not share a policy:
      //
      //   • THIS path — an explicit `status: 'stopped'` signal. The ETM said
      //     goodbye from its shutdown handler, so the session is definitively
      //     over and there is nothing to wait for. Holding the entry only makes
      //     a deliberately-closed project render amber ("degraded") in the
      //     statusline for five minutes after it is gone.
      //   • refreshLslStaleness() — 'stopped' INFERRED from a missing heartbeat
      //     (crash, kill -9, machine sleep, a wedged poll loop). There the grace
      //     window is the point: a transient stall must not wipe a session that
      //     is about to resume, and `getLSLHealthStatus()` mapping stopped→down
      //     is how an ETM crash-loop is diagnosed. That path is unchanged.
      //
      // Deleting rather than marking is what makes it immediate: the rollup
      // below counts only entries that still exist, so the project disappears
      // instead of transitioning to 'degraded'.
      if (status === 'stopped') {
        delete currentState.lsl[key];
        // Recompute now rather than waiting for the next tick — otherwise
        // `lsl_by_project` still advertises the project for up to TICK_MS and
        // the statusline keeps rendering it, which is the very lag this
        // removes. Cheap and idempotent; the staleness pass it also runs is a
        // no-op for entries that are already fresh.
        refreshLslStaleness();
        break;
      }

      currentState.lsl[key] = {
        status,
        lastBeat: ts,
        // No stoppedAt here: `status` is necessarily 'running' past the
        // clean-stop guard above. refreshLslStaleness() sets stoppedAt when it
        // infers a stop from a missing heartbeat, which is the only path that
        // still needs the eviction timer.
        sessionId: sid,
        projectPath,
        projectName,
        pid: Number.isInteger(signal.payload?.pid) ? signal.payload.pid : null,
        transcriptPath: signal.payload?.transcriptPath,
        tmuxPane: signal.payload?.tmux_pane || null,
        // Real-time content-activity ts from the ETM (null until genuine growth
        // observed). The statusline uses this for 🟢 promotion instead of the
        // sparse specstory transcript mtime.
        lastContentActivityTs: signal.payload?.lastContentActivityTs ?? null,
        agent: signal.payload?.agent,
        source: signal.source
      };
      break;
    }
    case 'etm_ensure': {
      // An agent launcher has just opened a session for this project and wants
      // its ETM now, rather than whenever the 30s safety-net sweep next runs.
      //
      // Why this exists: closing a session reaps its ETM within one 5s tick,
      // while respawning is gated by ETM_SPAWN_INTERVAL_MS = 30s. Every
      // relaunch therefore spent up to half a minute with no monitor at all —
      // visible as a red [LSL] badge that was, accurately, reporting that
      // nothing was logging the session.
      //
      // The path is not trusted blindly: ensureEtmForActiveProjects() still
      // applies looksLikeProjectDir()/agenticDir qualification to `only`, so
      // this cannot conscript a monitor for an arbitrary directory.
      const projectPath = signal.payload?.projectPath;
      if (!projectPath || typeof projectPath !== 'string') {
        throw new Error('etm_ensure requires payload.projectPath');
      }
      try {
        ensureEtmForActiveProjects({ only: projectPath, force: true });
      } catch (err) {
        log(`etm_ensure(${projectPath}) threw: ${err.message}`, 'ERROR');
      }
      break;
    }
    case 'service_status': {
      // Plan 33-03 fills in the full service registry; skeleton accepts and stores
      // by source name so observability is available immediately.
      if (!signal.source) throw new Error('service_status requires source');
      const idx = currentState.services.findIndex(s => s.name === signal.source);
      const entry = {
        name: signal.source,
        status: signal.status || 'unknown',
        last_seen: ts
      };
      if (idx >= 0) currentState.services[idx] = entry;
      else currentState.services.push(entry);
      break;
    }
    case 'db_health': {
      currentState.databases = { status: signal.status || 'unknown' };
      break;
    }
    case 'verify_run': {
      // Phase 33 plan 33-04: health-verifier-cli POSTs a verify_run summary
      // signal after a one-shot verify. We surface it as a service entry so
      // the SoT records that the verifier ran and what its overall status was.
      if (!signal.source) throw new Error('verify_run requires source');
      const idx = currentState.services.findIndex(s => s.name === signal.source);
      const entry = {
        name: signal.source,
        status: signal.status || 'unknown',
        last_seen: ts,
        last_run: ts,
        violations: signal.payload?.summary?.violations
      };
      if (idx >= 0) currentState.services[idx] = entry;
      else currentState.services.push(entry);
      break;
    }
    default:
      // Tolerant: accept unknown kinds in the skeleton stage; later plans tighten.
      log(`ingestSignal: unknown kind '${signal.kind}'`, 'WARN');
  }
}

// Knowledge pipeline freshness probe. Hits obs_api's
// /api/consolidation/status to read the latest observation/digest/insight
// timestamps + totals. Replaces the [📚] indicator's legacy data source
// (per-project ETM health file that stopped being written at Phase 33).
//
// Health verdict (driven by observation freshness only — digests and insights
// run on slower async cadences and would falsely downgrade the badge if they
// gated it):
//   'healthy'      — observation written within OBS_FRESH_MS
//   'stale'        — last observation between OBS_FRESH_MS and OBS_STALL_MS
//                    (likely just idle — no active Claude session right now)
//   'stalled'      — last observation older than OBS_STALL_MS (pipeline dead)
//   'unreachable'  — obs_api unreachable / non-OK / parse error
//   'disabled'     — obs_api reachable but no rows in any table yet
const OBS_API_URL = process.env.OBS_API_URL || 'http://localhost:12436';
const OBS_FRESH_MS = 15 * 60 * 1000;     // 15 min — counts as fresh
const OBS_STALL_MS = 6 * 60 * 60 * 1000; // 6 h of ACTIVE time — considered stalled

// The stall clock counts time the user was WORKING, not wall-clock time.
//
// An idle machine and a dead pipeline look identical from the outside: no
// observations either way. Measured against wall-clock, every overnight gap
// crosses a 6h threshold, so the health line went amber every morning — and a
// line that is amber every morning is one nobody reads on the day it is right.
// That is not hypothetical either: the wall-clock version shipped on
// 2026-09-18 and cried wolf on its first night.
//
// userActiveNow() (above) is the discriminator already used to gate every
// deferrable background LLM call: coding-session freshness AND human HID
// presence. Six hours of THAT with nothing written means the pipeline is dead,
// which is exactly what the 2026-09-16 outage looked like — the user coded all
// day while nothing was recorded — and is exactly what a night is not.
let _obsStallAnchor = null;   // the lastObservationAt this clock is measured against
let _obsActiveStallMs = 0;    // active time accumulated since that observation
let _obsStallPolledAt = 0;    // previous poll, to measure real elapsed time

// obs_api auto-heal — restart when unreachable for 2+ consecutive probes (~10s).
// Simpler than the proxy FSM: no sliding window, just a consecutive-failure gate
// with a max-restart cap to avoid infinite restart loops.
const OBS_API_MAX_RESTARTS = 3;           // max restarts before cooldown
const OBS_API_COOLDOWN_MS = 10 * 60_000;  // 10 min cooldown after max restarts
let obsApiConsecutiveFailures = 0;
let obsApiRestartCount = 0;
let obsApiLastRestartAt = 0;

// ----- obs_api busy window (2026-08-09) -----
// obs_api is single-owner-rw and single-threaded: a consolidation run blocks
// its event loop, so BOTH probes below time out while it is perfectly alive.
// Idle latency is ~1ms, so a 2-3s timeout is never "a bit slow" — it means the
// loop is blocked. That produced two bad outcomes:
//   1. services[].status='stopped' → the prompt hook told the operator
//      "service obs_api stopped" when nothing had stopped (observed 2026-08-09).
//   2. knowledge_pipeline.status='unreachable' → two consecutive ticks (~4s on
//      the 2s status probe) would dispatch restart_obs_api, killing obs_api
//      MID-CONSOLIDATION. Never fired in practice (launchd runs=1), but the
//      path is live and gets likelier as the digest backlog grows.
// So: when we know heavy work is in flight, a TIMEOUT means busy, not dead.
// A refused connection still means dead — see PROBE_TIMEOUT_ERROR for why that
// distinction is reliable rather than a fudge. The window is bounded so a
// genuinely dead obs_api still heals within OBS_API_BUSY_GRACE_MS.
const OBS_API_BUSY_GRACE_MS = Number(process.env.OBS_API_BUSY_GRACE_MS) || 120_000;
// Ceiling on ONE busy episode, counted from its first signal. The grace window
// above can be re-armed by a timeout (see pollKnowledgePipeline), which is what
// lets a consolidation outlive a single grace period — but re-arming on the
// absence of an answer must not become a way to forgive a genuinely dead
// obs_api forever. Past this, timeouts stop being excused and the heal path
// gets its say. Generous because consolidations legitimately run for minutes.
const OBS_API_BUSY_MAX_MS = Number(process.env.OBS_API_BUSY_MAX_MS) || 900_000;
let obsApiBusyUntil = 0;
let obsApiBusySince = 0;

/** Mark obs_api as legitimately busy for the next grace period. */
function noteObsApiBusy(reason) {
  const now = Date.now();
  // A new episode starts only when we were not already inside one, so the
  // ceiling is measured from the first signal rather than the latest re-arm.
  if (!obsApiBusyNow()) obsApiBusySince = now;
  const until = now + OBS_API_BUSY_GRACE_MS;
  if (until > obsApiBusyUntil) {
    obsApiBusyUntil = until;
    log(`obs_api busy window opened (${reason}, ${Math.round(OBS_API_BUSY_GRACE_MS / 1000)}s)`, 'DEBUG');
  }
}

/** Whether obs_api is inside a known-busy window right now. */
function obsApiBusyNow() {
  return Date.now() < obsApiBusyUntil;
}

/** Whether the current busy episode has run past OBS_API_BUSY_MAX_MS. */
function obsApiBusyExhausted() {
  return obsApiBusySince > 0 && (Date.now() - obsApiBusySince) >= OBS_API_BUSY_MAX_MS;
}

/** Consolidation finished (obs_api answered and reported nothing in flight). */
function clearObsApiBusyEpisode() {
  obsApiBusySince = 0;
}

/**
 * Reclassify a probe result for a service that is blocked but alive.
 * Only obs_api has a busy notion today, and only a TIMEOUT qualifies —
 * ECONNREFUSED means the listening socket is gone, which is death, not load.
 */
function reclassifyBusyService(name, result) {
  if (name !== 'obs_api') return result;
  if (result.status !== 'stopped') return result;
  if (result.error !== PROBE_TIMEOUT_ERROR) return result;
  if (!obsApiBusyNow()) return result;
  return { ...result, status: 'busy' };
}

// reclassifyTimeoutAsUnknown lives in lib/network/probe-result-semantics.mjs —
// pure, and therefore testable, which this file is not (it binds ports on
// import, which is why the busy-window tests grep its source instead). It
// generalises the reading the busy window above applies to obs_api: a TIMEOUT
// is not evidence of death, for any service. Applied AFTER reclassifyBusyService
// so obs_api's more specific 'busy' still wins inside its window.

// ----- Proxy supervision constants (Phase 34 D-01 / D-02 / D-06) -----
const PROXY_URL = process.env.LLM_PROXY_URL || 'http://localhost:12435';
const PROXY_PROBE_INTERVAL_MS = 60_000;          // D-01: cheap probe every 60s
// D-02: round-trip threshold. Raised from 10s to 25s on 2026-05-20 because
// the proxy's claude-code provider falls back to the `claude` CLI subprocess
// when the direct API is rate-limited, which costs 5-12s per call. With a
// 10s budget those CLI-fallback paths intermittently tripped 'timeout'
// failures that drove an auto-heal cascade, then the kickstart momentarily
// killed the listening port and the *next* probe failed with
// 'network_fetch failed' — a classic self-inflicted feedback loop.
const PROXY_PROBE_TIMEOUT_MS = 25_000;
const PROXY_MODE_POLL_TIMEOUT_MS = 2_000;         // GET /health is fast; 2s budget
const PROXY_EGRESS_NUDGE_TIMEOUT_MS = 15_000;     // re-decision may probe a few proxy candidates (4s each)
const PROXY_KICKSTART_WINDOW_MS = 5 * 60_000;     // D-06: 5 min sliding window
const PROXY_KICKSTART_MAX = 3;                    // D-06: 3 kickstarts then cooldown
// 3b strong probe runs much less often than the cheap probe (5 min vs 60s)
// because under the per-model 429 rate-limit it falls through to the CLI path
// and burns ~14-22K cache_creation tokens PER PROBE. Combined with the
// "skip if recent real traffic" check, the synthetic probe usually doesn't
// fire at all during active sessions.
const PROXY_STRONG_PROBE_INTERVAL_MS = 5 * 60_000;       // every 5 min
// Set when an auto-heal kickstart is dispatched, cleared once recovery is
// proven. While set, each tick re-checks the FREE proof of recovery instead of
// waiting out the full strong-probe interval. See the tick-loop block below.
let _awaitingKickstartRecovery = false;
const PROXY_STRONG_PROBE_REAL_TRAFFIC_MAX_AGE_MS = 5 * 60_000; // real obs within 5 min counts as proof
// Cheap-probe real-traffic gate (2026-07-07): same principle as the strong
// probe's skip — ANY successful real LLM call through the proxy within this
// window proves /api/complete liveness better than a synthetic say-OK, at
// zero marginal cost. This is what stops the synthetic ping bursts during
// AFK windows where only background pipeline work (consolidators,
// observation-writer) is running: that work IS the liveness proof. A dead
// proxy is still detected within one gate cycle because the token-usage
// read below hits the proxy itself and fails fast when it is down, falling
// through to the synthetic probe.
const PROXY_PROBE_REAL_TRAFFIC_MAX_AGE_MS = 5 * 60_000;
// ----- Passthrough self-heal (2026-07-26) -----
// The cheap AND strong probes above both hit /api/complete (the native
// completion path). NEITHER exercises POST /v1/messages — the passthrough path
// that `bin/coding` foreground claude routes through (ANTHROPIC_BASE_URL set to
// :12435, keys unset → Max-OAuth forwarded to the proxy's /v1/messages
// passthrough). A frozen-dead-proxy env (HTTPS_PROXY=proxy.muc:8080 baked in at
// a VPN-on startup, then VPN dropped) breaks THAT path specifically → every
// foreground claude call returns `API Error: 502`, while /api/complete can
// still pass. This probe closes the blind spot with an unambiguous signature:
// passthrough returns 502 AND direct egress to Anthropic works (so the break is
// the proxy's stale routing, not a real network outage). ONLY that exact
// signature dispatches a kickstart — a no-auth passthrough that reaches
// Anthropic returns 401 (the HEALTHY signal here), quota/rate-limit return
// 4xx, and a genuine network outage fails the direct-egress check too, so none
// of those can trigger a useless restart. The kickstart re-runs
// start-llm-proxy.sh which re-probes the network and clears the stale env.
const PROXY_PASSTHROUGH_PROBE_INTERVAL_MS = 90_000;        // every 90s while active
const PROXY_PASSTHROUGH_PROBE_TIMEOUT_MS = 12_000;
const PROXY_PASSTHROUGH_ESCALATION_THRESHOLD = 2;          // 2 consecutive frozen sigs (~3min) before kickstart
const DIRECT_EGRESS_PROBE_HOST = 'https://api.anthropic.com/v1/messages';

// AFK full-suspend (restored 2026-07-10): when no session transcript is fresh
// across any project/pane, the user is AFK and no one is watching the dashboard
// — so a synthetic liveness ping has no consumer. The probe gates in the tick
// loop therefore SUPPRESS the synthetic probes ENTIRELY while AFK (gated on
// `userActiveNow()`), rather than throttling them to a 10-min/30-min floor.
// This restores the original Gate-1 contract ("returning false suppresses all
// probes for this tick") that commit 2129be37b silently downgraded to a floor.
// Probing resumes on the first fresh transcript mtime, one tick (≤TICK_MS)
// after the user returns; a proxy that died mid-AFK is detected on that tick.
// What counts as "active" — same threshold the [📚] badge uses for
// ETM-heartbeat promotion in combined-status-line.js (~line 1019).
const USER_ACTIVE_HEARTBEAT_MAX_AGE_MS = 5 * 60_000;

// Non-flapping presence window (2026-07-22): the sparse hourly-bucketed specstory
// .md mtime ages past the 5-min transcript window MID-TURN during a long agent turn,
// so codingSessionFresh() flapped false → user_active SUSPENDED → the synthetic proxy
// probe fired in bursty clusters instead of the intended steady 60s cadence. The ETM's
// lastContentActivityTs is set ONLY on OBSERVED transcript growth (message-count / file
// size increase) — never on spawn, heartbeat, or laptop wake — so it is a genuine
// "actively working right now" clock immune to the mtime lag, WITHOUT reintroducing the
// always-fresh-heartbeat bug (a40052b7a). A slightly longer window than the mtime path,
// bounded on darwin by the 10-min HID gate in userActiveNow() (no overnight burn).
const USER_ACTIVE_CONTENT_MAX_AGE_MS = 15 * 60_000;

// Physical-presence gate (2026-07-11): the transcript-mtime signal alone is not
// sufficient proof a HUMAN is here. A scheduled task, a /loop, or any background
// agent write keeps a session .jsonl fresh with nobody at the keyboard, so
// userActiveNow() returned true all night and the (correctly AFK-gated)
// consolidation + synthetic probes fired anyway (~225 consolidator-insight calls
// on 2026-07-10 overnight). macOS HID idle time is the authentic "a person
// touched this machine" clock — independent of agent/daemon activity and of the
// machine being kept awake. When a human has been idle longer than this, treat
// them as away and suppress deferrable background LLM work regardless of
// transcript churn.
// hidIdleMs / humanPresentByHid / HUMAN_HID_IDLE_MAX_MS: lib/presence/hid-idle.mjs
// (shared with the network probe cadence here and in glass).

/**
 * True when at least one tracked ETM is heartbeating fresh. The ETM
 * heartbeat fires on every tool call, permission response, and prompt-set
 * boundary the monitor sees, so it is the canonical "user/agent is here
 * right now" signal — same one the per-project lifecycle bubble and the
 * [📚] badge use. Returns false when every monitor is stopped or every
 * heartbeat is older than USER_ACTIVE_HEARTBEAT_MAX_AGE_MS.
 */
// Coding-engagement signal: at least one tracked, non-stopped session transcript
// .jsonl was written within USER_ACTIVE_HEARTBEAT_MAX_AGE_MS. The transcript is
// written by the agent CLI on real tool calls / user messages and goes stale when
// no agent is working (verified: an idle session's mtime ages out normally, it is
// NOT force-refreshed by daemons — entry.lastBeat is, which is why we key off the
// .jsonl mtime, not lastBeat). Proxy-independent (local file), so it stays valid
// even if the LLM proxy is down.
function codingSessionFresh() {
  const now = Date.now();
  for (const entry of Object.values(currentState.lsl || {})) {
    if (!entry || entry.status === 'stopped') continue;
    // (1) Non-flapping primary signal: the ETM's real content-activity clock, set
    // ONLY on observed transcript growth (NOT spawn/heartbeat/wake). A long agent
    // turn keeps this fresh even while the sparse specstory .md mtime lags past the
    // 5-min window — which is exactly what made user_active flap and the probe burst.
    // Distinct from the always-fresh entry.lastBeat (a40052b7a), so no overnight-burn
    // regression; darwin's 10-min HID gate still bounds the effective window.
    if (typeof entry.lastContentActivityTs === 'number'
      && entry.lastContentActivityTs > 0
      && (now - entry.lastContentActivityTs) < USER_ACTIVE_CONTENT_MAX_AGE_MS) {
      return true;
    }
    // (2) Fallback: the transcript file's mtime. A transcript that cannot be
    // statted — a URI handle such as opencode's "opencode://ses_...", or an ETM
    // that has not found a session yet — contributes NOTHING here. It used to
    // fall back to entry.lastBeat, but lastBeat is stamped by every heartbeat,
    // so any such monitor read as "a coding session was just written" for as
    // long as it ran: user_active stayed true all day whenever the human used
    // the machine for anything, and the observation stall clock counted those
    // hours as active work ("observations stalled (6h of active work
    // unrecorded)" on 2026-11-11 after an idle afternoon). OpenCode does not
    // need the fallback: its ETM stamps lastContentActivityTs on message-count
    // growth, which (1) above already reads.
    const tp = entry.transcriptPath;
    if (tp && !/^[a-z][a-z0-9+.-]*:\/\//i.test(tp)) {
      let mt = 0;
      try { mt = fs.statSync(tp).mtimeMs; } catch { mt = 0; }
      if (mt > 0 && (now - mt) < USER_ACTIVE_HEARTBEAT_MAX_AGE_MS) return true;
    }
  }
  return false;
}

function userActiveNow() {
  // Deferrable background LLM (consolidation trigger, synthetic proxy probes, and
  // the sub-agent sweep via state.user_active) runs only when BOTH signals hold —
  // coding engagement AND physical presence:
  //
  //   1. codingSessionFresh() — a coding agent is actually being driven (a session
  //      transcript was written within the window). Goes stale when nothing is
  //      coding, so it correctly reads "away" when the human is at the laptop doing
  //      OTHER work with no agent running (the 2026-07-15 daytime false-active bug,
  //      where physical presence alone re-enabled ~40 "say OK" probes/hour).
  //   2. humanPresentByHid() — the human used real keyboard/mouse input within
  //      HUMAN_HID_IDLE_MAX_MS. Reads "away" when the human is asleep even if an
  //      agent/loop keeps a transcript fresh (the 2026-07-14 overnight-burn bug).
  //
  // AND of the two is the only combination that suppresses BOTH failure modes while
  // staying active during genuine interactive coding. Both signals are
  // proxy-independent, so the proxy-liveness probe still fires when a human is
  // actively coding even if /api/complete just died (no circular dependency).
  const hid = humanPresentByHid(); // true | false | null
  if (hid === false) return false;                 // demonstrably away → suppress
  if (!codingSessionFresh()) return false;         // no coding activity → suppress
  // Coding is fresh AND HID is not "away". On darwin require positive presence
  // (hid === true); a transient null does not by itself authorize deferrable work.
  // Off darwin HID is unavailable (always null) → coding-freshness alone governs.
  if (process.platform === 'darwin') return hid === true;
  return true;
}

async function pollKnowledgePipeline() {
  const probeEndedAt = () => new Date().toISOString();
  let body;
  try {
    const r = await fetch(`${OBS_API_URL}/api/consolidation/status`, {
      signal: AbortSignal.timeout(2_000)
    });
    if (!r.ok) {
      currentState.knowledge_pipeline = {
        status: 'unreachable',
        reason: `HTTP ${r.status}`,
        lastObservationAt: null,
        lastDigestAt: null,
        lastInsightAt: null,
        totals: null,
        last_probe_end: probeEndedAt()
      };
      return;
    }
    body = await r.json();
  } catch (err) {
    // A timeout inside a known-busy window means the event loop is blocked by
    // consolidation, not that obs_api died — reporting 'unreachable' here is
    // what would dispatch restart_obs_api mid-run. A refused connection is
    // still death and still heals. Preserve the previous slice's data so the
    // [📚] badge doesn't blank out during a consolidation burst.
    const timedOut = err?.name === 'TimeoutError' || err?.name === 'AbortError';
    if (timedOut && obsApiBusyNow()) {
      // Re-arm. A timeout arriving while we ALREADY believe obs_api is busy is
      // itself evidence the consolidation is still running, and it is the only
      // evidence available: the two other arming signals both need obs_api to
      // answer (an inflight report) or a fresh dispatch, and a blocked event
      // loop can supply neither. Without this the window is a fixed 120s from
      // the last answer, so any consolidation outliving it fell through a gap
      // and was reported as 'unreachable' — a red [📚] badge for a pipeline
      // that was working hard. Observed 2026-09-07: window opened 05:28:47 on
      // dispatch, expired 05:30:47, obs_api could not answer again until
      // 05:41:07, and the badge showed a confirmed failure throughout.
      //
      // Bounded by OBS_API_BUSY_MAX_MS so this cannot forgive a dead obs_api
      // indefinitely; a refused connection is still death on the first probe,
      // because only timeouts reach this branch at all.
      if (!obsApiBusyExhausted()) noteObsApiBusy('probe timed out while busy');
      const prev = currentState.knowledge_pipeline || {};
      currentState.knowledge_pipeline = {
        ...prev,
        status: 'busy',
        reason: 'consolidation in flight (probe timed out)',
        last_probe_end: probeEndedAt()
      };
      return;
    }
    currentState.knowledge_pipeline = {
      status: 'unreachable',
      reason: err.message,
      lastObservationAt: null,
      lastDigestAt: null,
      lastInsightAt: null,
      totals: null,
      last_probe_end: probeEndedAt()
    };
    return;
  }

  const now = Date.now();
  const ageMs = (iso) => (iso ? now - new Date(iso).getTime() : null);
  const obsAge = ageMs(body.lastObservationAt);
  const digAge = ageMs(body.lastDigestAt);
  const insAge = ageMs(body.lastInsightAt);

  // Advance (or reset) the active-time stall clock before deciding anything.
  // A new observation resets it outright; otherwise only time the user was
  // actually working counts. Elapsed is measured between polls rather than
  // assumed to be TICK_MS, so a slow or delayed tick cannot inflate it.
  const sinceLastPoll = _obsStallPolledAt ? Math.max(0, now - _obsStallPolledAt) : 0;
  _obsStallPolledAt = now;
  if (body.lastObservationAt !== _obsStallAnchor) {
    _obsStallAnchor = body.lastObservationAt;
    _obsActiveStallMs = 0;
  } else if (currentState.user_active === true) {
    _obsActiveStallMs += sinceLastPoll;
  }

  let status;
  if (body.totalObs === 0 && body.totalDigests === 0 && body.totalInsights === 0) {
    status = 'disabled';
  } else if (obsAge === null) {
    // No observation rows yet — treat as stale, not stalled.
    status = 'stale';
  } else if (_obsActiveStallMs > OBS_STALL_MS) {
    // Six hours of the user actually working, with nothing written.
    status = 'stalled';
  } else if (obsAge > OBS_FRESH_MS) {
    // Wall-clock, deliberately: 'stale' only means "nothing recent", which is
    // what the [📚] badge wants to show. It is not an alarm, so it does not
    // need to tell idle from dead.
    status = 'stale';
  } else {
    status = 'healthy';
  }

  currentState.knowledge_pipeline = {
    status,
    lastObservationAt: body.lastObservationAt,
    lastDigestAt: body.lastDigestAt,
    lastInsightAt: body.lastInsightAt,
    obsAgeMs: obsAge,
    // Wall-clock age is for display; THIS is what the 'stalled' verdict is made
    // of, and what any consumer should quote when reporting one.
    activeStallMs: _obsActiveStallMs,
    digAgeMs: digAge,
    insAgeMs: insAge,
    totals: {
      observations: body.totalObs,
      digests: body.totalDigests,
      insights: body.totalInsights,
      undigested: body.undigested,
      pendingPast: body.pendingPast,
      pendingToday: body.pendingToday
    },
    inflight: body.inflight,
    last_probe_end: probeEndedAt()
  };
  // obs_api told us work is in flight — any timeout from here until the grace
  // period expires is that work blocking the loop, not a dead service.
  // obs_api answered, so the loop is not blocked: either it is still working
  // (re-arm) or the episode is over and the ceiling resets for the next one.
  if (body.inflight) noteObsApiBusy('inflight reported by obs_api');
  else clearObsApiBusyEpisode();
  // NOTE: this is the ONLY call site, and it sits on the probe's success path,
  // where status is never 'unreachable' — so the unreachable branch inside the
  // FSM is currently unreachable itself and obs_api auto-heal has never fired
  // (corroborated by launchd runs=1). Left as-is deliberately: wiring up the
  // failure paths would switch on a restart path that has never run in
  // production, which is a change to make on purpose, not as a side effect.
  evaluateObsApiAutoHeal();

  // Auto-trigger consolidation when undigested observations accumulate.
  // AFK-gated (2026-07-10): consolidation is deferrable background LLM work with
  // no live consumer while the operator is away — so suspend it entirely when
  // AFK (this trigger drove ~5k overnight consolidator calls). The backlog is
  // preserved and drains on the operator's return (undigested only grows), when
  // userActiveNow() flips true. Same presence authority as the proxy probes.
  const CONSOLIDATION_THRESHOLD = 5;
  const CONSOLIDATION_COOLDOWN_MS = 10 * 60_000; // 10 min between auto-triggers
  if (
    userActiveNow() &&
    body.undigested >= CONSOLIDATION_THRESHOLD &&
    !body.inflight &&
    autoConsolidationEnabled() &&
    (!pollKnowledgePipeline._lastAutoConsolidate ||
      now - pollKnowledgePipeline._lastAutoConsolidate > CONSOLIDATION_COOLDOWN_MS)
  ) {
    pollKnowledgePipeline._lastAutoConsolidate = now;
    log(`[auto-consolidation] triggering: ${body.undigested} undigested observations`);
    // We are about to hand obs_api heavy work: open the busy window BEFORE the
    // POST, so the very next 5s tick — which may well catch a blocked loop —
    // already knows why. Waiting for `inflight` to come back would be too late;
    // that read needs a responsive obs_api, which is exactly what we just lost.
    noteObsApiBusy('auto-consolidation dispatched');
    fetch(`${OBS_API_URL}/api/consolidation/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ source: 'health-coordinator-auto' }),
      signal: AbortSignal.timeout(5_000)
    }).catch(err => log(`[auto-consolidation] trigger failed: ${err.message}`));
  }

  maybeMineKbGaps(now);
  maybeGateKb(now);
  maybeRecomputeTrust(now);
  maybeSnapshotKb(now);
}

// KB snapshots (KM roadmap P6, scripts/kb-snapshot.mjs): a git tag per
// learning checkout once a week. Checked hourly; the script keeps the date
// (survives coordinator restarts). No presence gate, no LLM. The only network
// step pushes snapshot tags whose commit origin already has (no new content).
function maybeSnapshotKb(now = Date.now()) {
  if (maybeSnapshotKb._child) return;
  if (maybeSnapshotKb._checkedAt && now - maybeSnapshotKb._checkedAt < 3600_000) return;
  maybeSnapshotKb._checkedAt = now;
  const features = currentFeatures();
  if (!features || features.observations !== true) return;
  const child = spawn(process.execPath, [path.join(REPO_ROOT, 'scripts', 'kb-snapshot.mjs'), '--if-older-than-days', '7'], {
    cwd: REPO_ROOT, stdio: ['ignore', 'pipe', 'pipe'], env: process.env,
  });
  maybeSnapshotKb._child = child;
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  const done = (code) => {
    maybeSnapshotKb._child = null;
    if (!out.startsWith('skipped')) {
      const lines = out.trim().split('\n');
      const failed = lines.filter((l) => l.includes('FAILED'));
      log(`[kb-snapshot] ${lines.length - failed.length} checkout(s) tagged${failed.length ? `, ${failed.length} failed: ${failed.join('; ')}` : ''} (exit ${code})`);
    }
  };
  child.on('exit', done);
  child.on('error', (err) => { log(`[kb-snapshot] spawn failed: ${err.message}`); done(-1); });
}

// KB trust (KM roadmap P5, obs-api POST /api/kb/trust/recompute): asked
// hourly with ifOlderThanHours 20, so obs-api runs it once a day and keeps
// the date itself (survives restarts of either side). No presence gate: no
// LLM calls, a scan of ~4k entities that writes only trust that moved.
const KB_TRUST_ASK_MS = 3600_000;
function maybeRecomputeTrust(now = Date.now()) {
  if (maybeRecomputeTrust._askedAt && now - maybeRecomputeTrust._askedAt < KB_TRUST_ASK_MS) return;
  const features = currentFeatures();
  if (!features || features.observations !== true) return;
  maybeRecomputeTrust._askedAt = now;
  fetch(`${OBS_API_URL}/api/kb/trust/recompute`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ifOlderThanHours: 20 }),
    signal: AbortSignal.timeout(120_000),
  }).then(async (r) => {
    const j = await r.json().catch(() => ({}));
    if (j.skipped) return;
    log(`[kb-trust] recompute: ${j.written ?? '?'}/${j.scanned ?? '?'} written, ${j.belowFloor ?? '?'} below floor${r.ok ? '' : ` (HTTP ${r.status})`}`);
    // The OKB in the same daily beat, with the OKB feedback agents recorded
    // here (kb_feedback is machine-local; OKM cannot read it). OKM down is
    // not an error worth more than a line.
    const { readFeedback } = await import('../lib/kb/trust.mjs');
    const signals = Object.fromEntries(readFeedback({ kb: 'okb' }));
    const okm = (process.env.OKM_API_URL || 'http://localhost:8090').replace(/\/+$/, '');
    const o = await fetch(`${okm}/api/okm/trust/recompute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ signals }),
      signal: AbortSignal.timeout(120_000),
    });
    const oj = await o.json().catch(() => ({}));
    const d = oj.data ?? oj;
    log(`[kb-trust] OKB recompute: ${d.written ?? '?'}/${d.scanned ?? '?'} written, ${d.belowFloor ?? '?'} below floor${o.ok ? '' : ` (HTTP ${o.status})`}`);
  }).catch((err) => log(`[kb-trust] recompute request failed: ${err.message}`));
}

// KB gap mining (KM roadmap P3, scripts/mine-kb-gaps.mjs): once a day, at the
// first moment the user is active — the same presence gate as consolidation,
// because composing proposals is deferrable background LLM work. "Daily" is
// read from the miner's own state (lastRunAt), so a coordinator restart does
// not start a second run. Fails CLOSED on the feature config: this starts a
// process, unlike the checks above, which display.
const KB_GAPS_INTERVAL_MS = 20 * 3600_000;
function maybeMineKbGaps(now = Date.now()) {
  if (maybeMineKbGaps._child || !userActiveNow()) return;
  if (maybeMineKbGaps._checkedAt && now - maybeMineKbGaps._checkedAt < 10 * 60_000) return;
  maybeMineKbGaps._checkedAt = now;
  const features = currentFeatures();
  if (!features || features.observations !== true) return;
  let last = 0;
  try {
    const dataHome = createRequire(import.meta.url)('../lib/paths/data-home.cjs');
    const state = JSON.parse(fs.readFileSync(path.join(dataHome.varDir(), 'kb-gaps', 'state.json'), 'utf8'));
    last = Date.parse(state.lastRunAt) || 0;
  } catch { /* never ran */ }
  if (now - last < KB_GAPS_INTERVAL_MS) return;
  const logFile = path.join(logsDir(), 'kb-gaps.log');
  let fd;
  try { fd = fs.openSync(logFile, 'a'); } catch (err) { log(`[kb-gaps] cannot open ${logFile}: ${err.message}`); return; }
  log('[kb-gaps] starting the daily gap-mining run');
  const child = spawn(process.execPath, [path.join(REPO_ROOT, 'scripts', 'mine-kb-gaps.mjs')], {
    cwd: REPO_ROOT, stdio: ['ignore', fd, fd], env: process.env,
  });
  maybeMineKbGaps._child = child;
  const done = (code) => {
    maybeMineKbGaps._child = null;
    try { fs.closeSync(fd); } catch { /* closed */ }
    log(`[kb-gaps] run finished (exit ${code})`);
  };
  child.on('exit', done);
  child.on('error', (err) => { log(`[kb-gaps] spawn failed: ${err.message}`); done(-1); });
}

// KB evaluation gate (KM roadmap P4, scripts/kb-eval.mjs auto): every 15
// minutes, judge each finished wave-analysis run and large bulk accept (and
// both sets weekly); a run that costs more than 3 points of the scenario pass
// rate is reverted to held. No presence gate: it makes no LLM calls (retrieval
// without the judge). Fails CLOSED on the feature config, like the miner.
const KB_GATE_INTERVAL_MS = 15 * 60_000;
function maybeGateKb(now = Date.now()) {
  if (maybeGateKb._child) return;
  if (maybeGateKb._startedAt && now - maybeGateKb._startedAt < KB_GATE_INTERVAL_MS) return;
  const features = currentFeatures();
  if (!features || features.observations !== true) return;
  maybeGateKb._startedAt = now;
  const logFile = path.join(logsDir(), 'kb-eval.log');
  let fd;
  try { fd = fs.openSync(logFile, 'a'); } catch (err) { log(`[kb-eval] cannot open ${logFile}: ${err.message}`); return; }
  const child = spawn(process.execPath, [path.join(REPO_ROOT, 'scripts', 'kb-eval.mjs'), 'auto'], {
    cwd: REPO_ROOT, stdio: ['ignore', fd, fd], env: process.env,
  });
  maybeGateKb._child = child;
  const done = (code) => {
    maybeGateKb._child = null;
    try { fs.closeSync(fd); } catch { /* closed */ }
    if (code) log(`[kb-eval] auto run exited ${code} (see ${logFile})`);
  };
  child.on('exit', done);
  child.on('error', (err) => { log(`[kb-eval] spawn failed: ${err.message}`); done(-1); });
}

/**
 * Phase 51 Plan 11 — surface sub-agent capture state in /health/state.
 *
 * Reads the per-agent heartbeat files via lib/lsl/registry-reader.mjs
 * (Plan 51-10's defensive aggregator — same uid-check + try/catch guarantees
 * the statusline relies on). Also reads the sweep job's state file
 * (sub-agent-sweep-state.json in stateDir()) for `last_sweep_at`.
 *
 * The aggregator is purely additive — it stamps `currentState.sub_agent_capture`
 * and never throws (per registry-reader.mjs's defensive contract). On any
 * unexpected error, the block transitions to status:'unknown' with the error
 * captured in `reason`.
 *
 * status transitions:
 *   - 'healthy'  — at least one live daemon has a fresh (non-stale) heartbeat
 *   - 'degraded' — daemons are running but all heartbeats are stale (>90s)
 *                  OR the live tier is silent while sweep evidence exists
 *   - 'unknown'  — no heartbeat files exist yet (cold boot / pre-install)
 *
 * Dynamic-imports registry-reader.mjs so a stale/missing module doesn't
 * crash the coordinator at startup (defensive — coordinator MUST keep
 * running even if Phase 51's lib/lsl is in flux during a deploy).
 */
async function pollSubAgentCapture() {
  const probeEndedAt = () => new Date().toISOString();
  const daemonState = stateDir();
  const sweepStatePath = path.join(daemonState, 'sub-agent-sweep-state.json');

  let heartbeats = null;
  try {
    const mod = await import('../lib/lsl/registry-reader.mjs');
    heartbeats = mod.loadAllHeartbeats({ stateDir: daemonState });
  } catch (err) {
    log(`sub_agent_capture: registry-reader import failed: ${err.message}`, 'WARN');
    currentState.sub_agent_capture = {
      status: 'unknown',
      reason: `registry_reader_unavailable: ${err.message}`,
      live_registrations: {
        claude: { running: 0, last_heartbeat_age_ms: null },
        opencode: { running: 0, last_heartbeat_age_ms: null },
        copilot: { running: 0, last_heartbeat_age_ms: null }
      },
      last_sweep_at: null,
      last_sweep_summary: null,
      registry_size: 0,
      copilot_lsl_incomplete_marker: true,
      last_probe_end: probeEndedAt()
    };
    return;
  }

  // Aggregate per-agent block. heartbeats[agent] is either:
  //   - {} (file missing/unreadable/foreign-uid)
  //   - {...parsed, stale: false, mtime_ms} (fresh)
  //   - {...parsed, stale: true, age_ms} (stale heartbeat)
  const now = Date.now();
  const liveRegistrations = {
    claude: { running: 0, last_heartbeat_age_ms: null },
    opencode: { running: 0, last_heartbeat_age_ms: null },
    copilot: { running: 0, last_heartbeat_age_ms: null }
  };

  let anyFresh = false;
  let anyHeartbeatFile = false;
  let registrySize = 0;

  for (const agent of ['claude', 'opencode', 'copilot']) {
    const hb = heartbeats[agent] || {};
    if (Object.keys(hb).length === 0) continue; // file missing
    anyHeartbeatFile = true;

    const rows = Array.isArray(hb.registry_rows) ? hb.registry_rows : [];
    const runningRows = rows.filter((r) => r && r.status === 'running');
    liveRegistrations[agent].running = runningRows.length;
    registrySize += runningRows.length;

    if (hb.stale) {
      liveRegistrations[agent].last_heartbeat_age_ms = hb.age_ms ?? null;
    } else if (typeof hb.mtime_ms === 'number') {
      liveRegistrations[agent].last_heartbeat_age_ms = now - hb.mtime_ms;
      anyFresh = true;
    }
  }

  // Read sweep state file. Pure additive — failure here doesn't change status.
  let lastSweepAt = null;
  try {
    if (fs.existsSync(sweepStatePath)) {
      const stat = fs.statSync(sweepStatePath);
      const myUid = typeof process.getuid === 'function' ? process.getuid() : null;
      if (myUid === null || stat.uid === myUid) {
        const parsed = JSON.parse(fs.readFileSync(sweepStatePath, 'utf-8'));
        if (parsed && typeof parsed.last_run_at === 'string') {
          lastSweepAt = parsed.last_run_at;
        }
      }
    }
  } catch (err) {
    log(`sub_agent_capture: sweep state read failed: ${err.message}`, 'WARN');
  }

  // Status decision:
  //   - 'healthy' if at least one live daemon has a fresh heartbeat
  //   - 'degraded' if heartbeat files exist but all are stale OR no fresh
  //     daemon but sweep state shows the sweep tier has run recently
  //   - 'unknown' otherwise (no heartbeats AND no sweep evidence)
  let status;
  if (anyFresh) {
    status = 'healthy';
  } else if (anyHeartbeatFile || lastSweepAt) {
    status = 'degraded';
  } else {
    status = 'unknown';
  }

  currentState.sub_agent_capture = {
    status,
    live_registrations: liveRegistrations,
    last_sweep_at: lastSweepAt,
    last_sweep_summary: null,  // sweep wrapper doesn't persist a per-run summary yet (forward-compat slot)
    registry_size: registrySize,
    copilot_lsl_incomplete_marker: true,  // per CONTEXT.md — copilot tier is degraded-parity by design
    last_probe_end: probeEndedAt()
  };
}

/**
 * obs_api auto-heal FSM — restart obs_api when unreachable.
 * Called at the end of pollKnowledgePipeline.
 */
function evaluateObsApiAutoHeal() {
  const rule = RULES?.rules?.services?.obs_api;
  if (!rule || rule.auto_heal !== true) return;

  const status = currentState.knowledge_pipeline?.status;
  // 'busy' is obs_api working, not failing: freeze the counters rather than
  // counting a failure OR claiming recovery. Defensive — the only call site is
  // on the probe's success path today, so this function cannot currently
  // observe 'busy' (or 'unreachable'; see the note at the call site).
  if (status === 'busy') return;
  if (status !== 'unreachable') {
    if (obsApiConsecutiveFailures > 0) {
      log(`obs_api auto-heal -> healthy (recovered after ${obsApiConsecutiveFailures} failures, ${obsApiRestartCount} restarts)`, 'INFO');
    }
    obsApiConsecutiveFailures = 0;
    return;
  }

  obsApiConsecutiveFailures++;

  // Cooldown: too many restarts recently
  const now = Date.now();
  if (obsApiRestartCount >= OBS_API_MAX_RESTARTS && (now - obsApiLastRestartAt) < OBS_API_COOLDOWN_MS) {
    log(`obs_api auto-heal cooldown — ${obsApiRestartCount} restarts, waiting ${Math.round((OBS_API_COOLDOWN_MS - (now - obsApiLastRestartAt)) / 1000)}s`, 'WARN');
    return;
  }
  // Reset counter after cooldown window
  if (obsApiRestartCount >= OBS_API_MAX_RESTARTS && (now - obsApiLastRestartAt) >= OBS_API_COOLDOWN_MS) {
    obsApiRestartCount = 0;
  }

  // Gate: require 2+ consecutive failures (~10s) before restarting
  if (obsApiConsecutiveFailures < 2) return;

  obsApiRestartCount++;
  obsApiLastRestartAt = now;
  log(`obs_api auto-heal: dispatching restart_obs_api (consecutive_failures=${obsApiConsecutiveFailures}, restart_count=${obsApiRestartCount})`, 'INFO');
  getRemediationDispatcher()
    .then(d => d.executeAction('restart_obs_api', { reason: 'unreachable sustained' }))
    .catch(err => log(`obs_api auto-heal failed: ${err.message}`, 'ERROR'));
}

/**
 * Phase 34 R1 (D-01, D-02): tier-pinned semantic-work probe.
 * POSTs a single-token-elicit prompt every 60s; classifies the response per D-02:
 *   - HTTP 4xx/5xx                         -> reason='http_<code>',     semantic_ok=false
 *   - Network timeout (>10s)               -> reason='timeout',         semantic_ok=false
 *   - HTTP 200 missing/empty content       -> reason='empty_content',   semantic_ok=false
 *   - HTTP 200 content lacks 'OK' substring -> reason='oksub_missing',  semantic_ok=false
 *   - HTTP 200 + content contains 'OK'     -> reason=null,              semantic_ok=true
 * NEVER silently 'healthy' on error (Pattern A); always sets last_probe_end.
 */
/**
 * Read the classifier's counters off the proxy.
 *
 * Its own tiny GET rather than a field on the semantic probe, because that
 * probe deliberately does NOT run when recent real traffic already proves the
 * proxy healthy — and the counters are most interesting exactly then. Cheap
 * enough to run unconditionally: no disk, no model, no LLM call.
 *
 * Failure leaves the previous numbers and clears nothing. A proxy restart
 * resets the counters at the source, which shows up here as the figure going
 * DOWN — the one non-monotonic transition, and the one worth seeing.
 */
async function pollClassifierStats() {
  try {
    const r = await fetch(`${PROXY_URL}/api/llm/classifier/stats`, {
      signal: AbortSignal.timeout(2000),
    });
    if (!r.ok) return;
    const j = await r.json();
    currentState.classifier = {
      enabled: j.enabled === true,
      impl: String(j.impl ?? 'none'),
      downgraded: Number(j.downgraded ?? 0),
      asked: Number(j.asked ?? 0),
      failed: Number(j.failed ?? 0),
      last_poll: new Date().toISOString(),
    };
  } catch {
    // A proxy that is down is already reported by the semantic probe and the
    // service list. Reporting it a third time here would only add noise.
  }
}

/**
 * Read the proxy's local-execution counters.
 *
 * Its own GET rather than a field on the classifier's, for the same reason the
 * proxy serves them separately: the classifier can be OFF while this still has
 * something to report — a `small` band fixed in config offloads to a local box
 * without any verdict being sought — and reading them together would hide that
 * behind an `enabled: false`.
 *
 * Same failure contract as pollClassifierStats: a failed poll leaves the
 * previous numbers and clears nothing, because the counters only ever grow
 * between proxy restarts. A stale read undercounts; it cannot mislead.
 */
async function pollExecutionStats() {
  try {
    const r = await fetch(`${PROXY_URL}/api/llm/execution/stats`, {
      signal: AbortSignal.timeout(2000),
    });
    if (!r.ok) return;
    const j = await r.json();
    currentState.execution = {
      completions: Number(j.completions ?? 0),
      local: Number(j.local ?? 0),
      last_poll: new Date().toISOString(),
    };
  } catch {
    // Covered by the semantic probe and the service list; see above.
  }
}

async function pollProxySemantic() {
  try {
    const probeEndedAt = () => new Date().toISOString();
    const start = Date.now();
    // Re-entry guard (2026-07-07): stamp last_probe_end up-front so an
    // overlapping tick sees a fresh attempt and does not stack a concurrent
    // say-OK (observed as duplicate same-second probe rows in the token
    // export). Every outcome path below overwrites it with the real end time.
    currentState.proxy.last_probe_end = probeEndedAt();
    const probeBody = {
      process: 'health-coordinator',
      messages: [{ role: 'user', content: 'say OK' }],
      provider: 'copilot',
      tier: 'haiku',
      maxTokens: 5
    };
    const prevSemantic = currentState.proxy.semantic_ok;
    let r;
    try {
      r = await fetch(`${PROXY_URL}/api/complete`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(probeBody),
        signal: AbortSignal.timeout(PROXY_PROBE_TIMEOUT_MS)
      });
    } catch (err) {
      const elapsed = Date.now() - start;
      const reason = (err && (err.name === 'TimeoutError' || /aborted|timeout/i.test(err.message)))
        ? 'timeout' : `network_${err.message || 'error'}`;
      currentState.proxy.semantic_ok = false;
      currentState.proxy.last_round_trip_ms = elapsed;
      currentState.proxy.reason = reason;
      currentState.proxy.last_probe_end = probeEndedAt();
      if (prevSemantic !== false) log(`proxy semantic_ok flip -> false (${reason})`, 'INFO');
      return;
    }
    const elapsed = Date.now() - start;
    currentState.proxy.last_round_trip_ms = elapsed;
    currentState.proxy.last_probe_end = probeEndedAt();
    if (!r.ok) {
      currentState.proxy.semantic_ok = false;
      currentState.proxy.reason = await classifyProxyErrorBody(r);
      if (prevSemantic !== false) log(`proxy semantic_ok flip -> false (${currentState.proxy.reason})`, 'INFO');
      return;
    }
    let body;
    try { body = await r.json(); }
    catch (err) {
      currentState.proxy.semantic_ok = false;
      currentState.proxy.reason = 'empty_content';
      if (prevSemantic !== false) log(`proxy semantic_ok flip -> false (empty_content/json-parse: ${err.message})`, 'INFO');
      return;
    }
    // D-02: extract content. Shape per copilot proxy: { choices: [ { message: { content: '...' } } ] } OR { content: '...' } OR { text: '...' }
    const content = (body?.choices?.[0]?.message?.content)
      ?? body?.content ?? body?.text ?? '';
    if (!content || typeof content !== 'string') {
      currentState.proxy.semantic_ok = false;
      currentState.proxy.reason = 'empty_content';
      if (prevSemantic !== false) log(`proxy semantic_ok flip -> false (empty_content)`, 'INFO');
      return;
    }
    if (!/ok/i.test(content)) {
      currentState.proxy.semantic_ok = false;
      currentState.proxy.reason = 'oksub_missing';
      if (prevSemantic !== false) log(`proxy semantic_ok flip -> false (oksub_missing — got: ${String(content).slice(0, 80)})`, 'INFO');
      return;
    }
    // Success.
    currentState.proxy.semantic_ok = true;
    currentState.proxy.reason = null;
    if (prevSemantic !== true) {
      log(`proxy semantic_ok flip -> true (${elapsed}ms) — triggering immediate strong probe`, 'INFO');
      // Don't wait for the 5-min strong probe cycle — verify full pipeline now.
      setImmediate(() => pollProxySemanticStrong());
    }
    log(`proxy semantic probe ok (${elapsed}ms)`, 'DEBUG');
  } finally {
    // Phase 34 D-06: every probe outcome flows through the FSM exactly once.
    // Wrapping in try/finally guarantees this for all return paths AND any
    // unexpected throw — semantic_ok is updated upstream of the FSM, so the
    // FSM always sees the latest decision.
    evaluateAutoHealFSM();
  }
}

/**
 * 3b multi-tier strong probe — does the *actually configured* semantic pipeline
 * still work, not just "is the proxy reachable on a cheap path"?
 *
 * Sends process: 'observation-writer' so the proxy's processOverrides logic
 * routes the call through the SAME provider/model observation-writer would
 * use. That makes "is observation-writer effectively healthy?" the question
 * the brain badge answers, instead of the previous "is copilot/haiku
 * reachable" (which is true even when sonnet is being 429'd, leaving the
 * brain badge green while semantic work is silently broken).
 *
 * Important: this probe is INFORMATIONAL ONLY. It does NOT drive the
 * auto-heal FSM. An Anthropic 429 on sonnet is not a proxy outage — the
 * proxy is doing its job — and restarting it wouldn't help.
 *
 * Timeout 30s: CLI fallback for rate-limited sonnet runs ~14s; the cap
 * has to clear the slowest configured route by a comfortable margin or the
 * brain will flap amber every probe cycle.
 */
/**
 * Query the LLM proxy for the most recent observation-writer call timestamp.
 * Returns the age in ms since that call, or null when no row exists or the
 * call fails. Used as the "real-traffic" gate that decides whether to fire
 * the synthetic strong probe (which costs ~14-22K tokens on the CLI fallback
 * path) or skip it because real traffic has already proven the pipeline works.
 *
 * Short timeout (3s) because the proxy's token-usage endpoints are sub-10ms
 * SQL reads — anything slower is a sign of trouble and we should fail open
 * and fall through to the synthetic probe.
 */
async function fetchLastObservationWriterCallAge() {
  try {
    // limit=10 gives us headroom to skip over our own recent probe calls
    // (which also appear in the proxy's token-usage DB as observation-writer
    // rows with the same routing). A real call has output_tokens >> 4; the
    // probe always emits "OK" → 4 tokens. Threshold of 10 cleanly separates.
    const res = await fetch(
      `${PROXY_URL}/api/token-usage/recent?process=observation-writer&limit=10`,
      { signal: AbortSignal.timeout(3000) },
    );
    if (!res.ok) return null;
    const body = await res.json();
    const rows = body?.data || [];
    // Find the most recent row that looks like a REAL call (substantial
    // output, ruling out the probe's 4-token "OK"). Without this filter the
    // probe would self-attest and never fire again — a worse failure mode
    // than burning tokens.
    const row = rows.find(r =>
      Number(r.output_tokens) > 10 &&
      r.timestamp && (r.prompt_preview || '').toLowerCase() !== 'say ok'
    );
    if (!row?.timestamp) return null;
    const t = new Date(row.timestamp).getTime();
    if (!Number.isFinite(t)) return null;
    return Date.now() - t;
  } catch (err) {
    // Re-throw so the caller can distinguish "proxy unreachable" from
    // "proxy says no observation-writer calls".
    throw err;
  }
}

/**
 * Query the LLM proxy for the most recent real (non-probe) LLM call from ANY
 * process — the cheap-probe counterpart of fetchLastObservationWriterCallAge.
 * Returns the age in ms since that call, or null when no qualifying row
 * exists. Throws when the proxy is unreachable so the caller falls through
 * to the synthetic probe (which will then fail fast and drive the FSM).
 */
async function fetchLastRealProxyCallAge() {
  const res = await fetch(
    `${PROXY_URL}/api/token-usage/recent?limit=20`,
    { signal: AbortSignal.timeout(3000) },
  );
  if (!res.ok) return null;
  const body = await res.json();
  const rows = body?.data || [];
  // A qualifying row is any successful call that is not one of our own
  // synthetic say-OK probes (cheap probe logs as health-coordinator, strong
  // probe as observation-writer — both carry the 'say OK' preview).
  const row = rows.find(r =>
    r.timestamp &&
    Number(r.output_tokens) > 0 &&
    (r.prompt_preview || '').toLowerCase() !== 'say ok'
  );
  if (!row?.timestamp) return null;
  const t = new Date(row.timestamp).getTime();
  if (!Number.isFinite(t)) return null;
  return Date.now() - t;
}

async function pollProxySemanticStrong() {
  const probeEndedAt = () => new Date().toISOString();
  const start = Date.now();
  // Set last_probe_end up-front so the scheduler's _strongAge check sees a
  // recent "attempt" and doesn't stack concurrent probes while this one is
  // in flight (the CLI fallback path can take 14s+, which is longer than
  // multiple tick cycles). The timestamp is overwritten at completion with
  // the real end time.
  currentState.proxy.semantic_strong_last_probe_end = probeEndedAt();
  const probeBody = {
    process: 'observation-writer',     // route through the configured pipeline
    messages: [{ role: 'user', content: 'say OK' }],
    maxTokens: 5
  };
  const prev = currentState.proxy.semantic_strong_ok;
  try {
    let r;
    try {
      r = await fetch(`${PROXY_URL}/api/complete`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(probeBody),
        signal: AbortSignal.timeout(30_000)
      });
    } catch (err) {
      const elapsed = Date.now() - start;
      const reason = (err && (err.name === 'TimeoutError' || /aborted|timeout/i.test(err.message)))
        ? 'timeout' : `network_${err.message || 'error'}`;
      currentState.proxy.semantic_strong_ok = false;
      currentState.proxy.semantic_strong_round_trip_ms = elapsed;
      currentState.proxy.semantic_strong_reason = reason;
      currentState.proxy.semantic_strong_last_probe_end = probeEndedAt();
      if (prev !== false) log(`proxy semantic_strong_ok flip -> false (${reason})`, 'INFO');
      return;
    }
    const elapsed = Date.now() - start;
    currentState.proxy.semantic_strong_round_trip_ms = elapsed;
    currentState.proxy.semantic_strong_last_probe_end = probeEndedAt();
    if (!r.ok) {
      currentState.proxy.semantic_strong_ok = false;
      currentState.proxy.semantic_strong_reason = await classifyProxyErrorBody(r);
      if (prev !== false) log(`proxy semantic_strong_ok flip -> false (${currentState.proxy.semantic_strong_reason})`, 'INFO');
      return;
    }
    let body;
    try { body = await r.json(); }
    catch (err) {
      currentState.proxy.semantic_strong_ok = false;
      currentState.proxy.semantic_strong_reason = 'empty_content';
      if (prev !== false) log(`proxy semantic_strong_ok flip -> false (empty_content/json-parse: ${err.message})`, 'INFO');
      return;
    }
    const content = (body?.choices?.[0]?.message?.content) ?? body?.content ?? body?.text ?? '';
    if (!content || typeof content !== 'string') {
      currentState.proxy.semantic_strong_ok = false;
      currentState.proxy.semantic_strong_reason = 'empty_content';
      if (prev !== false) log(`proxy semantic_strong_ok flip -> false (empty_content)`, 'INFO');
      return;
    }
    if (!/ok/i.test(content)) {
      currentState.proxy.semantic_strong_ok = false;
      currentState.proxy.semantic_strong_reason = 'oksub_missing';
      if (prev !== false) log(`proxy semantic_strong_ok flip -> false (oksub_missing — got: ${String(content).slice(0, 80)})`, 'INFO');
      return;
    }
    currentState.proxy.semantic_strong_ok = true;
    currentState.proxy.semantic_strong_reason = null;
    if (prev !== true) log(`proxy semantic_strong_ok flip -> true (${elapsed}ms)`, 'INFO');
  } finally {
    // Escalation gate — runs on every probe outcome (success, failure, throw).
    // Lets the cheap-probe FSM stay informational while still recovering from
    // failure modes a proxy restart actually fixes (the 2026-05-21 stale-env
    // scenario where copilot/haiku probe passed but observation-writer's
    // claude-code path returned 'fetch failed' in 3-7ms for 9+ hours).
    evaluateStrongProbeEscalation();
  }
}

/**
 * I/O half of classifyProxyHttpFailure: read the failed response's body, then
 * let the pure classifier say what it is evidence of.
 *
 * Only 500s are read at all — every other status is already fully described by
 * its code, and a body read on a 404 would be cost for nothing. The read is one
 * small json() on a path that has already failed; an unparseable body arrives
 * at the classifier as null and falls back to the plain http_<code>.
 *
 * @param {Response} r  a non-ok fetch Response
 * @returns {Promise<string>} CONFIG_ERROR | 'http_<code>'
 */
async function classifyProxyErrorBody(r) {
  if (r.status !== 500) return classifyProxyHttpFailure(r.status, null);
  let body = null;
  try {
    body = await r.clone().json();
  } catch {
    // Not JSON, or already consumed. The classifier treats null as "unknown 500".
  }
  return classifyProxyHttpFailure(r.status, body);
}

// Recoverable-reason classifier shared between counter update + escalation.
// network_*: DNS/fetch/socket failure — usually fixed by re-resolving env on
//   restart. http_5xx: upstream/proxy temporary error — restart can clear
//   stuck connections. NOT included: 'timeout' (probably slow LLM, restart
//   won't help), 'empty_content'/'oksub_missing' (LLM scaffold problem),
//   'http_4xx' (rate limit / auth — upstream, restart won't help).
function isStrongProbeReasonRecoverable(reason) {
  if (!reason) return false;
  // The one 5xx a restart cannot fix. Checked BEFORE the 5xx rule below, which
  // matches http_500 and would otherwise swallow it.
  if (!isProxyRestartActionable(reason)) return false;
  if (reason.startsWith('network_')) return true;
  if (/^http_5\d\d$/.test(reason)) return true;
  return false;
}

/**
 * The ONE way the proxy gets restarted. Five callers, one gate.
 *
 * Before this, each path open-coded the sliding window and then dispatched.
 * They shared a COUNT cap (3 per 5 minutes) and nothing else — no path could
 * see that another had just fired. On 2026-08-31 three of them dispatched off
 * one failure inside 68ms, exhausting the whole window before the first
 * restart had finished, and a fourth kickstart then errored because the
 * service was still coming up. A cap that counts but does not measure time is
 * satisfiable instantly; the debounce in decideKickstart is what makes "3 in 5
 * minutes" mean what it reads like.
 *
 * `countsTowardCap: false` preserves the networkMode-flip exemption: that one
 * is a user action (the network changed), not a response to a proxy failure,
 * so it must not consume the failure budget. It is still debounced — see the
 * module comment.
 *
 * Bookkeeping is done HERE, before the async dispatch, so two synchronous
 * callers in the same tick cannot both pass the gate while the first is still
 * awaiting a dispatcher.
 *
 * @param {object} o
 * @param {string} o.reason      passed to the remediation action
 * @param {string} o.logPrefix   identifies the calling path in the log
 * @param {string} [o.detail]    extra context for the dispatch log line
 * @param {boolean} [o.countsTowardCap]
 * @returns {boolean} whether a dispatch was made
 */
let _offlineHoldLogged = false;
function dispatchProxyKickstart({ reason, logPrefix, detail = '', countsTowardCap = true }) {
  const now = Date.now();
  const decision = decideKickstart({
    now,
    timestamps: currentState.proxy.kickstart_timestamps,
    lastDispatchAt: currentState.proxy.last_kickstart_dispatch_at,
    countsTowardCap,
    // On every network, CN and VPN included: restarting the LLM proxy changes
    // neither path the internet probe takes (kickstart-gate.mjs hostOfflineFrom).
    hostOffline: hostOfflineFrom(currentState.network),
  });
  currentState.proxy.kickstart_timestamps = decision.recent;

  if (!decision.allowed) {
    if (decision.reason === 'offline') {
      // Logged once per outage; the next allowed dispatch re-arms it.
      if (!_offlineHoldLogged) {
        _offlineHoldLogged = true;
        log(`${logPrefix}: NOT restarting the proxy — this machine has no internet, direct or through `
          + 'the proxy, and a restarted proxy comes up into the same dead network. If it persists '
          + 'after a wake from sleep: Wi-Fi off/on; failing that, a reboot.', 'WARN');
      }
      currentState.proxy.auto_heal_status = 'host_offline';
    } else if (decision.reason === 'debounced') {
      // INFO, not WARN: this is the gate working. The proxy was restarted
      // seconds ago and whatever this path saw, it saw through that restart.
      log(`${logPrefix}: suppressed — a kickstart was dispatched ${Math.round((now - currentState.proxy.last_kickstart_dispatch_at) / 1000)}s ago `
        + `(debounce ${KICKSTART_DEBOUNCE_MS / 1000}s, ${Math.ceil(decision.waitMs / 1000)}s remaining)`, 'INFO');
    } else {
      currentState.proxy.auto_heal_status = 'cooldown';
      log(`${logPrefix}: suppressed — ${decision.recent.length} kickstarts in the last `
        + `${Math.round(decision.waitMs / 1000)}s window did not fix it; a restart is not the remedy here`, 'WARN');
    }
    return false;
  }

  _offlineHoldLogged = false;
  currentState.proxy.last_kickstart_dispatch_at = now;
  if (countsTowardCap) {
    currentState.proxy.kickstart_timestamps.push(now);
    currentState.proxy.kickstart_count += 1;
  }
  log(`${logPrefix}: dispatching restart_llm_cli_proxy (${detail}${detail ? ', ' : ''}kickstart_count=${currentState.proxy.kickstart_count})`, 'INFO');
  _awaitingKickstartRecovery = true;
  getRemediationDispatcher()
    .then(d => d.executeAction('restart_llm_cli_proxy', { reason }))
    .catch(err => log(`${logPrefix} kickstart failed: ${err.message}`, 'ERROR'));
  return true;
}

/**
 * Ask the LLM proxy to re-decide its egress NOW — re-read this coordinator's
 * network verdict and re-pin (or drop) its upstream proxy — instead of waiting
 * out its 30s recheck. This is how a network switch reaches the proxy without
 * a restart: no request is dropped and :12435 never stops listening.
 *
 * Fire-and-forget at the call sites; the result is only logged. A failure
 * (proxy down, or an old build without the endpoint → 404) is harmless:
 * evaluateProxyStaleness() escalates to a restart if the mismatch persists.
 *
 * @param {string} why  logged with the outcome
 * @param {{reset?: boolean}} [opts]  reset: also drop the proxy's pooled
 *   connections to its egress proxy (after proxydetox was restarted under the
 *   same URL)
 * @returns {Promise<boolean>} whether the proxy accepted the nudge (with
 *   reset: whether it confirmed the connections were dropped)
 */
async function nudgeProxyEgress(why, { reset = false } = {}) {
  try {
    const r = await fetch(`${PROXY_URL}/api/egress/reevaluate${reset ? '?reset=1' : ''}`, {
      method: 'POST',
      signal: AbortSignal.timeout(PROXY_EGRESS_NUDGE_TIMEOUT_MS),
    });
    if (!r.ok) {
      log(`proxy egress nudge (${why}): HTTP ${r.status}`, 'WARN');
      return false;
    }
    const body = await r.json().catch(() => ({}));
    log(`proxy egress nudge (${why}): networkMode=${body.networkMode || '?'} `
      + `egress=${body.egress?.proxy || 'direct'}${reset ? ` reset=${body.reset ?? 'unsupported'}` : ''}`, 'INFO');
    // With reset, only a build that says it dropped its pooled connections
    // counts: an older one answers 200 but keeps the stale sockets.
    if (reset) return body.reset === 'rebuilt' || body.reset === 'direct';
    return true;
  } catch (err) {
    log(`proxy egress nudge (${why}) failed: ${err.message}`, 'WARN');
    return false;
  }
}

// Strong-probe escalation FSM — runs once per pollProxySemanticStrong outcome
// (via try/finally in the caller). Bridges the gap between the cheap-probe
// auto-heal FSM (which can miss stale-env / pipeline-only outages because
// the cheap probe goes via copilot+haiku) and a dispatch action that
// actually fixes them. Threshold of 2 consecutive failures keeps a single
// flaky probe from triggering a restart.
const STRONG_PROBE_ESCALATION_THRESHOLD = 2;
function evaluateStrongProbeEscalation() {
  // Same kill-switch as the cheap-probe FSM (D-07).
  const rule = RULES?.rules?.services?.llm_cli_proxy;
  if (!rule || rule.auto_heal !== true) return;

  // Reset on success.
  if (currentState.proxy.semantic_strong_ok === true) {
    if (currentState.proxy.consecutive_strong_network_failures > 0) {
      log(`proxy strong-probe network-failure counter reset (was ${currentState.proxy.consecutive_strong_network_failures})`, 'INFO');
    }
    currentState.proxy.consecutive_strong_network_failures = 0;
    return;
  }

  // Reset on non-recoverable failure — those mean restart wouldn't help.
  const reason = currentState.proxy.semantic_strong_reason || '';
  if (!isStrongProbeReasonRecoverable(reason)) {
    if (currentState.proxy.consecutive_strong_network_failures > 0) {
      log(`proxy strong-probe failed with non-recoverable reason '${reason}' — counter reset (was ${currentState.proxy.consecutive_strong_network_failures})`, 'INFO');
    }
    currentState.proxy.consecutive_strong_network_failures = 0;
    return;
  }

  // Recoverable failure — increment counter.
  currentState.proxy.consecutive_strong_network_failures += 1;
  const count = currentState.proxy.consecutive_strong_network_failures;
  if (count < STRONG_PROBE_ESCALATION_THRESHOLD) {
    log(`proxy strong-probe recoverable failure ${count}/${STRONG_PROBE_ESCALATION_THRESHOLD} (reason='${reason}') — not yet escalating`, 'INFO');
    return;
  }

  // Threshold reached. Reset the counter whether or not the gate lets this
  // through: firing on every subsequent probe within the same outage is what
  // the cooldown window exists to govern, and a suppressed attempt is still an
  // attempt made.
  currentState.proxy.consecutive_strong_network_failures = 0;
  dispatchProxyKickstart({
    reason: `strong-probe ${reason}`,
    logPrefix: 'proxy strong-probe escalation',
    detail: `consecutive_strong_failures=${count}, reason='${reason}'`,
  });
}

/**
 * Direct-egress reachability from the coordinator itself. A plain fetch from
 * this process goes DIRECT — undici does not honour *_PROXY env by default — so
 * this tests raw internet reachability, independent of the proxy's (possibly
 * stale) routing. Any HTTP response (401/405) proves reachability; only a
 * connect/DNS/TLS failure or timeout throws → false.
 */
async function directEgressReachable() {
  try {
    await fetch(DIRECT_EGRESS_PROBE_HOST, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
      signal: AbortSignal.timeout(6000),
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Passthrough self-heal probe (2026-07-26). POSTs an UNAUTHENTICATED request to
 * the proxy's /v1/messages passthrough — the exact path `bin/coding` foreground
 * claude uses — and detects the frozen-dead-proxy signature: HTTP 502 from the
 * passthrough WHILE direct egress to Anthropic works. That signature ONLY arises
 * when the running proxy has a stale HTTPS_PROXY baked into its env (started on
 * VPN, then VPN dropped) — a break NO /api/complete probe catches. On
 * PROXY_PASSTHROUGH_ESCALATION_THRESHOLD consecutive signatures it dispatches
 * restart_llm_cli_proxy (kickstart re-runs start-llm-proxy.sh → re-probes the
 * network → clears the stale env). EVERY other outcome resets the counter:
 *   - 401 (healthy no-auth reject) / any 2xx / other 4xx  → passthrough forwards
 *   - network error (proxy port down)  → cheap-probe FSM's domain, defer
 *   - 502 while direct egress ALSO down → genuine outage a restart can't fix
 * Shares the kickstart cooldown window with the other proxy-restart paths.
 */
async function pollProxyPassthrough() {
  const probeEndedAt = () => new Date().toISOString();
  currentState.proxy.passthrough_last_probe_end = probeEndedAt();
  const prev = currentState.proxy.passthrough_ok;
  let status = null;
  try {
    const r = await fetch(`${PROXY_URL}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      // No Authorization header on purpose: a healthy proxy that reaches
      // Anthropic returns 401 (auth rejected AT the upstream); a frozen-dead-
      // proxy returns 502 (its own fetch to the upstream fails before auth is
      // ever evaluated). That is the whole discriminator.
      body: JSON.stringify({ model: 'claude-opus-4-8', max_tokens: 1, messages: [{ role: 'user', content: 'ping' }] }),
      signal: AbortSignal.timeout(PROXY_PASSTHROUGH_PROBE_TIMEOUT_MS),
    });
    status = r.status;
  } catch (err) {
    // Proxy not listening / connection refused — the cheap-probe FSM restarts a
    // dead port; this is not our signature. Reset and defer.
    currentState.proxy.passthrough_ok = false;
    currentState.proxy.passthrough_reason = 'network';
    currentState.proxy.passthrough_last_probe_end = probeEndedAt();
    if (currentState.proxy.consecutive_passthrough_frozen > 0) {
      log(`proxy passthrough counter reset (proxy unreachable: ${err.message}) — deferring to cheap-probe FSM`, 'INFO');
    }
    currentState.proxy.consecutive_passthrough_frozen = 0;
    return;
  }
  currentState.proxy.passthrough_last_probe_end = probeEndedAt();

  if (status !== 502) {
    currentState.proxy.passthrough_ok = true;
    currentState.proxy.passthrough_reason = null;
    if (currentState.proxy.consecutive_passthrough_frozen > 0) {
      log(`proxy passthrough recovered (status=${status}) — frozen counter reset`, 'INFO');
    }
    currentState.proxy.consecutive_passthrough_frozen = 0;
    if (prev !== true) log(`proxy passthrough_ok flip -> true (status=${status})`, 'DEBUG');
    return;
  }

  // 502 from the passthrough — disambiguate stale-env vs genuine outage.
  const directOk = await directEgressReachable();
  currentState.proxy.passthrough_ok = false;
  if (!directOk) {
    currentState.proxy.passthrough_reason = 'genuine_outage';
    if (currentState.proxy.consecutive_passthrough_frozen > 0) {
      log(`proxy passthrough 502 but direct egress ALSO down — genuine outage, not stale env; counter reset`, 'INFO');
    }
    currentState.proxy.consecutive_passthrough_frozen = 0;
    return;
  }

  // 502 passthrough + direct egress OK = frozen-dead-proxy signature.
  currentState.proxy.passthrough_reason = 'frozen_proxy_502';
  currentState.proxy.consecutive_passthrough_frozen += 1;
  const count = currentState.proxy.consecutive_passthrough_frozen;
  if (prev !== false) log(`proxy passthrough_ok flip -> false (frozen_proxy_502: 502 while direct egress works)`, 'WARN');
  evaluatePassthroughEscalation(count);
}

// Escalation for the passthrough self-heal — mirrors evaluateStrongProbeEscalation
// but keyed on the frozen-dead-proxy signature. Shares the kickstart cooldown
// window + counter so ALL proxy-restart paths obey the same 3-in-5-min cap.
function evaluatePassthroughEscalation(count) {
  const rule = RULES?.rules?.services?.llm_cli_proxy;
  if (!rule || rule.auto_heal !== true) return;
  if (count < PROXY_PASSTHROUGH_ESCALATION_THRESHOLD) {
    log(`proxy passthrough frozen-signature ${count}/${PROXY_PASSTHROUGH_ESCALATION_THRESHOLD} — not yet escalating`, 'INFO');
    return;
  }
  currentState.proxy.consecutive_passthrough_frozen = 0;
  dispatchProxyKickstart({
    reason: 'passthrough frozen_proxy_502',
    logPrefix: 'proxy passthrough escalation',
    detail: `frozen-dead-proxy signature x${count}`,
  });
}

/**
 * Phase 34 D-06: auto-heal cooldown finite state machine.
 * States: 'healthy' | 'kickstart_pending' | 'cooldown' | 'disabled'.
 * Transitions:
 *   - rule.auto_heal !== true               -> 'disabled' (kill-switch via D-07)
 *   - probe success                          -> 'healthy', reset consecutive_failures
 *   - kickstart_timestamps.length >= 3 in 5 min -> 'cooldown' (suppress kickstart, log WARN)
 *   - sustained failure >= 60s + within window -> dispatch restart_llm_cli_proxy via /health/remediate
 * Called at the END of pollProxySemantic (success AND failure paths).
 */
function evaluateAutoHealFSM() {
  // D-07 kill-switch: rule.auto_heal=false short-circuits all of this.
  const rule = RULES?.rules?.services?.llm_cli_proxy;
  if (!rule || rule.auto_heal !== true) {
    if (currentState.proxy.auto_heal_status !== 'disabled') {
      log(`proxy auto_heal disabled by config rule (auto_heal=${rule?.auto_heal})`, 'INFO');
    }
    currentState.proxy.auto_heal_status = 'disabled';
    return;
  }

  // Reset on probe success.
  if (currentState.proxy.semantic_ok === true) {
    if (currentState.proxy.consecutive_failures > 0 || currentState.proxy.auto_heal_status !== 'healthy') {
      log(`proxy auto_heal -> healthy (recovered after ${currentState.proxy.consecutive_failures} consecutive failures)`, 'INFO');
    }
    currentState.proxy.consecutive_failures = 0;
    currentState.proxy.auto_heal_status = 'healthy';
    return;
  }

  // Failure path — but only ONCE per probe outcome.
  //
  // This function is called from three places: the end of pollProxySemantic,
  // the real-traffic shortcut, and every /health/refresh tick. The tick call
  // carried a comment claiming it was "safe here: the failure path only
  // increments consecutive_failures when semantic_ok stayed false" — there was
  // no edge detection behind that claim. Every call while semantic_ok was
  // false incremented the counter and, past the 60s sustained gate below,
  // dispatched. That is two of the three restarts in the 68ms cascade of
  // 2026-08-31: one probe result, counted once per caller.
  //
  // last_probe_end identifies the outcome (every probe path stamps it), so a
  // caller arriving with a stamp already acted on is re-reading a conclusion,
  // not observing a second failure. It still falls through the disabled and
  // success branches above, which is what the /health/refresh call is for —
  // the kill-switch stays visible within one tick.
  if (!isFreshProbeOutcome(currentState.proxy.last_evaluated_probe_end, currentState.proxy.last_probe_end)) {
    return;
  }
  currentState.proxy.last_evaluated_probe_end = currentState.proxy.last_probe_end;

  // Slide the kickstart window.
  const now = Date.now();
  currentState.proxy.kickstart_timestamps = currentState.proxy.kickstart_timestamps
    .filter(ts => (now - ts) < PROXY_KICKSTART_WINDOW_MS);

  // Already at the cap? Stay in cooldown until the window slides clear AND a probe succeeds.
  if (currentState.proxy.kickstart_timestamps.length >= PROXY_KICKSTART_MAX) {
    if (currentState.proxy.auto_heal_status !== 'cooldown') {
      log(`proxy auto-heal cooldown engaged — ${currentState.proxy.kickstart_timestamps.length} kickstarts in last ${PROXY_KICKSTART_WINDOW_MS/1000}s`, 'WARN');
    } else {
      log(`proxy still in cooldown — kickstarts in window: ${currentState.proxy.kickstart_timestamps.length}`, 'WARN');
    }
    currentState.proxy.auto_heal_status = 'cooldown';
    return;
  }

  // Increment consecutive_failures EARLY so the dispatch gate sees the right count.
  currentState.proxy.consecutive_failures += 1;

  // Sustained-failure gate per Requirement 4: only kickstart after >=60s of failures.
  // Probe interval is PROXY_PROBE_INTERVAL_MS (60s); 1 failed probe = ~60s sustained.
  // Use ceil to allow first kickstart after the second consecutive failure (covers edge cases at boot).
  const sustainedSeconds = currentState.proxy.consecutive_failures * (PROXY_PROBE_INTERVAL_MS / 1000);
  if (sustainedSeconds < 60) {
    currentState.proxy.auto_heal_status = 'kickstart_pending';
    return;
  }

  // Skip the kickstart action when the failure reason is upstream/LLM-side,
  // not proxy-side. Restarting the proxy won't make a slow LLM faster, won't
  // recover from rate-limit-driven 4xx, and won't fix empty-content / oksub-
  // missing responses. Dispatching anyway just opens a 3-8s window where the
  // listening port is gone and real ETM observation-writer calls land in
  // _fallbackSummary() — exactly the failure mode this code is trying to
  // prevent. Keep bookkeeping intact so the dashboard shows degraded but do
  // NOT push to kickstart_timestamps (no cooldown debt) and do NOT dispatch.
   const reason = currentState.proxy.reason || '';
   const NON_ACTIONABLE_REASONS = new Set(['timeout', 'empty_content', 'oksub_missing']);
   // The proxy is refusing every request because its routing YAML will not
   // parse. Restarting cannot fix a syntax error, so a dispatch here is pure
   // cost — see isProxyRestartActionable for the count.
   //
   // Checked BEFORE the recentProxyHeal override below, unlike the reasons in
   // the set above: a stale socket after a network change is a plausible reason
   // a timeout becomes actionable, and no reason at all for unparseable YAML to
   // become parseable. There is no state of the machine in which this one is
   // worth a kickstart.
   //
   // WARN, not INFO, because unlike the others this needs a human: nothing in
   // the system will fix it, and until someone does, every LLM call on the
   // machine is failing.
   if (!isProxyRestartActionable(reason)) {
     currentState.proxy.auto_heal_status = 'kickstart_pending';
     log('proxy auto-heal: NOT kickstarting — the proxy is refusing every request because its '
       + 'routing config will not parse. Restarting cannot fix that; fix the YAML. '
       + `(consecutive_failures=${currentState.proxy.consecutive_failures})`, 'WARN');
     return;
   }
   const isHttpClientError = /^http_4\d\d$/.test(reason);
   // After a recent Proxydetox auto-heal (network change), the LLM proxy's HTTP
   // connections are stale. In that case, "timeout" / "empty_content" ARE actionable
   // because a restart refreshes the connections. Detect via recent kickstart timestamps.
   const recentProxyHeal = (currentState.proxy.kickstart_timestamps || []).some(
     ts => (Date.now() - ts) < 120_000  // Proxydetox was kickstarted in last 2 minutes
   );
   if ((NON_ACTIONABLE_REASONS.has(reason) || isHttpClientError) && !recentProxyHeal) {
     currentState.proxy.auto_heal_status = 'kickstart_pending';
     log(`proxy auto-heal: skipping kickstart — reason='${reason}' is upstream/LLM-side, restart won't help (consecutive_failures=${currentState.proxy.consecutive_failures})`, 'INFO');
     return;
   }
   if (recentProxyHeal) {
     log(`proxy auto-heal: recent proxydetox heal detected — treating reason='${reason}' as actionable (stale connections after network change)`, 'INFO');
   }

  // Fire kickstart through the dispatcher (Pattern E — same code path as dashboard Restart button).
  currentState.proxy.auto_heal_status = 'kickstart_pending';
  dispatchProxyKickstart({
    reason: 'semantic_ok=false sustained',
    logPrefix: 'proxy auto-heal',
    detail: `consecutive_failures=${currentState.proxy.consecutive_failures}, reason=${reason || 'unknown'}`,
  });
}

// Hysteresis state for networkMode flip detection. The RULE lives in
// lib/network/proxy-mode-flip.mjs (pure, unit-tested); only the carried state
// lives here.
//
// `settledProxyClass` is the last CONFIRMED mode, deliberately separate from
// currentState.proxy.networkMode (the latest reading). Comparing each tick
// against the latest reading — which the poller had already overwritten with
// the current one — is what made a genuine one-shot switch unable to reach the
// 2-tick threshold, while a `vpn`/`corporate` ping-pong reached it every time.
let settledProxyClass = null;       // last confirmed mode, or null before the first read
let pendingNetworkModeFlip = 0;     // consecutive confirmations toward the threshold

/**
 * Phase 34 R2/R3: poll the proxy's networkMode every tick (~5s), surface it as
 * state.proxy.networkMode, and kickstart the proxy when the network CLASS under
 * it has really changed. Pattern A: any error -> 'unknown' (never silently a
 * real value), and an 'unknown' never dispatches — see proxy-mode-flip.mjs.
 *
 * This function is the SOLE writer of state.proxy.networkMode. The host's own
 * view of the network is netState.location; do not translate one into the other
 * here (see the note in the network probe).
 */
async function pollProxyMode() {
  try {
    const r = await fetch(`${PROXY_URL}/health`, {
      signal: AbortSignal.timeout(PROXY_MODE_POLL_TIMEOUT_MS)
    });
    if (!r.ok) {
      currentState.proxy.networkMode = 'unknown';
      pendingNetworkModeFlip = 0;  // an interrupted run is not an uninterrupted one
      return;
    }
    const body = await r.json();
    const mode = body?.networkMode;
    currentState.proxy.networkMode = (mode === 'vpn' || mode === 'corporate' || mode === 'public') ? mode : 'unknown';

    // Phase 34 R3 / D-05: VPN/CN flap re-detection.
    // Kickstart ONLY when the network CLASS actually changed. `vpn` and
    // `corporate` are the same network spelled two ways — comparing the raw
    // strings made every poll on the VPN look like a flip and restarted the
    // proxy every 60s indefinitely (2026-09-02). Transitions involving
    // 'unknown' are coordinator-side noise (proxy startup, transient errors)
    // and are never actionable. See lib/network/proxy-mode-flip.mjs.
    const newMode = currentState.proxy.networkMode;
    const flip = settleModeFlip({
      observed: newMode,
      previous: settledProxyClass,
      pending: pendingNetworkModeFlip,
    });
    settledProxyClass = flip.settled;
    pendingNetworkModeFlip = flip.pending;

    if (flip.dispatch) {
      // No restart. This used to kickstart the proxy so it would re-pin
      // HTTPS_PROXY, but the proxy now re-decides its egress at runtime
      // (egress-decision.mjs) and the host-location hook in pollNetworkStatus
      // has already told it to do so. A restart here only added an outage:
      // on 2026-10-05 a VPN drop SIGTERMed the proxy mid-stream and left
      // :12435 refusing connections while the replacement booted. If the
      // runtime switch ever fails to follow, evaluateProxyStaleness() still
      // escalates to a restart.
      log(`proxy networkMode flip ${flip.from} -> ${flip.to} confirmed (${flip.reason}) — `
        + 'the proxy followed at runtime, no restart', 'INFO');
    } else if (flip.pending > 0) {
      log(`proxy networkMode flip ${flip.from} -> ${flip.to} ${flip.reason}`, 'DEBUG');
    }
  } catch (err) {
    currentState.proxy.networkMode = 'unknown';
    pendingNetworkModeFlip = 0;  // as above: a probe error breaks the run
  }
}

// Hysteresis state for the location-vs-proxyMode staleness detector below.
let pendingProxyStaleMismatch = null;        // { class, count } or null
let staleNudgedClass = null;                 // host class already nudged for, or null
const PROXY_STALE_CONFIRM_TICKS = 3;         // sustained mismatch ticks before restart

// classifyNetClass — collapses both network vocabularies onto two comparable
// classes — now lives in lib/network/proxy-mode-flip.mjs and is imported above.
// It was defined here AND compared-around by the flip detector in
// pollProxyMode(), which is how the two detectors came to disagree about
// whether `vpn` and `corporate` are the same network. One definition now.

/**
 * Restart the proxy when the host's authoritative network location disagrees
 * with the proxy's self-reported networkMode — i.e. the proxy is STALE after a
 * network switch it never re-detected. Since 2026-10-05 a confirmed mismatch is
 * first answered with an egress nudge (nudgeProxyEgress); only one that
 * survives the nudge is restarted.
 *
 * This complements the flip detector inside pollProxyMode(): that one only sees
 * transitions in the proxy's OWN self-report, which is frozen at proxy startup.
 * After a real host network switch (e.g. corporate -> home) the proxy keeps
 * reporting its boot-time mode with a dead HTTPS_PROXY baked in — every fetch()
 * then fails with "fetch failed", but the proxy never crashes, so launchd's
 * KeepAlive never restarts it. That is exactly the 2026-06-24 14-hour zombie
 * (HTTPS_PROXY=proxy.muc:8080 held over from a corporate startup). Comparing the
 * authoritative host location against the proxy's report catches it.
 *
 * Like the networkMode-flip path, this is a network-change response (a user
 * action), not a proxy-failure response, so it does NOT touch
 * kickstart_timestamps and is NOT gated by the failure cooldown.
 */
function evaluateProxyStaleness() {
  // Shares the proxy auto_heal kill-switch (D-07).
  const rule = RULES?.rules?.services?.llm_cli_proxy;
  if (!rule || rule.auto_heal !== true) { pendingProxyStaleMismatch = null; return; }

  const hostClass = classifyNetClass(currentState.network?.location);
  const proxyClass = classifyNetClass(currentState.proxy?.networkMode);

  // Only actionable when BOTH classes are known and disagree. An 'unknown' on
  // either side is transient (startup / probe error) and must never restart.
  if (!hostClass || !proxyClass || hostClass === proxyClass) {
    staleNudgedClass = null;
    if (pendingProxyStaleMismatch) {
      log(`proxy staleness cleared (host=${currentState.network?.location} proxy=${currentState.proxy?.networkMode})`, 'DEBUG');
      pendingProxyStaleMismatch = null;
    }
    return;
  }

  // Confirmed-disagreement hysteresis — require N consecutive ticks so a
  // single-tick race between the two probes can't fire a needless restart.
  if (pendingProxyStaleMismatch && pendingProxyStaleMismatch.class === hostClass) {
    pendingProxyStaleMismatch.count += 1;
  } else {
    pendingProxyStaleMismatch = { class: hostClass, count: 1 };
  }

  if (pendingProxyStaleMismatch.count < PROXY_STALE_CONFIRM_TICKS) {
    log(`proxy stale: host=${hostClass} but proxy reports ${proxyClass} (${pendingProxyStaleMismatch.count}/${PROXY_STALE_CONFIRM_TICKS})`, 'DEBUG');
    return;
  }

  const ticks = pendingProxyStaleMismatch.count;
  pendingProxyStaleMismatch = null;

  // Ask before restarting. The proxy re-decides its egress at runtime, so a
  // mismatch is usually just its 30s network-mode cache, which one nudge
  // clears without dropping a single request. Only a mismatch that SURVIVES a
  // nudge (an old build without the endpoint, or a runtime switch that did not
  // take) earns the restart below.
  if (staleNudgedClass !== hostClass) {
    staleNudgedClass = hostClass;
    log(`proxy stale: host=${hostClass} but proxy reports ${proxyClass} (${ticks} ticks) — asking it to re-decide before any restart`, 'INFO');
    nudgeProxyEgress(`stale: host=${hostClass} proxy=${proxyClass}`);
    return;
  }
  staleNudgedClass = null;

  // countsTowardCap: false, as before — a network change is a user action. But
  // debounced now: the mismatch this reads is exactly what a just-dispatched
  // restart is on its way to correcting, and re-dispatching mid-restart is how
  // the 2026-08-31 cascade turned one event into a kickstart that errored.
  dispatchProxyKickstart({
    reason: 'network-location-mismatch',
    logPrefix: `proxy stale: host=${hostClass} but proxy frozen at ${proxyClass}`,
    detail: `${ticks} ticks`,
    countsTowardCap: false,
  });
}

// ETM spawn safety net (Phase 33 fills the gap left by removing the legacy
// per-project LSL coordinator). Discovers projects with an actively-written
// Claude transcript and ensures an enhanced-transcript-monitor process is
// running for each. Rate-limited to once per 30s to prevent spawn storms.
const ETM_SPAWN_INTERVAL_MS = 30_000;
const ETM_TRANSCRIPT_ACTIVE_MS = 120_000; // jsonl mtime within 2 min = active
let _lastEtmSpawnCheck = 0;

// Agent processes a launcher puts inside a tmux pane: lib/agents/agent-process.mjs.
// Matched against the pane process AND every descendant, because the shapes
// genuinely differ: `claude` runs as a CHILD of claude-mcp-launcher.sh, `opencode`
// and `pi` ARE the pane process, and a boxed agent is only visible as its
// agent-box.mjs launcher (the agent itself runs inside Docker). (Measured
// 2026-09-05: walking children only reported three live agents as husks;
// `#{pane_current_command}` is no better — it reads `bash` for a live Claude.)

/**
 * A pane younger than this counts as agent-live even with nothing matching in
 * its tree. tmux-session-wrapper.sh creates the session and the agent execs a
 * beat later; without the grace window the reaper would kill the ETM of a
 * session that is still starting — the one failure mode worse than a lingering
 * dot, per this file's own reaping philosophy.
 */
const TMUX_AGENT_GRACE_MS = 60_000;

/**
 * Opt-in tracing for the ETM spawn/reap decision, enabled with HEALTH_DEBUG_ETM=1.
 *
 * This exists because the decision is invisible when it goes wrong: the reaper and the
 * spawner both simply do nothing, which is byte-for-byte what a correct quiet tick looks
 * like in the log. Working out WHICH of the four reap conditions held cost two sessions and
 * a repro, and none of the evidence available at the time could distinguish "condition 2
 * skipped it" from "the function was never reached".
 *
 * Takes a thunk so the string cost is not paid when tracing is off, which is always in
 * normal operation — this runs every 5s tick.
 */
const ETM_TRACE = process.env.HEALTH_DEBUG_ETM === '1';
function etmTrace(fn) {
  if (!ETM_TRACE) return;
  try { log(`etm-trace: ${fn()}`, 'DEBUG'); } catch { /* never let tracing break a tick */ }
}

const PS_SNAPSHOT_TTL_MS = 2_000;
let _psSnapshot = null;
let _psSnapshotAt = 0;

/**
 * One `ps` snapshot as {byPid, childrenOf}, or null if it could not be taken.
 *
 * Absolute `/bin/ps` and never a shell: a shell here would source the user's
 * profile, and a profile that prints a banner (this machine's does) interleaves
 * it with the output and makes every field unparseable.
 *
 * `lstart` rather than `etimes` — the latter is a Linux-only keyword and this
 * runs on macOS, where it fails with "ps: etimes: keyword not found".
 *
 * Cached briefly because the reaper (every 5s tick) and the spawner (every 30s)
 * both land in the same tick four times a minute and would otherwise fork twice
 * for one answer.
 */
function processSnapshot() {
  const now = Date.now();
  if (_psSnapshot && now - _psSnapshotAt < PS_SNAPSHOT_TTL_MS) return _psSnapshot;
  try {
    const out = spawnSync('/bin/ps', ['-axo', 'pid=,ppid=,lstart=,command='], {
      encoding: 'utf8',
      timeout: 3000,
      maxBuffer: 8 * 1024 * 1024,
    });
    if (out.status !== 0 || !out.stdout) return null;
    const byPid = new Map();
    const childrenOf = new Map();
    for (const line of out.stdout.split('\n')) {
      // pid ppid <Day Mon DD HH:MM:SS YYYY> command...
      const m = /^\s*(\d+)\s+(\d+)\s+(\S+\s+\S+\s+\d+\s+\S+\s+\d+)\s+(.*)$/.exec(line);
      if (!m) continue;
      const pid = parseInt(m[1], 10);
      const ppid = parseInt(m[2], 10);
      const startedAt = Date.parse(m[3]);
      byPid.set(pid, { ppid, startedAt: Number.isNaN(startedAt) ? 0 : startedAt, cmd: m[4] });
      if (!childrenOf.has(ppid)) childrenOf.set(ppid, []);
      childrenOf.get(ppid).push(pid);
    }
    if (byPid.size === 0) return null;
    _psSnapshot = { byPid, childrenOf };
    _psSnapshotAt = now;
    return _psSnapshot;
  } catch {
    return null;
  }
}

/**
 * Is this pane new enough that we should not judge it yet? Used to exempt a
 * just-created session from the attachment test, which it necessarily fails for
 * the moment between `tmux new-session -d` and the attach that follows.
 */
function paneIsWithinGrace(panePid, snap, now) {
  const self = snap.byPid.get(panePid);
  return !!self && self.startedAt > 0 && now - self.startedAt < TMUX_AGENT_GRACE_MS;
}

/**
 * Does this pane still hold a live agent? Walks the pane process and its whole
 * descendant tree. A pane process that has itself vanished is not live.
 */
function paneHasLiveAgent(panePid, snap, now) {
  const self = snap.byPid.get(panePid);
  if (!self) return false;
  if (self.startedAt > 0 && now - self.startedAt < TMUX_AGENT_GRACE_MS) return true;
  const seen = new Set();
  const stack = [panePid];
  while (stack.length > 0) {
    const pid = stack.pop();
    if (seen.has(pid)) continue;
    seen.add(pid);
    const proc = snap.byPid.get(pid);
    if (proc && isAgentProcess(proc.cmd)) return true;
    for (const child of snap.childrenOf.get(pid) || []) stack.push(child);
  }
  return false;
}

/**
 * List project paths that currently have a tmux session with a live agent in it.
 *
 * The 2-minute jsonl-mtime gate above (ETM_TRANSCRIPT_ACTIVE_MS) defines
 * "active" as "user typed in the last 2 minutes". That's too aggressive
 * for the user-facing meaning of active: a Claude session can sit idle
 * for hours and the user still expects it to appear in the statusline.
 * tmux's view of "what windows are open" is the truest signal, so we
 * union it with the mtime-based discovery — any project with a live
 * tmux session bypasses the 2-min gate.
 *
 * A live session is authoritative wherever it lives on disk. Paths under
 * `agenticDir` are accepted unconditionally (the historical rule); paths
 * outside it must carry a project marker (see looksLikeProjectDir) so that a
 * throwaway shell in $HOME or /tmp cannot conscript an ETM.
 *
 * "Open" means AN AGENT IS STILL IN IT, not merely that tmux lists the session.
 * The two came apart on 2026-09-05: VS Code was killed, the tmux server (a
 * separate daemon) survived, and every agent inside it kept running detached —
 * so the sessions were genuinely live. The inverse is the case this filter
 * exists for: the agent exits but the pane outlives it, which happens while
 * claude-mcp-launcher.sh runs its post-session tail (it invokes `claude` as a
 * CHILD on the pipe-capture path, scripts/claude-mcp-launcher.sh:224, rather
 * than exec'ing it as on :231). Such a husk satisfied the old session-exists
 * test and pinned its ETM — and the project's statusline dot — indefinitely.
 *
 * Returns null for "could not tell" (tmux missing, query failed, output unusable)
 * and a Set — possibly EMPTY — for "asked, and this is the answer". The two were
 * the same value until the attachment gate landed, because a detached session
 * with an agent still counted as live, so an empty result could only mean the
 * query had failed. It now has a second, legitimate meaning: tmux answered
 * fully, and nobody is attached anywhere. Collapsing them makes the gate no-op
 * in exactly the case it exists for — a crash where nothing gets re-attached.
 *
 * Both callers must use the SAME filtered view or they fight: the spawner
 * treats a tmux session as a reason to spawn, the reaper treats its absence as
 * a reason to kill, and `_reapedProjects` clears its own respawn block on
 * `tmuxAlive`. Filter one and not the other and a husk flaps every tick.
 */
function tmuxOpenProjectPaths(agenticDir) {
  try {
    // list-panes, not list-sessions: the pane pid is what the agent-liveness
    // check below needs, and a session can hold more than one pane.
    // Fields are SPACE-separated with the path LAST, and every character in the
    // format is printable ASCII. Both properties are load-bearing.
    //
    // tmux sanitises unprintable and non-ASCII characters in format output when the
    // locale is not UTF-8, replacing them with "_". launchd passes no LANG, so the
    // coordinator got "path_pid_attached" where an interactive shell gets real tabs
    // — every line then failed to parse, no pane qualified, and the reaper concluded
    // nobody was attached anywhere and reaped every ETM on the machine. Measured:
    // `tmux display-message -p 'X<tab>Y'` gives "X^IY" with LANG set and "X_Y"
    // without.
    //
    // Path last, because a path may contain the separator (or anything else) while
    // pane_pid and session_attached cannot: parsing takes the first two tokens and
    // treats the entire remainder as the path.
    const out = spawnSync('tmux', ['list-panes', '-a', '-F', '#{pane_pid} #{session_attached} #{session_path}'], {
      encoding: 'utf8',
      timeout: 1500,
    });
    if (out.status !== 0 || !out.stdout) return null; // asked and could not tell

    const panes = new Map(); // projectPath -> [{pid, attached}]
    let parsed = 0;
    let seen = 0;
    for (const line of out.stdout.split('\n')) {
      if (!line.trim()) continue;
      seen++;
      const m = /^(\d+) (\d+) (.+)$/.exec(line);
      if (!m) continue;
      parsed++;
      const pid = parseInt(m[1], 10);
      const attached = parseInt(m[2], 10) > 0;
      const p = m[3].trim();
      if (!p) continue;
      if (!fs.existsSync(p)) continue;
      if (!(p.startsWith(agenticDir + '/') || looksLikeProjectDir(p))) continue;
      if (!panes.has(p)) panes.set(p, []);
      if (pid > 0) panes.get(p).push({ pid, attached });
    }

    // Output we could not parse AT ALL is "could not tell", never "nobody is here".
    // Zero qualifying panes is a legitimate answer — every tmux session might be in a
    // non-project directory — but zero PARSED lines out of a non-empty response means
    // the contract with tmux is broken, and answering "nobody is attached" to that
    // reaps every ETM on the machine. This is the guard that would have caught the
    // locale bug above on its first tick instead of after ~15 false reaps.
    if (seen > 0 && parsed === 0) {
      etmTrace(() => `tmux: ${seen} line(s) returned, NONE parsable — treating as "cannot tell"`);
      return null;
    }

    // Fail OPEN, twice over: with no process snapshot, or a pane whose pid we
    // could not read, we cannot tell a husk from a live session — and the safe
    // answer is the pre-filter one, every open session counts. Same reasoning
    // as the reaper's "tmux told us nothing → reap nothing".
    const snap = processSnapshot();
    if (!snap) return new Set(panes.keys());

    const now = Date.now();
    const live = new Set();
    const why = [];
    for (const [p, entries] of panes) {
      if (entries.length === 0) { live.add(p); why.push(`${path.basename(p)}:unknown-pid`); continue; }
      // A pane counts only when SOMEONE IS THERE and an agent is running in it.
      // `attached` answers "is anyone looking", the process walk answers "is
      // anything running" — two independent questions, and a session needs both.
      // Young panes pass the attachment test regardless: tmux-session-wrapper.sh
      // creates the session with `new-session -d` and attaches a beat later, so a
      // launch is briefly detached-by-construction.
      const ok = entries.some(({ pid, attached }) =>
        (attached || paneIsWithinGrace(pid, snap, now)) && paneHasLiveAgent(pid, snap, now));
      if (ok) live.add(p);
      why.push(`${path.basename(p)}:${ok ? 'live' : (entries.some((e) => e.attached) ? 'husk' : 'detached')}`);
    }
    etmTrace(() => `tmux: ${panes.size} qualifying pane path(s), ${live.size} attached with a live agent`
      + (why.length ? ` — ${why.join(' ')}` : ''));
    return live;
  } catch {
    return null; // asked and could not tell
  }
}

/**
 * Whether a directory outside the `~/Agentic` tree is a real project worth
 * monitoring. Requires either a marker the agent launcher writes on first
 * launch (.specstory / .coding / CLAUDE.md) or a git repo. $HOME and a
 * filesystem root never qualify — a session opened there is a scratch shell,
 * not a project, and spawning an ETM for it would litter the directory with
 * LSL output.
 */
const PROJECT_MARKERS = ['.specstory', '.coding', 'CLAUDE.md', '.git'];
function looksLikeProjectDir(dirPath) {
  const resolved = path.resolve(dirPath);
  if (process.env.HOME && resolved === path.resolve(process.env.HOME)) return false;
  if (resolved === path.parse(resolved).root) return false;
  return PROJECT_MARKERS.some(marker => fs.existsSync(path.join(resolved, marker)));
}

/**
 * Forward-encode a project path to its Claude transcript dir name.
 * Claude Code collapses both `/` and `_` to `-` (verified in
 * enhanced-transcript-monitor.js:1703). The reverse direction is lossy
 * (`Agentic/_work/foo` and `Agentic/-work-foo` encode identically), so
 * any discovery code MUST run forward (path → encoded), not the reverse.
 */
function encodeClaudeProjectDir(projectPath) {
  return projectPath.replace(/[\/_]/g, '-');
}

/**
 * On-disk project paths: the repos lib/teams/discover.mjs finds under the
 * configured roots (default $HOME, cached in <data home>/var/projects.json for
 * `discovery.ttlMinutes`), i.e. git repos carrying `.coding/` or
 * `.specstory/history`. This used to be its own two-level walk of ~/Agentic,
 * one of three scanners that each saw a different set of projects.
 *
 * Fails open to that old walk, so a broken teams config can never stop ETMs
 * from being spawned.
 */
function discoverProjectCandidates(agenticDir) {
  try {
    return discoverRepos().repos.map((r) => r.path);
  } catch (err) {
    etmTrace(() => `discovery failed (${err.message}) — falling back to the ${agenticDir} walk`);
  }
  const out = [];
  const subdirs = (dir) => {
    try {
      return fs.readdirSync(dir, { withFileTypes: true })
        .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
        .map((e) => path.join(dir, e.name));
    } catch { return []; }
  };
  for (const lvl1 of subdirs(agenticDir)) {
    out.push(lvl1, ...subdirs(lvl1));
  }
  return out;
}

/**
 * Project paths with an OpenCode session updated within the freshness window.
 * OpenCode stores sessions in ~/.local/share/opencode/opencode.db (a `session`
 * row has `directory` = project path and `time_updated` = epoch ms). This lets
 * the auto-spawner start an ETM for OpenCode-only projects that have no Claude
 * `.jsonl` transcript at all (e.g. rapid-automations). Fully guarded and
 * timeboxed — a missing db, missing sqlite3 CLI, or slow query yields an empty
 * set rather than blocking the coordinator tick. Bounded by a `time_updated`
 * predicate so the (multi-GB) DB is not fully scanned.
 */
function openCodeFreshProjects(now) {
  const homeDir = process.env.HOME;
  if (!homeDir) return new Set();
  const cutoff = now - ETM_TRANSCRIPT_ACTIVE_MS;
  const paths = new Set();
  // The host's store and the agent box's exported snapshot (lib/lsl/opencode-dbs.cjs).
  for (const dbPath of opencodeStores.opencodeDbs({ home: homeDir })) {
    try {
      const out = spawnSync(
        'sqlite3',
        ['-readonly', dbPath, `SELECT DISTINCT directory FROM session WHERE time_updated > ${cutoff};`],
        { encoding: 'utf8', timeout: 3000 }
      );
      if (out.status !== 0 || !out.stdout) continue;
      for (const line of out.stdout.split('\n')) {
        const p = line.trim();
        if (p) paths.add(p);
      }
    } catch {
      // one unreadable store must not hide the other
    }
  }
  return paths;
}

/**
 * Per-project log file for a coordinator-spawned ETM, opened for append and
 * rotated when it exceeds ETM_CHILD_LOG_MAX_BYTES.
 *
 * Returns a raw fd for `spawn`'s stdio, or null when the file cannot be opened
 * (in which case the caller falls back to 'ignore' — losing the log is bad, but
 * not spawning the monitor at all is worse).
 *
 * Rotation happens here rather than in the child because the ETM inherits the
 * fd: a rename from inside the child would not give it a new file, and every
 * ETM for a project appends to the same path across restarts.
 */
const ETM_CHILD_LOG_MAX_BYTES = 20 * 1024 * 1024;

function openEtmChildLog(projectName) {
  try {
    const logPath = path.join(logsDir(), `etm-${projectName}.log`);
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    try {
      if (fs.statSync(logPath).size > ETM_CHILD_LOG_MAX_BYTES) {
        fs.renameSync(logPath, logPath + '.1');
      }
    } catch { /* missing file on first spawn is the normal case */ }
    return fs.openSync(logPath, 'a');
  } catch (err) {
    log(`could not open ETM child log for ${projectName}: ${err.message}`, 'ERROR');
    return null;
  }
}

/**
 * Ensure an enhanced-transcript-monitor is running for every project with an
 * actively-written Claude transcript. Skips projects that already have a
 * running heartbeat in currentState.lsl (set by ETM heartbeats; staleness
 * pass at HEARTBEAT_STALENESS_MS = 15s). Rate-limited to once per 30s.
 *
 * @param {object} [opts]
 * @param {string} [opts.only]  Restrict the sweep to this one project path.
 * @param {boolean} [opts.force] Bypass the 30s rate limit. ONLY valid together
 *   with `only`: an agent launcher asking for its own project is a specific,
 *   user-initiated event, not the periodic safety net, and making it wait up to
 *   30s is what left every fresh session unmonitored (and its [LSL] badge red)
 *   for that whole window. Forcing the UNTARGETED sweep would be a different
 *   thing entirely — it would let a caller drive a full ~/Agentic tree walk at
 *   arbitrary frequency — so it is refused below.
 */
function ensureEtmForActiveProjects(opts = {}) {
  const { only = null, force = false } = opts;

  // `lsl` off means no verbatim session logging, and the ETM is what writes it.
  // Without this the feature switched off its five sweeper daemons and left the
  // actual writer running: `coding-features set lsl off` with health still on
  // had this sweep respawning ETMs every 30s, which carried on filling
  // the session history for a feature the user had turned off.
  //
  // Fails OPEN, like every other feature read in this file: an unresolvable
  // config must not silently stop session logging.
  const features = currentFeatures();
  if (features && features.lsl === false) {
    etmTrace(() => 'spawn: SKIPPED ENTIRELY — the lsl feature is off');
    return;
  }

  const now = Date.now();
  // Startup grace: wait HEARTBEAT_STALENESS_MS + buffer before doing the first
  // spawn check so existing ETMs (started before us) get a chance to heartbeat
  // and populate currentState.lsl. Without this, a coordinator restart spawns
  // a redundant ETM for every active project even when one is already running.
  // A targeted request is exempt: it names a project a launcher just opened, so
  // there is no ambiguity about whether some pre-existing ETM covers it.
  const targeted = force && only;
  if (!targeted && now - STARTED_AT < HEARTBEAT_STALENESS_MS + 5_000) return;
  if (!targeted && now - _lastEtmSpawnCheck < ETM_SPAWN_INTERVAL_MS) return;
  // A targeted spawn must NOT advance the shared rate-limit clock — otherwise a
  // burst of launches would postpone the sweep that covers every other project.
  if (!targeted) _lastEtmSpawnCheck = now;

  const homeDir = process.env.HOME;
  if (!homeDir) return;
  const agenticDir = path.dirname(REPO_ROOT);
  const claudeProjectsDir = path.join(homeDir, '.claude', 'projects');
  if (!fs.existsSync(claudeProjectsDir)) return;
  const monitorScript = path.join(REPO_ROOT, 'scripts', 'enhanced-transcript-monitor.js');
  if (!fs.existsSync(monitorScript)) return;

  // Project names already covered by a fresh heartbeat — skip these.
  //
  // `status === 'running'` alone is a claim about the LAST heartbeat, not about
  // this instant: refreshLslStaleness() only demotes an entry once the heartbeat
  // has aged past HEARTBEAT_STALENESS_MS, so an ETM that died a second ago still
  // reads 'running'. The periodic sweep can live with that (it runs at most every
  // 30s, by which time the demotion has happened), but a targeted request cannot:
  // it arrives at the exact moment a session is starting, which is precisely when
  // the previous ETM's corpse is still warm. Requiring an actually-fresh
  // heartbeat is what makes the "ETM crashed, user relaunched" case work rather
  // than silently falling back to the 30s sweep.
  const coveredProjects = new Set();
  for (const entry of Object.values(currentState.lsl)) {
    if (entry?.status !== 'running' || !entry?.projectName) continue;
    if (targeted && now - (entry.lastBeat || 0) > HEARTBEAT_STALENESS_MS) continue;
    coveredProjects.add(entry.projectName);
  }

  // Projects with a live tmux session bypass the 2-min mtime gate below.
  // Without this, idle-but-open sessions (e.g. sketcher with last prompt
  // 4 hours ago) silently drop out of the statusline because no ETM ever
  // gets spawned for them.
  // null (could not tell) behaves as "no tmux signal" here: the spawner's failure
  // mode is not spawning, which the transcript and OpenCode signals still cover.
  const tmuxOpen = tmuxOpenProjectPaths(agenticDir) ?? new Set();
  const openCodeFresh = openCodeFreshProjects(now);

  // Candidates = the ~/Agentic tree walk UNION whatever the live-session signals
  // point at. The union is load-bearing: discoverProjectCandidates only walks
  // two levels under ~/Agentic, so a project outside that tree (e.g.
  // ~/Documents/WiMa) could never become a candidate — and the tmux/OpenCode
  // bypasses below had nothing to qualify. Result: no ETM was ever spawned for
  // it and its statusline sat at [LSL🔴] forever (found 2026-08-09).
  const candidates = new Set(discoverProjectCandidates(agenticDir));
  const discovered = candidates.size;
  for (const p of tmuxOpen) candidates.add(p);
  etmTrace(() => `spawn sweep: ${discovered} discovered + ${tmuxOpen.size} tmux + ${openCodeFresh.size} opencode `
    + `= ${candidates.size} candidates; covered=[${[...coveredProjects].join(',')}]`);
  for (const p of openCodeFresh) {
    if (p.startsWith(agenticDir + '/') || looksLikeProjectDir(p)) candidates.add(p);
  }
  // A targeted request names its own project, which is not necessarily in the
  // discovery set yet: the launcher fires the moment the tmux session exists,
  // and `tmux list-sessions` may not report it for another beat. It still has
  // to clear the same qualification gates below — only the discovery step is
  // short-circuited, so a caller cannot conscript an ETM for an arbitrary path.
  if (only) {
    if (!looksLikeProjectDir(only) && !only.startsWith(agenticDir + '/')) return;
    candidates.clear();
    candidates.add(only);
  }

  // Names that clear every gate below. Used after the loop to prune expectations
  // for projects that no longer qualify — see the prune at the end.
  const qualified = new Set();

  for (const projectPath of candidates) {
    const projectName = path.basename(projectPath);
    if (coveredProjects.has(projectName)) continue;
    // Session logging off for this one project: its ETM would exit at once.
    if (!lslOnFor(projectPath)) {
      etmTrace(() => `spawn: skipped ${projectName} — lsl is off for this project`);
      continue;
    }

    // Claude transcript freshness. Absence of the ~/.claude/projects dir is
    // NON-FATAL: OpenCode-only projects (e.g. rapid-automations) never have one
    // but still qualify via the OpenCode DB or a live tmux session below.
    let latestMtime = 0;
    const transcriptDir = path.join(claudeProjectsDir, encodeClaudeProjectDir(projectPath));
    if (fs.existsSync(transcriptDir)) {
      try {
        for (const f of fs.readdirSync(transcriptDir)) {
          if (!f.endsWith('.jsonl')) continue;
          const m = fs.statSync(path.join(transcriptDir, f)).mtime.getTime();
          if (m > latestMtime) latestMtime = m;
        }
      } catch {
        // Unreadable transcript dir → treat as no Claude transcript; other
        // signals (tmux / OpenCode) may still qualify the project.
      }
    }

    // Gate: spawn one ETM if the project shows activity on ANY source —
    //   - transcriptFresh: a Claude .jsonl written within the window
    //   - tmuxAlive:       an open tmux session rooted at this project
    //   - openCodeFresh:   an OpenCode session updated within the window
    // ETM itself then discovers the correct transcript (Claude .jsonl or the
    // OpenCode DB). The former hard `latestMtime === 0` guard is removed — it
    // defeated the tmux/OpenCode bypass for projects with no Claude transcript.
    const transcriptFresh = latestMtime > 0 && (now - latestMtime) <= ETM_TRANSCRIPT_ACTIVE_MS;
    const tmuxAlive = tmuxOpen.has(projectPath);
    const hasOpenCode = openCodeFresh.has(projectPath);
    // A targeted launcher request is itself a fourth activity signal, and the
    // only one available at the instant it matters. A session that is two
    // seconds old has no fresh Claude transcript (the agent has not spoken yet)
    // and may not be in `tmux list-sessions` output yet either, so requiring one
    // of the other three would reintroduce exactly the delay this removes.
    if (!targeted && !transcriptFresh && !tmuxAlive && !hasOpenCode) {
      etmTrace(() => `spawn ${projectName}: skip — no activity signal `
        + `(transcriptFresh=${transcriptFresh} tmuxAlive=${tmuxAlive} openCode=${hasOpenCode})`);
      continue;
    }

    // Do not resurrect what the reaper just took. A session closed seconds ago
    // still satisfies `transcriptFresh` (the transcript was written on the way
    // out), so without this the two fight and the project flickers back within
    // ~10s. Any signal NEWER than the reap — a transcript write, a new tmux
    // session, OpenCode activity — is genuine new work and clears the block.
    // A targeted request clears it outright: the previous session's reap is
    // precisely what a relaunch supersedes, and it is the common case (close a
    // session, reopen it) rather than an edge one.
    const reapedAt = _reapedProjects.get(projectName);
    if (reapedAt) {
      if (targeted || tmuxAlive || hasOpenCode || latestMtime > reapedAt) {
        _reapedProjects.delete(projectName);
      } else {
        continue;
      }
    }

    // Qualified. From here the project is EXPECTED to have a beating ETM, and
    // stays expected across sweeps until it either beats or stops qualifying.
    qualified.add(projectName);
    if (!_etmExpected.has(projectName)) _etmExpected.set(projectName, { since: now, path: projectPath });

    log(`spawning ETM for active project ${projectName} (${projectPath})`, 'INFO');
    const childLog = openEtmChildLog(projectName);
    try {
      // stdio MUST NOT be 'ignore'. A spawned ETM that dies on startup — the
      // singleton defer, a wedged holder it could not reclaim, an unhandled
      // throw — used to do so with its entire output discarded. That is how a
      // 183-iteration respawn loop (2026-08-27 17:00-18:47, a ReDoS in the
      // redactor wedging the holder's event loop) ran for 1h47m while leaving
      // nothing whatsoever in any log: the only ETM that wrote anywhere was the
      // launchd one, and it was not in the loop. Per-project append fd instead,
      // rotated at spawn time so a loop cannot fill the disk.
      const child = spawn('node', [monitorScript, projectPath], {
        detached: true,
        stdio: childLog === null ? 'ignore' : ['ignore', childLog, childLog],
        env: {
          ...process.env,
          CODING_REPO: REPO_ROOT,
          CODING_TOOLS_PATH: REPO_ROOT,
          TRANSCRIPT_SOURCE_PROJECT: projectPath
        },
        cwd: REPO_ROOT
      });
      child.unref();
    } catch (err) {
      log(`failed to spawn ETM for ${projectName}: ${err.message}`, 'ERROR');
    } finally {
      // The child holds its own dup of the fd, so ours is dead weight the moment
      // spawn returns. In `finally` because a spawn that THROWS would otherwise
      // leak one fd per attempt — and the caller is a 30s loop, so a persistent
      // spawn failure would walk straight into EMFILE.
      if (childLog !== null) { try { fs.closeSync(childLog); } catch { /* already closed */ } }
    }
  }

  // Prune expectations down to what still qualifies. Without this a project
  // whose session simply closed would keep its expectation forever and start
  // reporting 'missing' 90s later — an alarm about work nobody is doing, which
  // is worse than the silence this whole change exists to fix.
  //
  // Full sweeps ONLY. A targeted request replaced `candidates` with the single
  // project a launcher just opened, so its `qualified` set says nothing about
  // any other project; pruning against it would drop every genuine expectation
  // on the machine. The early returns above (startup grace, rate limit, lsl
  // off) never reach here at all, which is correct for the same reason: no
  // enumeration happened, so there is no evidence to prune on.
  if (!only) {
    for (const name of [..._etmExpected.keys()]) {
      if (!qualified.has(name)) _etmExpected.delete(name);
    }
  }
}

/**
 * Projects whose ETM we reaped because their session went away, and when.
 * Suppresses the immediate respawn that `ensureEtmForActiveProjects` would
 * otherwise do: a just-closed session still has a transcript inside the 2-minute
 * freshness window, so without this the reaper and the spawner fight — measured
 * before this existed: evicted at t=5s, respawned t=10s, back in the rollup t=20s.
 * Self-clearing: any transcript write NEWER than the reap is real new activity
 * and re-qualifies the project.
 */
const _reapedProjects = new Map(); // projectName -> reapedAt (ms)

/**
 * How long a project may qualify for an ETM without any running heartbeat
 * before the rollup calls it 'missing'. Derived from the spawn interval rather
 * than picked: the sweep only gets one chance every ETM_SPAWN_INTERVAL_MS, and
 * a freshly spawned ETM needs a moment to come up and beat, so anything under
 * two sweeps would flag the normal startup path. Three is one sweep of slack
 * on top of that.
 */
const ETM_MISSING_MS = 3 * ETM_SPAWN_INTERVAL_MS;

/**
 * Projects that QUALIFY for an ETM (live tmux, fresh transcript, or OpenCode
 * activity) and when they first did, whether or not one is actually beating.
 *
 * This is the set `lsl_by_project` could not see. That rollup is built purely
 * from sessions that have already heartbeated, so a project whose ETM never
 * came up — crash-loop, singleton defer, a wedged holder — contributes NO key
 * at all, and every consumer reads absence as health. That is how a project can
 * sit at [LSL🔴] while the health line says "All systems operational": there is
 * nothing to be unhealthy, because there is nothing.
 *
 * Rebuilt (not merely appended to) on every full sweep, so a project whose
 * session closed stops being expected instead of reporting 'missing' forever.
 */
const _etmExpected = new Map(); // projectName -> { since: ms, path: string }

/**
 * Stop ETMs whose session has gone away, so a closed project leaves the
 * statusline AT ONCE rather than lingering until the ETM's own 30-minute idle
 * timeout. Runs every tick (not on the 30s spawn interval) — closing a session
 * should be visible within one tick.
 *
 * This is the missing counterpart to `ensureEtmForActiveProjects`, which was a
 * spawner with no reaper. Nothing else reaps: in steady state an ETM's parent is
 * THIS process, not the session, so closing the tmux pane leaves it heartbeating
 * happily and the project rendered as live.
 *
 * Reaping is deliberately conservative — a wrongly-reaped project vanishes from
 * the statusline while someone is working in it, which is far worse than one
 * lingering. Three independent things must ALL say "nobody is here":
 *   • no tmux session rooted at the project path that is ATTACHED and still
 *     HOLDS AN AGENT. Session-exists was the original test and it had two
 *     holes. A pane can outlive the agent inside it, and such a husk pinned
 *     its ETM forever. And an agent can outlive the person: after a VS Code
 *     crash on 2026-09-05 the tmux server survived, so eight sessions kept
 *     running detached and idle for one to six days while the statusline
 *     reported all ten as live. tmuxOpenProjectPaths now requires both
 *     signals, so this condition means "nobody is here" rather than "no
 *     window is open".
 *   • no fresh OpenCode session for it
 *   • no fresh content-activity clock from the ETM itself — the honest "the
 *     agent is genuinely working right now" signal (set only on observed
 *     transcript growth). This is what protects a session running outside tmux:
 *     while it is actually doing anything, its ETM is not reaped.
 * Note transcript freshness is deliberately NOT one of them; it is what makes a
 * just-closed session look alive for 2 minutes, and immediacy is the point.
 *
 * Fails OPEN: if tmux reports nothing at all (not running, or the query failed)
 * we cannot distinguish "no sessions" from "cannot tell", so we reap nothing.
 */
// How long after the last observed transcript growth a project is still treated as
// working, and so spared even with nobody attached.
//
// Widened from 2 minutes when the attachment gate landed. Before the gate, a
// detached session stayed in `live` on agent-liveness alone and this window only
// had to cover the gap between two prompts. Now detachment removes that
// protection, and this is the ONLY thing standing between a working agent and a
// reaped ETM — so it has to cover a long quiet stretch INSIDE one turn, not
// between turns. An agent in a ten-minute build writes nothing to its transcript
// for the whole ten minutes.
//
// 30 minutes is chosen to sit far above that and far below the case the gate is
// for: the sessions that prompted this were detached and idle for one to six DAYS.
const REAP_CONTENT_ACTIVE_MS = 30 * 60 * 1000;

function reapEtmsForClosedSessions() {
  // The feature is off: every running ETM goes, and none of the conservatism
  // below applies. That conservatism exists because a wrongly-reaped project
  // vanishes from the statusline while someone is working in it — but here the
  // answer is not a guess about presence, it is a stated preference. Spawning
  // is gated too, so this does not fight ensureEtmForActiveProjects.
  //
  // The coordinator can only do this while it is itself running. `minimal` and
  // `proxy-only` stop it, so the same reap exists in scripts/apply-features.mjs
  // for the case where health goes off in the same change.
  const features = currentFeatures();
  if (features && features.lsl === false) {
    for (const [key, e] of Object.entries(currentState.lsl)) {
      if (!e || e.status !== 'running') continue;
      killEtmEntry(key, e, 'the lsl feature is off');
    }
    return;
  }

  const agenticDir = path.dirname(REPO_ROOT);
  let live;
  try {
    live = tmuxOpenProjectPaths(agenticDir);
  } catch {
    return; // cannot tell → reap nothing
  }
  // null is "could not tell" and is the only fail-open case. An EMPTY set is a
  // real answer — tmux responded and nothing is attached — and reaping on it is
  // the whole point of the gate: a crash that leaves every session detached is
  // precisely when every ETM should go. Treating empty as failure (as this did
  // until the gate landed, when empty could only mean failure) made the gate
  // no-op in its own headline scenario.
  if (live === null) {
    etmTrace(() => 'reap: SKIPPED ENTIRELY — could not read tmux (failing open)');
    return;
  }
  etmTrace(() => `reap: ${live.size} attached project path(s) with a live agent`);

  const now = Date.now();
  let openCode;
  try { openCode = openCodeFreshProjects(now); } catch { openCode = new Set(); }

  for (const [key, e] of Object.entries(currentState.lsl)) {
    // Each `continue` names itself, so a tick that reaps nothing says WHY per entry.
    if (!e || e.status !== 'running' || !e.projectPath) {
      etmTrace(() => `reap ${key}: skip — status=${e?.status} projectPath=${e?.projectPath ?? 'MISSING'}`);
      continue;
    }
    if (live.has(e.projectPath)) {
      etmTrace(() => `reap ${key}: skip — tmux session with a live agent at ${e.projectPath}`);
      continue;
    }
    if (openCode.has(e.projectPath)) {
      etmTrace(() => `reap ${key}: skip — fresh OpenCode session`);
      continue;
    }
    const ca = e.lastContentActivityTs || 0;
    if (ca > 0 && (now - ca) < REAP_CONTENT_ACTIVE_MS) {
      etmTrace(() => `reap ${key}: skip — content activity ${Math.round((now - ca) / 1000)}s ago`);
      continue;
    }

    killEtmEntry(key, e, 'session closed');
  }
}

/**
 * Stop one ETM and forget its heartbeat.
 *
 * Shared by the two reasons an ETM should go — its session closed, or `lsl` was
 * switched off — so both take the same care: SIGTERM rather than SIGKILL, so the
 * ETM's shutdown handler announces a clean stop, flushes any pending prompt set
 * and unregisters from PSM; and a `_reapedProjects` stamp, so the spawner does
 * not immediately undo the reap on a transcript that is still inside its
 * freshness window.
 *
 * @param {string} key heartbeat key, `etm-<pid>-<start>:project`
 * @param {object} e   the currentState.lsl entry
 * @param {string} why reason, logged verbatim
 */
function killEtmEntry(key, e, why) {
  // The ETM reports its own pid. Only an `etm-<pid>-` key embeds it; a launcher
  // SESSION_ID (`opencode-<pid>-<ts>`) embeds the LAUNCHER's, and killing that
  // aborted `coding` mid-startup.
  const m = /^etm-(\d+)-/.exec(key);
  const pid = Number.isInteger(e.pid) ? e.pid : (m ? parseInt(m[1], 10) : 0);
  if (pid > 0) {
    try { process.kill(pid, 'SIGTERM'); } catch { /* already gone */ }
  }
  delete currentState.lsl[key];
  if (e.projectName) {
    _reapedProjects.set(e.projectName, Date.now());
    // A reap is a DECISION, not a failure: the session went away, or `lsl` was
    // switched off. Keeping the expectation would turn every closed session
    // into a 'missing' alarm 90s later. The spawner re-creates it the moment
    // the project qualifies again.
    _etmExpected.delete(e.projectName);
  }
  log(`lsl: reaped ETM for '${e.projectName}' — ${why} (pid=${pid || 'unknown'})`, 'INFO');
}

/**
 * Refresh per-session LSL state staleness / eviction (D-10).
 * Called at every tick:
 *   - running session with heartbeat older than HEARTBEAT_STALENESS_MS → status='stopped'
 *   - stopped session older than EVICT_AFTER_STOPPED_MS → removed
 *   - lsl_by_project rollup recomputed
 */
function refreshLslStaleness() {
  const now = Date.now();
  for (const [sid, entry] of Object.entries(currentState.lsl)) {
    const age = now - entry.lastBeat;
    if (entry.status === 'running' && age > HEARTBEAT_STALENESS_MS) {
      entry.status = 'stopped';
      entry.stoppedAt = now;
    }
    if (
      entry.status === 'stopped' &&
      entry.stoppedAt &&
      (now - entry.stoppedAt) > EVICT_AFTER_STOPPED_MS
    ) {
      delete currentState.lsl[sid];
    }
  }
  // Recompute project rollup: a project is healthy iff ≥1 running session under that project.
  const rollup = {};
  for (const entry of Object.values(currentState.lsl)) {
    const name = entry.projectName || 'unknown';
    if (entry.status === 'running') {
      rollup[name] = 'healthy';
    } else if (!(name in rollup)) {
      rollup[name] = 'degraded';
    }
  }

  // Projects that SHOULD be beating and are not present at all.
  //
  // Everything above is derived from sessions that have heartbeated, so the one
  // failure it structurally cannot express is "no session ever appeared". A
  // project whose ETM crash-loops on startup produces no `lsl` entry, therefore
  // no rollup key, therefore no issue for any consumer — the statusline shows
  // [LSL🔴] from its own signals while the health line reads green. 'missing'
  // is that gap, and it enters through the SAME rollup every surface already
  // reads rather than a new field each of them would have to learn.
  for (const [name, exp] of [..._etmExpected]) {
    if (rollup[name] === 'healthy') { _etmExpected.delete(name); continue; }
    // Present but unhealthy ('degraded') is already reported by every consumer,
    // and the expectation is deliberately KEPT: if that stopped session is later
    // evicted (EVICT_AFTER_STOPPED_MS) the project falls out of the rollup
    // entirely, and this is what catches it on the way down.
    if (name in rollup) continue;
    if (now - exp.since > ETM_MISSING_MS) rollup[name] = 'missing';
  }

  currentState.lsl_by_project = rollup;
}

/**
 * Run all health checks. Updates currentState in place. Per-check errors are
 * isolated so one failing check does not corrupt other slices. SPEC R6: any
 * unhandled error in a slice surfaces as 'unknown' for that slice — never
 * 'healthy'.
 *
 * Slice coverage:
 *   - container.healthcheck — Docker `.State.Health.Status` passthrough (R7)
 *   - lsl / lsl_by_project — staleness pass + project rollup (D-10)
 *   - services — PSM-tracked host services
 *   - databases — PSM checkDatabaseHealth aggregate
 *   - per-rule entries (databases/services/processes/files) via forEachEnabledRule
 */
// ---------------------------------------------------------------------------
// Network environment detection — single source of truth
// ---------------------------------------------------------------------------
// Cadence: networkProbeIntervalMs() (lib/network/location-probe.mjs).


// REACHABILITY_HOST (plain internet, probed direct), PROXY_PROBE_HOST (a host
// the corporate proxy has to carry — what "proxydetox forwards" means) and PAC_HOST
// (the one name that means "corporate": its DNS, its latency, and the heal
// decision's proxied corporate probe) come from lib/network/location-probe.mjs,
// shared with glass's status line.

// Sleep/wake detection. A tick gap over 3x TICK_MS is a real sleep only when
// the wall clock ran ahead of the monotonic clock (which stops while the host
// sleeps). Otherwise the host was awake and this process just was not run —
// low-power throttling, CPU starvation — and forcing an immediate network
// re-probe then only piles more work onto a starving loop. See
// lib/network/tick-gap.mjs.
let lastTickTimestamp = Date.now();
let lastTickMono = process.hrtime.bigint();
function detectWakeFromSleep() {
  const now = Date.now();
  const mono = process.hrtime.bigint();
  const { kind, sleptMs } = classifyTickGap({
    wallGapMs: now - lastTickTimestamp,
    monoGapMs: Number(mono - lastTickMono) / 1e6,
    tickMs: TICK_MS,
  });
  const gap = now - lastTickTimestamp;
  lastTickTimestamp = now;
  lastTickMono = mono;
  if (kind === 'sleep') {
    log(`network: detected wake from sleep (slept≈${Math.round(sleptMs/1000)}s, gap=${Math.round(gap/1000)}s) — forcing immediate probe`, 'INFO');
    // Clear last_probe_end to force immediate re-probe
    currentState.network.last_probe_end = null;
    return true;
  }
  if (kind === 'stall') {
    log(`network: event loop stalled ${Math.round(gap/1000)}s without a sleep (host throttled?) — not forcing a re-probe`, 'WARN');
  }
  return false;
}

/**
 * Detect network location and proxy status — INDEPENDENTLY.
 *
 * N (network location): Where am I physically?
 *   - 'corporate' = on BMW corporate LAN (office Wi-Fi/Ethernet)
 *   - 'vpn'       = connected to BMW VPN from outside
 *   - 'open'      = home/public internet, no corporate access
 *   Detection: Cisco Secure Client VPN CLI (definitive) + DNS probe (fallback).
 *   NEVER depends on whether local proxy is running.
 *
 * P (proxy status): Is the local proxy active and functional?
 *   - Running = port 3128 listening AND proxy env vars set (user intent)
 *   - Functional = can actually proxy traffic (semantic probe elsewhere)
 *   NEVER influences N.
 */
async function pollNetworkStatus() {
  const netState = currentState.network;

  // ── P: Proxy status (independent of N) ──────────────────────────────────
   const proxyEnvSet = !!(process.env.http_proxy || process.env.https_proxy ||
                         process.env.HTTP_PROXY || process.env.HTTPS_PROXY);
   const portListening = await probePortListening();

   // P: "Is proxy enabled?" — determined by user intent (the persistent toggle in ~/.bash_profile
   // written by ~/proxy.sh aka `px`). proxydetox is a launchctl daemon that's always running,
   // so port 3128 alone doesn't indicate intent. The bash_profile line is the ground truth:
   //   "http_proxy=..."  → enabled (user ran `px` to enable)
   //   "#http_proxy=..." → disabled (user ran `px` to disable)
   const proxyEnabledByUser = readProxyEnabledByUser();

    // Auto-heal: detect and fix two failure modes:
    //   1. Port dead (stale socket after sleep/wake) — portListening=false
    //   2. Port alive but proxy broken (Proxydetox confused after VPN disconnect / network change)
    //      — portListening=true but functional probe fails
    let effectivePortListening = portListening;
    let proxyFunctional = false;
    let functionalFailConfirmed = false;  // debounced outage flag (see hysteresis block)

    // 2026-07-25: agent sessions are pinned to the local adaptive proxy
    // (127.0.0.1:3128 with --direct-fallback; see detect-network.sh
    // configure_proxy_if_needed) — so the daemon must be probed and healed
    // ALWAYS, independent of the user's px env toggle. proxyEnabledByUser is
    // still reported (proxy_enabled_by_user) but no longer gates health.
    {
      // Functional probe: actually try to proxy a request (not just TCP connect)
      if (portListening) proxyFunctional = await probeProxyFunctional();
      // A forwarding proxy settles the change: nothing is owed to it any more.
      if (proxyFunctional) netState.class_change_heal_due = false;

      // ── Hysteresis / debounce (2026-07-17) ────────────────────────────────
      // A single transient curl failure (proxy busy, network jitter, in-flight
      // TLS reset) must NOT flip the badge to P:OFF or trigger a disruptive
      // proxydetox kickstart — that kickstart drops live connections, making
      // the NEXT probe fail too, which self-reinforces into the ON/OFF/ON
      // oscillation the status line showed. We only treat the proxy as
      // "confirmed broken" after N consecutive raw functional failures.
      //
      // A dead port (TCP connect refused) is a HARD, unambiguous signal —
      // proxydetox is genuinely not listening — so it is NOT debounced.
      // (FUNCTIONAL_FAIL_THRESHOLD and the counting rule: lib/network/location-probe.mjs.)
      // Floor on how often a proxydetox heal may restart the LLM proxy. Restarting
      // it drops every in-flight request and leaves :12435 refusing connections for
      // ~10s, so it must stay a rare corrective action rather than something that
      // can ride a repeating heal loop.
      const LLM_PROXY_RESTART_MIN_INTERVAL_MS = 10 * 60 * 1000;
      netState.consecutive_functional_failures = countFunctionalFailures({
        raw: proxyFunctional, portListening, failures: netState.consecutive_functional_failures,
      });
      functionalFailConfirmed =
        (netState.consecutive_functional_failures || 0) >= FUNCTIONAL_FAIL_THRESHOLD;

      // ── Cause classification (2026-08-30) ─────────────────────────────────
      // The decision used to be `!portListening || functionalFailConfirmed`,
      // i.e. made entirely from ONE signal: a proxied request to an external
      // host. That signal is false whenever proxydetox is healthy and the
      // network behind it is not — and the response, a kickstart, cannot fix a
      // network-side cause. It logged `(network change?)`, and the `?` was the
      // whole problem: on 2026-08-30 09:35 the socket was bound throughout,
      // the daemon was never at fault, and three `coding --pi` launches failed
      // during the heal window.
      //
      // Two extra probes run ONLY once the cheap signals have already failed
      // (neededProbes), so the steady state costs nothing:
      //   direct   — the same external host BYPASSING the proxy. Proves whether
      //              the host has internet at all; valid on every network.
      //   internal — a corporate host THROUGH the proxy. Proves the daemon is
      //              still accepting, resolving and forwarding.
      // `--noproxy ''` is required on the internal probe: NO_PROXY contains
      // .bmwgroup.net, which would otherwise bypass the very path under test.
      //
      // CONCURRENT, and on a tight budget. pollNetworkStatus() has a 15s
      // watchdog and has been tripping it since 2026-08-24 (4-68 times a day).
      // Running these two sequentially at the same 8s budget as the functional
      // probe above put the worst case at ~24s — and they only run in the
      // FAILING branch, so they would blow the watchdog exactly when the
      // coordinator is most needed. Measured: 82 timeouts in the hour that
      // version ran, against 2 in the hour before. Same class of fault this
      // whole change set out to fix, so: Promise.all, 3s each.
      const curlOk = async (args) => {
        try {
          const { stdout } = await execFileAsync('curl', [
            '-s', '--connect-timeout', '2', '--max-time', '3',
            '-o', '/dev/null', '-w', '%{http_code}', ...args,
          ], { timeout: 4000 });
          return /^[23]\d\d$/.test(stdout.trim());
        } catch { return false; }
      };
      const probes = neededProbes({ portListening, proxiedExternalOk: proxyFunctional });
      const [directExternalOk, proxiedInternalOk] = await Promise.all([
        probes.direct
          ? curlOk(['--noproxy', '*', `https://${REACHABILITY_HOST}`])
          : Promise.resolve(null),
        probes.internal
          ? curlOk(['--noproxy', '', '-x', 'http://127.0.0.1:3128', `http://${PAC_HOST}/`])
          : Promise.resolve(null),
      ]);

      // netState.location is the PREVIOUS poll's verdict — it is recomputed
      // further down this same function. That is deliberate and harmless: it
      // only ever appears in the indeterminate log line, never in a heal/no-heal
      // branch, so a stale value cannot change what we do.
      const healVerdict = decideProxydetoxHeal({
        portListening,
        proxiedExternalOk: proxyFunctional,
        directExternalOk,
        proxiedInternalOk,
        location: netState.location || null,
        // An OS network change, or a demotion the hysteresis is still
        // confirming: either way a failed proxied request is the network's.
        networkChanging: networkChangeRecent(netState.last_network_change_at)
          || (netState.location_demotion_pending || 0) > 0,
        // Owed once per open ↔ corporate/VPN change, within 3 min of it, once
        // the new location is settled (no demotion still being confirmed).
        staleAfterChange: netState.class_change_heal_due
          && (netState.location_demotion_pending || 0) === 0
          && Number.isFinite(netState.class_change_at) && Date.now() - netState.class_change_at < 3 * 60_000,
        // Fresh, not last poll's: klist -s is local and instant, and a ticket
        // that has just landed must stop this rule at once.
        kerberosTicket: await probeKerberosTicket(),
        sinceLastKickMs: Number.isFinite(netState.last_proxydetox_kick_at)
          ? Date.now() - netState.last_proxydetox_kick_at : null,
        consecutiveFailures: netState.consecutive_functional_failures || 0,
        failureThreshold: FUNCTIONAL_FAIL_THRESHOLD,
      });
      netState.proxy_heal_cause = healVerdict.cause;
      netState.proxy_heal_reason = healVerdict.reason;

      const needsKickstart = healVerdict.heal;
      if (!needsKickstart && !proxyFunctional && portListening) {
        log(`network: proxy probe failing but NOT healing — cause=${healVerdict.cause}: ${healVerdict.reason}`, 'WARN');
      }
      if (needsKickstart) {
        netState.class_change_heal_due = false;
        // Stamped BEFORE the exec: a kickstart that times out has usually still
        // been dispatched, and the cooldown must cover it either way.
        netState.last_proxydetox_kick_at = Date.now();
        try {
          // launchd on macOS, the systemd user unit on Linux / WSL. Not one we
          // can restart (a cntlm, a hand-started binary): say so and leave it —
          // the stamp above keeps this from repeating every poll.
          const restart = await restartProxydetox();
          if (restart.action !== 'restarted') {
            log(`network: proxydetox heal wanted (cause=${healVerdict.cause}) but not possible here — ${restart.detail}`, 'WARN');
            throw Object.assign(new Error(restart.detail), { unmanaged: true });
          }
          log(`network: restarting proxydetox (${restart.how}) — cause=${healVerdict.cause}: ${healVerdict.reason}`, 'WARN');
          // Re-check after kickstart (give it 2s to bind + initialize)
          await new Promise(r => setTimeout(r, 2000));
          // Re-probe: port check
          const portNow = await new Promise(resolve => {
            const sock = net.connect({ host: '127.0.0.1', port: 3128, timeout: 2000 });
            sock.once('connect', () => { sock.destroy(); resolve(true); });
            sock.once('error', () => resolve(false));
            sock.once('timeout', () => { sock.destroy(); resolve(false); });
          });
          if (portNow) {
            // Re-probe: functional check — the same probe that judged it broken.
            try {
              if (!(await probeProxyFunctional())) throw new Error('not functional');
              proxyFunctional = true;
              log('network: proxydetox auto-healed — port 3128 listening and functional', 'INFO');
              // Force immediate semantic re-probe and LLM proxy restart on next tick
              // so the status line updates within 5-10s, not 60s
              currentState.proxy.last_probe_end = null;  // force immediate semantic re-probe
              currentState.proxy.consecutive_failures = 0;
              netState.consecutive_functional_failures = 0;  // heal confirmed — clear debounce
            } catch {
              proxyFunctional = false;
              log('network: proxydetox kickstarted — port listening but still not functional', 'WARN');
            }
            // Also restart the LLM proxy — its HTTP connections are stale after a
            // network change.
            //
            // ONLY when the heal actually SUCCEEDED. This block used to sit outside
            // the try/catch above, so it fired on every heal ATTEMPT — including the
            // failing ones — while logging "after proxydetox auto-heal" when no heal
            // had occurred. Off-corp that probe can never succeed (proxydetox is the
            // corporate proxy and the reachability host is unreachable from home), so
            // the coordinator restarted the LLM proxy every ~35s, indefinitely.
            //
            // Observed 2026-08-16: seven restarts in four minutes, each opening a
            // ~10s window where :12435 refuses connections — long enough to break a
            // dashboard fetch (ERR_CONNECTION_REFUSED on /api/llm/routing) and to
            // abort in-flight agent calls mid-turn.
            //
            // Debounced as well: even a genuinely repeated heal must not restart the
            // LLM proxy more than once per LLM_PROXY_RESTART_MIN_INTERVAL_MS. A
            // restart is not free — it drops every in-flight request.
            const nowMs = Date.now();
            if (!proxyFunctional) {
              log('network: proxydetox heal did NOT restore function — leaving the LLM proxy alone (restarting it would not help)', 'WARN');
            } else if (nowMs - (netState.last_llm_proxy_restart_at || 0) < LLM_PROXY_RESTART_MIN_INTERVAL_MS) {
              const agoS = Math.round((nowMs - netState.last_llm_proxy_restart_at) / 1000);
              log(`network: skipping LLM proxy restart — last one was ${agoS}s ago (min interval ${LLM_PROXY_RESTART_MIN_INTERVAL_MS / 1000}s)`, 'INFO');
            } else if (await nudgeProxyEgress('proxydetox auto-healed', { reset: true })) {
              // Preferred: the proxy drops its pooled connections to the old
              // proxydetox and re-decides egress in place. A restart closes
              // :12435 for the whole boot — 2026-12-19, on a throttled host,
              // that was ~2 minutes of ECONNREFUSED for every claude session.
              log('network: LLM proxy egress connections reset after proxydetox auto-heal (no restart)', 'INFO');
            } else {
              // Fallback for a proxy build without ?reset=1, or one that did not
              // answer. Through daemons.mjs, so the same restart is a systemctl
              // call on Linux.
              const r = await restartDaemon('llm-cli-proxy');
              if (r.ok) {
                netState.last_llm_proxy_restart_at = nowMs;
                log('network: LLM proxy restarted after proxydetox auto-heal (stale connections)', 'INFO');
              } else {
                log(`network: LLM proxy restart ${r.action}: ${r.detail || r.reason || 'failed'}`, 'WARN');
              }
            }
          } else {
            log('network: proxydetox kickstart failed — port still dead', 'WARN');
          }
          effectivePortListening = portNow;
        } catch (e) {
          // `kickstart -k` and `systemctl restart` both block until the old
          // daemon has stopped, which on a network change can outlast the 5s
          // budget. The restart is still under way then — the cooldown in
          // decideProxydetoxHeal() keeps the next polls from killing it — so
          // that is not an error. Unmanaged: nothing was done, so the port is
          // as it was observed.
          if (!e.unmanaged) {
            log(e.killed
              ? 'network: proxydetox restart still landing after 5s — leaving it to finish'
              : `network: proxydetox restart error: ${e.message}`, e.killed ? 'WARN' : 'ERROR');
            effectivePortListening = false;
          }
        }
      }
    }

    // proxy_running = the daemon actually owns :3128 (truth, not intent).
    // The px env toggle is reported separately as proxy_enabled_by_user.
    netState.proxy_running = effectivePortListening;
    // Debounced functional badge: a live probe pass reports true immediately;
    // a raw miss holds the previous value until FUNCTIONAL_FAIL_THRESHOLD
    // consecutive misses confirm the outage. Prevents single-blip P:OFF flaps.
    netState.proxy_functional = publishedFunctional({
      raw: proxyFunctional, confirmed: functionalFailConfirmed, portListening: effectivePortListening,
      previous: netState.proxy_functional,
    });
    netState.proxy_port_listening = effectivePortListening;  // raw: is proxydetox daemon alive?
    netState.proxy_env_set = proxyEnvSet;           // track separately for debugging
    netState.proxy_enabled_by_user = proxyEnabledByUser;  // the persistent toggle

  // ── N: Network location (independent of P) ─────────────────────────────
  // Strategy: 3 probes (no utun — not a signal any more).
  //   1. Cisco Secure Client VPN CLI — definitive "vpn" signal
  //   2. BMW PAC DNS resolution — corporate DNS reachable (VPN or on site)
  //   3. TCP latency to the PAC host — < 100 ms on site ("corporate"), else "vpn"

  // Signal 1: Cisco VPN state (most reliable). Signal 2: the PAC host resolves
  // (corporate DNS; dig, not Node's cached resolver). Signal 3, only when PAC
  // resolves and the CLI said nothing: TCP latency separates on-site from VPN.
  // Probes and the verdict rule: lib/network/location-probe.mjs.
  const vpnConnected = await probeVpnConnected();
  const pacResolved = await probePacResolves();
  let onPhysicalCN = false;
  if (pacResolved && !vpnConnected) {
    onPhysicalCN = await probePacOnSite({
      onLatency: (ms) => log(`network: PAC TCP latency=${ms}ms (threshold=100ms)`, 'DEBUG'),
    });
  }

  // Determine location from signals (N is NEVER influenced by proxy/port state)
  const observedLocation = classifyLocation({ vpnConnected, pacResolved, onPhysicalCN });

  // Publish the SETTLED verdict, not the raw one — one lost DNS packet must not
  // read as "left the building". Rules and rationale in
  // lib/network/location-hysteresis.mjs; the counter lives here, in state, so a
  // pending demotion is visible in /health/state instead of hidden in a module
  // global. 0 whenever nothing is pending, which is the common case.
  const previousLocation = netState.location;
  const settled = settleLocation({
    observed: observedLocation,
    previous: previousLocation,
    pending: netState.location_demotion_pending,
    networkChanged: networkChangeRecent(netState.last_network_change_at),
  });
  netState.location = settled.location;
  netState.location_demotion_pending = settled.pending;

  // The network class just changed (VPN on/off, office ↔ home). Tell the LLM
  // proxy now, so it re-decides its egress within a second instead of riding a
  // dead route for up to its 30s recheck. netState IS currentState.network, so
  // the verdict the proxy reads back from /health/state is already this one.
  const fromClass = classifyNetClass(previousLocation);
  const toClass = classifyNetClass(netState.location);
  if (fromClass && toClass && fromClass !== toClass) {
    nudgeProxyEgress(`host location ${previousLocation} -> ${netState.location}`);
    // proxydetox does not recover from a class change on its own; the next
    // poll restarts it once if it still does not forward (rule 3b).
    netState.class_change_at = Date.now();
    netState.class_change_heal_due = true;
  }

  // The corporate proxy's login. Cheap (klist -s, no network), so every poll;
  // shown only on CN / VPN (networkBadge K:NO).
  const kerberosTicket = await probeKerberosTicket();
  const onCorp = netState.location === 'corporate' || netState.location === 'vpn';
  // Also on arrival: a ticket that expired overnight off-corp was already
  // `false` before VPN came up, so a change-only log never said so.
  const justArrived = onCorp && !(previousLocation === 'corporate' || previousLocation === 'vpn');
  if ((netState.kerberos_ticket !== kerberosTicket || justArrived) && onCorp) {
    log(`network: Kerberos ticket ${kerberosTicket === true ? 'present' : kerberosTicket === false ? 'MISSING — the corporate proxy will refuse tunnels (renew: kinit or the Kerberos SSO menu)' : 'unknown'}`, kerberosTicket === false ? 'WARN' : 'INFO');
  }
  netState.kerberos_ticket = kerberosTicket;
  // No ticket on CN / VPN: ask the SSO extension for one now rather than wait
  // the ~2 min it took on its own (2026-10-14). Every 2 min at most — a
  // request either lands in ~12s or is showing the user a login dialog.
  if (onCorp && kerberosTicket === false
      && !(Date.now() - (netState.last_kerberos_request_at || 0) < 120_000)) {
    netState.last_kerberos_request_at = Date.now();
    requestKerberosTicket().then((realms) => {
      if (realms.length) log(`network: asked the Kerberos SSO extension for a ticket (${realms.join(', ')})`, 'INFO');
    }).catch(() => {});
  }

   log(`network: location=${netState.location} (vpnCli=${vpnConnected}, pac=${pacResolved}, physCN=${onPhysicalCN}, px=${effectivePortListening}, envSet=${proxyEnvSet})`, 'DEBUG');

  // A hold is the interesting event and it changes nothing observable, so it
  // has to say so itself — otherwise the only trace of a swallowed blip is a
  // log line that looks identical to a quiet tick.
  if (settled.held) {
    log(`network: probe says 'open' but holding '${settled.location}' `
      + `(${settled.pending}/${OPEN_DEMOTION_CONFIRM_TICKS} confirmations) — `
      + 'a single failed PAC lookup is not a network change', 'INFO');
  }

   // Auto-manage proxy env vars in THIS process based on user intent (bash_profile toggle):
   // - User enabled proxy (px) + port listening → set env vars so our probes use proxy
   // - User disabled proxy → clear env vars so our probes go direct
   const onCorporateNet = netState.location === 'corporate' || netState.location === 'vpn';
    // 2026-07-25: follow the DAEMON, not the px env toggle — the local
    // adaptive proxy is correct in every network state (--direct-fallback),
    // so the coordinator's own probes route through it whenever it's alive.
    if (effectivePortListening && netState.proxy_functional && !proxyEnvSet) {
     const proxyUrl = 'http://127.0.0.1:3128';
     process.env.http_proxy = proxyUrl;
     process.env.https_proxy = proxyUrl;
     process.env.HTTP_PROXY = proxyUrl;
     process.env.HTTPS_PROXY = proxyUrl;
     log(`network: auto-enabled proxy env vars (local adaptive proxy alive on :3128)`, 'INFO');
   } else if (!effectivePortListening && proxyEnvSet) {
     delete process.env.http_proxy;
     delete process.env.https_proxy;
     delete process.env.HTTP_PROXY;
     delete process.env.HTTPS_PROXY;
     log(`network: auto-disabled proxy env vars (local proxy :3128 not listening)`, 'INFO');
   }

   // 5. Proxy functional status is ALREADY computed above with hysteresis /
   // debounce (see the "consecutive_functional_failures" block). Do NOT
   // re-probe here — a second single-shot probe (previously CONNECT to
   // api.github.com:443) would OVERWRITE the debounced value with a raw,
   // un-debounced result, re-introducing the exact P:ON/OFF/ON oscillation
   // the debounce exists to prevent. netState.proxy_functional is left as
   // set above.

  // 6. Can we reach the internet?
  // Strategy: on corporate/vpn, try via proxy; on open, try direct.
  // Always try direct as fallback if proxy path fails.
  netState.internet_reachable = await new Promise(resolve => {
    const tryDirect = () => {
      const req = https.get(`https://${REACHABILITY_HOST}/`, { timeout: 5000 }, res => {
        res.resume();
        resolve(res.statusCode < 500);
      });
      req.on('error', () => resolve(false));
      req.on('timeout', () => { req.destroy(); resolve(false); });
    };

    if (netState.proxy_functional) {
      // Try via proxy first, fall back to direct
      const proxyReq = http.request({
        host: '127.0.0.1', port: 3128,
        method: 'CONNECT', path: `${REACHABILITY_HOST}:443`,
        timeout: 5000
      });
      proxyReq.on('connect', (res) => {
        resolve(res.statusCode === 200);
        proxyReq.destroy();
      });
      proxyReq.on('error', () => tryDirect());
      proxyReq.on('timeout', () => { proxyReq.destroy(); tryDirect(); });
      proxyReq.end();
    } else {
      tryDirect();
    }
  });

  netState.last_probe_end = new Date().toISOString();

  // NOTE: this function must NOT write currentState.proxy.networkMode.
  //
  // It used to, "for backwards compat for dashboard", translating the host
  // location into the proxy's field. That made two loops write one field in two
  // vocabularies: this one put `vpn` there, pollProxyMode() put the proxy's own
  // `corporate` there, and the flip detector read one as the predecessor of the
  // other and restarted the proxy every 60s for as long as the laptop stayed on
  // the VPN. No consumer ever read the value — combined-status-line.js only
  // passes it through, and the dashboard has a type for it and no renderer.
  //
  // The field means "what the proxy says about itself" (see its declaration in
  // the state shape). pollProxyMode() is its only writer. The host's own view
  // is netState.location, and evaluateProxyStaleness() is what compares them.

   log(`network: location=${netState.location} proxy_enabled=${proxyEnabledByUser} port_listening=${effectivePortListening} proxy_running=${netState.proxy_running} proxy_functional=${netState.proxy_functional} internet=${netState.internet_reachable}`);
}

// ---------------------------------------------------------------------------
// Graph integrity — structural-anchor invariant
// ---------------------------------------------------------------------------
// Deliberately slow: the audit reads every entity and every relation. At the
// 5s tick that would be a self-inflicted load test on obs-api, and the answer
// changes on the timescale of consolidation runs, not seconds.
const GRAPH_INTEGRITY_INTERVAL_MS = parseInt(
  process.env.HEALTH_GRAPH_INTEGRITY_INTERVAL_MS || String(10 * 60_000), 10);

// Arms the parent-metadata invariant to drive `status`. Off by default: the
// counter is report-only until a backfill has driven the historical population
// down, because arming it on day one flips the slice to degraded and holds it
// there, which trains everyone to ignore it.
const GRAPH_PARENT_STRICT = process.env.HEALTH_GRAPH_PARENT_STRICT === '1';

async function pollGraphIntegrity() {
  const now = Date.now();
  const last = pollGraphIntegrity._lastRunAt ?? 0;
  if (now - last < GRAPH_INTEGRITY_INTERVAL_MS) return; // not due yet
  // Skip while consolidation is hammering obs-api — a heavyweight read there
  // competes with the write path, and a timeout would be reported as a graph
  // problem when it is a scheduling one.
  if (typeof obsApiBusyNow === 'function' && obsApiBusyNow()) return;
  pollGraphIntegrity._lastRunAt = now;

  try {
    const audit = await fetchAndAudit(OBS_API_URL, { timeoutMs: 30_000 });
    // SEPARATE counters, deliberately. The edge invariant (does anything
    // CONTAIN this row) and the metadata invariant (does it declare a parent
    // that exists) are different questions; folding the second into
    // `unanchored` would redefine what `healthy` means here. On the day this
    // shipped 749 rows failed the metadata one, so it is REPORT-ONLY until a
    // backfill lands — HEALTH_GRAPH_PARENT_STRICT=1 arms it without a code
    // change.
    const parentViolations = audit.parents.missingParent + audit.parents.danglingParent;
    // The parent-EDGE invariant drives status from the start: the viewer draws
    // a violating row floating, the repair fixes all of them, and the UKB
    // causes are fixed at the source (wave-controller) — a new one is news.
    const unlinkedParent = audit.parentEdges.unlinked;
    currentState.graph_integrity = {
      status: audit.unanchored === 0 && unlinkedParent === 0 && (!GRAPH_PARENT_STRICT || parentViolations === 0)
        ? 'healthy'
        : 'degraded',
      unlinked_parent: unlinkedParent,
      unlinked_parent_by_class: audit.parentEdges.byClass,
      unanchored: audit.unanchored,
      orphans: audit.orphans,
      stranded: audit.stranded,
      by_class: audit.byClass,
      missing_parent: audit.parents.missingParent,
      dangling_parent: audit.parents.danglingParent,
      parent_by_class: audit.parents.byClass,
      parent_strict: GRAPH_PARENT_STRICT,
      last_probe_end: new Date().toISOString()
    };
    if (parentViolations > 0) {
      // A SECOND, separate line — never merged into the unanchored WARN below.
      // The two numbers count different things and reading them as one total
      // is exactly the confusion this split exists to prevent.
      log(`graph_integrity: ${audit.parents.missingParent} row(s) without `
        + `metadata.parentEntityName, ${audit.parents.danglingParent} naming a `
        + `parent that is not in the graph (of ${audit.parents.checked} checked) `
        + `${JSON.stringify(audit.parents.byClass)}`,
        GRAPH_PARENT_STRICT ? 'WARN' : 'INFO');
    }
    if (unlinkedParent > 0) {
      log(`graph_integrity: ${unlinkedParent} row(s) with no edge from their declared parent `
        + `${JSON.stringify(audit.parentEdges.byClass)} (e.g. `
        + `${audit.parentEdges.rows.slice(0, 3).map((r) => `${r.parentEntityName} -> ${r.name}`).join(', ')}) — `
        + `repair with scripts/anchor-unstructured-entities.mjs --apply`, 'WARN');
    }
    if (audit.unanchored > 0) {
      log(`graph_integrity: ${audit.unanchored} row(s) without a structural edge `
        + `(${audit.orphans} orphaned, ${audit.stranded} stranded) `
        + `${JSON.stringify(audit.byClass)} — repair with `
        + `scripts/anchor-unstructured-entities.mjs --apply`, 'WARN');
    }
  } catch (err) {
    // SPEC R6: never substitute 'healthy'. An unreachable store says nothing
    // about the invariant, so the slice says exactly that.
    currentState.graph_integrity = {
      ...currentState.graph_integrity,
      status: 'unreachable',
      reason: err.message,
      last_probe_end: new Date().toISOString()
    };
  }
}

async function runAllChecks() {
  // Detect sleep/wake transitions — forces immediate network re-probe
  detectWakeFromSleep();

  // ----- Network environment detection (every 15s, 5s if proxy is broken, 5 min while nobody is at the machine) -----
  const _netProbeAge = currentState.network.last_probe_end
    ? Date.now() - new Date(currentState.network.last_probe_end).getTime()
    : Infinity;
  // Faster while the corporate path is broken (healing, or a ticket on its way).
  const _effectiveProbeInterval = networkProbeIntervalMs(currentState.network, { away: humanPresentByHid() === false });
  if (_netProbeAge >= _effectiveProbeInterval) {
    try {
      // Hard ceiling: pollNetworkStatus must complete within 15s or we abandon it.
      // This prevents a single hanging socket/DNS from freezing the entire runAllChecks loop.
      await Promise.race([
        pollNetworkStatus(),
        new Promise((_, reject) => setTimeout(() => reject(new Error('pollNetworkStatus timed out after 15s')), 15_000)),
      ]);
    } catch (err) {
      log(`network probe threw: ${err.message}`, 'ERROR');
      currentState.network.last_probe_end = new Date().toISOString();
    }
  }

  // ----- Container healthcheck (SPEC R7) -----
  try {
    currentState.container = pollDockerHealth();
  } catch (err) {
    log(`container check threw: ${err.message}`, 'ERROR');
    currentState.container = { healthcheck: 'unknown', last_probe_end: null };
  }

  // ----- LSL staleness + project rollup (signals were ingested between ticks) -----
  try {
    const lslMode = shouldInject('lsl');
    if (lslMode === 'throw') {
      throw new Error('forced (shouldInject lsl=throw)');
    }
    if (lslMode === 'fail') {
      // Mark every project rollup as 'unknown' (SPEC R6) and skip refresh.
      const rollup = {};
      for (const e of Object.values(currentState.lsl)) {
        rollup[e.projectName || 'unknown'] = 'unknown';
      }
      currentState.lsl_by_project = rollup;
    } else {
      reapEtmsForClosedSessions();
      refreshLslStaleness();
    }

    // Derive enhanced_transcript_monitor service status from lsl entries.
    // ETM only POSTs lsl_heartbeat signals (not service_status), so the rule
    // entry stays 'unknown' forever otherwise. ETM is healthy iff at least one
    // lsl entry is fresh (running). This is the cheapest way to surface
    // "something is heart­beating" as the ETM service indicator without
    // changing the ETM signal contract.
    const etmIdx = currentState.services.findIndex(s => s.name === 'enhanced_transcript_monitor');
    const anyRunning = Object.values(currentState.lsl).some(e => e.status === 'running');
    const mostRecent = Object.values(currentState.lsl)
      .reduce((m, e) => (e.lastBeat || 0) > (m || 0) ? e.lastBeat : m, 0);
    const etmEntry = {
      name: 'enhanced_transcript_monitor',
      status: anyRunning ? 'running' : (mostRecent ? 'stopped' : 'unknown'),
      last_seen: mostRecent || null,
      derived_from: 'lsl_heartbeats'
    };
    if (etmIdx >= 0) currentState.services[etmIdx] = etmEntry;
    else currentState.services.push(etmEntry);

    // Safety net: ensure an ETM is running for every project with an
    // actively-written Claude transcript. Phase 33 removed the legacy
    // per-project LSL coordinator that used to spawn these; without this
    // sweep, any session not launched via `bin/coding` (e.g. VS Code's
    // Claude extension, or one whose ETM died) leaves no heartbeats in
    // lsl_by_project and the statusline cannot render its label. Internally
    // rate-limited to once per 30s; safe to call every tick.
    try {
      ensureEtmForActiveProjects();
    } catch (err) {
      log(`ETM safety-net spawn threw: ${err.message}`, 'ERROR');
    }
  } catch (err) {
    log(`lsl refresh threw: ${err.message}`, 'ERROR');
    // Mark every project rollup as 'unknown' on failure (SPEC R6).
    const rollup = {};
    for (const e of Object.values(currentState.lsl)) {
      const name = e.projectName || 'unknown';
      rollup[name] = 'unknown';
    }
    currentState.lsl_by_project = rollup;
  }

  // ----- LSL canonical time-window (Phase 36-01, cheap clock-only compute) -----
  // Publishes currentState.lsl_meta.current_window as the single source of truth
  // for 'which HHMM-HHMM window are we in right now?'. Wave 1 is observation-only;
  // statusline and dashboard continue computing locally (CONTEXT.md "Out of scope").
  //
  // CRITICAL: always go through utcToLocalTime() first. Passing a bare new Date()
  // into getTimeWindow() would read .getHours() in launchd's default UTC, drifting
  // the published window from the statusline-side computation by the project TZ
  // offset (PATTERNS.md Section 1 landmine #2 — would be 1-2h off in Europe/Berlin).
  //
  // SPEC R6: on any throw, set the field to literal 'unknown' — never
  // substitute synthetic 'healthy' or a last-good cached value.
  try {
    const local = utcToLocalTime(new Date());
    currentState.lsl_meta.current_window = getTimeWindow(local);
  } catch (err) {
    log(`lsl current_window compute threw: ${err.message}`, 'ERROR');
    currentState.lsl_meta.current_window = 'unknown';
  }

  // ----- Knowledge pipeline freshness (drives [📚] statusline badge) -----
  try {
    await pollKnowledgePipeline();
  } catch (err) {
    log(`knowledge_pipeline probe threw: ${err.message}`, 'ERROR');
    currentState.knowledge_pipeline = {
      status: 'unreachable',
      reason: err.message,
      lastObservationAt: null,
      lastDigestAt: null,
      lastInsightAt: null,
      totals: null,
      last_probe_end: new Date().toISOString()
    };
  }

  // ----- Graph integrity: structural-anchor invariant (slow interval) -----
  try {
    await pollGraphIntegrity();
  } catch (err) {
    log(`graph_integrity probe threw: ${err.message}`, 'ERROR');
    currentState.graph_integrity = {
      ...currentState.graph_integrity,
      status: 'unreachable',
      reason: err.message,
      last_probe_end: new Date().toISOString()
    };
  }

  // ----- Sub-agent capture aggregation (Phase 51 Plan 11) -----
  // Reads heartbeat files via lib/lsl/registry-reader.mjs + sweep state file
  // and stamps currentState.sub_agent_capture. Defensive — never throws even
  // when registry-reader / files are missing (status falls through to
  // 'unknown' / 'degraded' instead).
  try {
    await pollSubAgentCapture();
  } catch (err) {
    log(`sub_agent_capture probe threw: ${err.message}`, 'ERROR');
    currentState.sub_agent_capture = {
      status: 'unknown',
      reason: err.message,
      live_registrations: {
        claude: { running: 0, last_heartbeat_age_ms: null },
        opencode: { running: 0, last_heartbeat_age_ms: null },
        copilot: { running: 0, last_heartbeat_age_ms: null }
      },
      last_sweep_at: null,
      last_sweep_summary: null,
      registry_size: 0,
      copilot_lsl_incomplete_marker: true,
      last_probe_end: new Date().toISOString()
    };
  }

  // ----- Proxy network mode (every tick — Plan 34-02 R2; Plan 34-03 adds flap kickstart) -----
  try {
    await pollProxyMode();
  } catch (err) {
    log(`proxy networkMode probe threw: ${err.message}`, 'ERROR');
    currentState.proxy.networkMode = 'unknown';
  }

  // ----- Proxy staleness vs authoritative host location (network-switch heal) -----
  // pollProxyMode (above) only catches changes in the proxy's OWN self-report,
  // which is frozen at proxy startup. Compare the authoritative host location
  // against the proxy's report and restart on a sustained mismatch — the gap
  // that let the 2026-06-24 stale-corporate-proxy zombie survive 14h.
  try {
    evaluateProxyStaleness();
  } catch (err) {
    log(`proxy staleness check threw: ${err.message}`, 'ERROR');
  }

  // ----- Proxy semantic readiness (every 60s while ACTIVE; fully suspended while AFK — Plan 34-02 R1; Plan 34-03 auto-heal FSM) -----
  // Compute presence once and reuse for both the cheap and strong probe gates.
  // When AFK (_userActive === false) BOTH synthetic probes are skipped entirely
  // — see the AFK full-suspend note near PROXY_PROBE_INTERVAL_MS.
  const _userActive = userActiveNow();
  // Presence-decision logging: log every transition with BOTH driving signals
  // (coding-session freshness AND HID idle), so AFK behavior is diagnosable without
  // re-deriving it from proxy exports. Throttled to transitions only (no spam).
  if (_userActive !== userActiveNow._lastLogged) {
    const idleMs = hidIdleMs();
    const idleStr = idleMs === null ? 'null(unreadable)' : `${(idleMs / 60000).toFixed(1)}min`;
    const coding = codingSessionFresh();
    log(`presence: user_active ${userActiveNow._lastLogged === undefined ? '(init)' : userActiveNow._lastLogged} → ${_userActive} (coding_fresh=${coding}, HID idle ${idleStr}/${(HUMAN_HID_IDLE_MAX_MS / 60000).toFixed(0)}min) — deferrable LLM ${_userActive ? 'ENABLED' : 'SUSPENDED'}`);
    userActiveNow._lastLogged = _userActive;
  }
  // Surface presence in /health/state so external AFK-gated background jobs
  // (e.g. the sub-agent-sweep launchd job) can suspend their own LLM work while
  // the operator is away — the coordinator is the single presence authority.
  currentState.user_active = _userActive;
  const _proxyProbeAge = currentState.proxy.last_probe_end
    ? Date.now() - new Date(currentState.proxy.last_probe_end).getTime()
    : Infinity;
  if (_userActive && _proxyProbeAge >= PROXY_PROBE_INTERVAL_MS) {
    // Real-traffic skip (2026-07-07, mirrors the strong probe below): a
    // recent successful real call through the proxy is strictly stronger
    // proof of /api/complete liveness than a synthetic say-OK. Only when the
    // pipeline is quiet does the synthetic probe fire — which is exactly the
    // "ping every now and then" cadence the probe exists to provide.
    // Unconditional and outside the branch below: the counters matter most when
    // the semantic probe is being SKIPPED, which is exactly when real traffic is
    // flowing and the classifier is doing something.
    await pollClassifierStats();
    await pollExecutionStats();

    let _realCallAgeMs = null;
    try {
      _realCallAgeMs = await fetchLastRealProxyCallAge();
    } catch (err) {
      // Proxy unreachable on the token-usage read — fall through to the
      // synthetic probe, which will classify the failure and drive the FSM.
      log(`proxy real-traffic check threw: ${err.message}; firing synthetic probe`, 'DEBUG');
    }
    if (_realCallAgeMs !== null && _realCallAgeMs < PROXY_PROBE_REAL_TRAFFIC_MAX_AGE_MS) {
      const prevSemantic = currentState.proxy.semantic_ok;
      currentState.proxy.semantic_ok = true;
      currentState.proxy.reason = 'recent-real-traffic';
      currentState.proxy.last_round_trip_ms = null;
      currentState.proxy.last_probe_end = new Date().toISOString();
      if (prevSemantic !== true) log(`proxy semantic_ok flip -> true (recent-real-traffic age=${Math.round(_realCallAgeMs / 1000)}s)`, 'INFO');
      evaluateAutoHealFSM();
    } else {
      try {
        await pollProxySemantic();
      } catch (err) {
        log(`proxy semantic probe threw: ${err.message}`, 'ERROR');
        currentState.proxy.semantic_ok = false;
        currentState.proxy.reason = err.message;
        currentState.proxy.last_probe_end = new Date().toISOString();
      }
    }
  }

  // 3b multi-tier: strong probe runs on a SEPARATE, much slower cadence
  // (5 min vs 60s) because under the per-model 429 rate-limit it falls
  // through to the CLI path and bills ~14-22K cache_creation tokens per
  // probe. Plus we SKIP the synthetic probe entirely when an actual
  // observation-writer call has succeeded in the last 5 minutes — real
  // traffic is a strictly stronger proof than a synthetic say-OK, and
  // it costs nothing because the user is already paying for those calls.
  // Fire-and-forget — the CLI fallback can take ~14s and must not serialize
  // the tick loop.
  const _strongAge = currentState.proxy.semantic_strong_last_probe_end
    ? Date.now() - new Date(currentState.proxy.semantic_strong_last_probe_end).getTime()
    : Infinity;
  // Post-kickstart fast path. An auto-heal typically repairs the proxy within
  // seconds, but the badge cannot say so until the next strong probe — 309s of
  // amber against an already-healthy proxy, observed 2026-09-05 when connecting
  // to the VPN left the bridge frozen on its `public` egress decision.
  //
  // So while a kickstart is outstanding, re-check the FREE proof every tick:
  // a real observation-writer call that SUCCEEDED SINCE THE RESTART. The
  // synthetic probe is never fired early — that is the part that falls through
  // to the CLI path and bills ~14-22K cache_creation tokens, and paying it per
  // auto-heal is exactly the cost the 5-min cadence exists to avoid.
  //
  // "Since the restart" is the load-bearing half. A call that succeeded BEFORE
  // the kickstart is within the 5-minute real-traffic window but proves nothing
  // about the restart, so comparing only its AGE would clear the badge on the
  // strength of traffic from the broken era.
  if (_userActive && _awaitingKickstartRecovery
      && currentState.proxy.semantic_strong_ok === false) {
    fetchLastObservationWriterCallAge().then(ageMs => {
      const verdict = decidePostKickstartRecovery({
        awaiting: _awaitingKickstartRecovery,
        strongOk: currentState.proxy.semantic_strong_ok,
        strongAgeMs: _strongAge,
        intervalMs: PROXY_STRONG_PROBE_INTERVAL_MS,
        lastCallAgeMs: ageMs,
        dispatchedAt: currentState.proxy.last_kickstart_dispatch_at || 0,
        now: Date.now(),
        realTrafficMaxAgeMs: PROXY_STRONG_PROBE_REAL_TRAFFIC_MAX_AGE_MS,
      });
      if (!verdict.recovered) return;
      currentState.proxy.semantic_strong_ok = true;
      currentState.proxy.semantic_strong_reason = verdict.reason;
      currentState.proxy.semantic_strong_last_probe_end = new Date().toISOString();
      currentState.proxy.semantic_strong_round_trip_ms = null;
      _awaitingKickstartRecovery = false;
      log(`proxy semantic_strong_ok flip -> true (${verdict.reason} age=${Math.round(ageMs / 1000)}s)`, 'INFO');
    }).catch(() => { /* cheap check only; the scheduled probe remains the backstop */ });
  }

  if (_userActive && _strongAge >= PROXY_STRONG_PROBE_INTERVAL_MS) {
    // Query the proxy's token-usage DB for the most recent observation-writer
    // call. That timestamp is set the instant the LLM call completes — much
    // tighter than knowledge_pipeline.lastObservationAt which lags by 10-15s
    // (the observation-writer's own LLM call is itself slow via CLI fallback,
    // so by the time the DB row lands the synthetic-probe window has elapsed).
    fetchLastObservationWriterCallAge().then(realObsAgeMs => {
      if (realObsAgeMs !== null && realObsAgeMs < PROXY_STRONG_PROBE_REAL_TRAFFIC_MAX_AGE_MS) {
        // Recent real observation-writer LLM call proves the configured pipeline
        // works. Adopt that as the strong-probe success signal without spending
        // tokens on a synthetic say-OK.
        const prev = currentState.proxy.semantic_strong_ok;
        currentState.proxy.semantic_strong_ok = true;
        currentState.proxy.semantic_strong_reason = 'recent-real-traffic';
        currentState.proxy.semantic_strong_last_probe_end = new Date().toISOString();
        currentState.proxy.semantic_strong_round_trip_ms = null;
        if (prev !== true) log(`proxy semantic_strong_ok flip -> true (recent-real-traffic age=${Math.round(realObsAgeMs/1000)}s)`, 'INFO');
        return;
      }
      // No recent real traffic — fall back to the synthetic probe.
      pollProxySemanticStrong().catch(err => {
        log(`proxy semantic_strong probe threw: ${err.message}`, 'ERROR');
        currentState.proxy.semantic_strong_ok = false;
        currentState.proxy.semantic_strong_reason = `exception_${err.message || 'unknown'}`;
        currentState.proxy.semantic_strong_last_probe_end = new Date().toISOString();
      });
    }).catch(err => {
      // If the proxy probe itself is unreachable, don't silently skip — fall
      // through to the synthetic probe path (which will set its own state).
      log(`proxy token-usage probe threw: ${err.message}; firing synthetic`, 'WARN');
      pollProxySemanticStrong().catch(probeErr => {
        log(`proxy semantic_strong probe threw: ${probeErr.message}`, 'ERROR');
        currentState.proxy.semantic_strong_ok = false;
        currentState.proxy.semantic_strong_reason = `exception_${probeErr.message || 'unknown'}`;
        currentState.proxy.semantic_strong_last_probe_end = new Date().toISOString();
      });
    });
  }

  // ----- Passthrough self-heal (2026-07-26): guard the /v1/messages path that
  // `bin/coding` foreground claude uses; auto-kickstart on the frozen-dead-proxy
  // signature (502 passthrough while direct egress works). Cheap (~1 request,
  // no LLM tokens — it 401s or 502s before any completion), so it runs on a
  // tight 90s cadence. Fire-and-forget so it never serializes the tick loop. -----
  const _passthroughAge = currentState.proxy.passthrough_last_probe_end
    ? Date.now() - new Date(currentState.proxy.passthrough_last_probe_end).getTime()
    : Infinity;
  if (_userActive && _passthroughAge >= PROXY_PASSTHROUGH_PROBE_INTERVAL_MS) {
    pollProxyPassthrough().catch(err => {
      log(`proxy passthrough probe threw: ${err.message}`, 'ERROR');
    });
  }

  // ----- Service liveness via PSM (host services only — D-08 drops container supervisorctl) -----
  try {
    const svcMode = shouldInject('services');
    if (svcMode === 'throw') {
      throw new Error('forced (shouldInject services=throw)');
    }
    if (svcMode === 'fail') {
      currentState.services = (currentState.services || []).map(s => ({ ...s, status: 'unknown' }));
      // Skip the PSM populate path — leave services 'unknown' (SPEC R6).
      // Fall through to the rule iteration below; per-rule entries still get added.
    } else {
      if (psmReady && typeof psm.getRegisteredServices === 'function') {
        const registered = psm.getRegisteredServices() || [];
        currentState.services = registered.map(svc => ({
          name: svc.name,
          pid: svc.pid || null,
          status: svc.pid && psm.isProcessAlive(svc.pid) ? 'running' : 'stopped',
          last_seen: Date.now()
        }));
      }
      // If PSM has no getRegisteredServices method, currentState.services is left
      // for signal-driven population (POST /signals service_status) and the rule
      // iteration below ensures each enabled rule gets at least an 'unknown' slot.
    }
  } catch (err) {
    log(`services check threw: ${err.message}`, 'ERROR');
    // Mark every service as 'unknown' (SPEC R6 — never 'healthy' on exception)
    currentState.services = (currentState.services || []).map(s => ({ ...s, status: 'unknown' }));
  }

  // ----- Database health: PSM (Qdrant, Dolt) + the retired-LevelDB tripwire -----
  try {
    const dbMode = shouldInject('db_health');
    if (dbMode === 'throw') {
      throw new Error('forced (shouldInject db_health=throw)');
    }
    if (dbMode === 'fail') {
      currentState.databases = { status: 'unknown' };
    } else if (psmReady && typeof psm.checkDatabaseHealth === 'function') {
      const dbStatus = await psm.checkDatabaseHealth();
      // PSM returns { qdrant: { available }, dolt: { available, endpoint, version?, error? } }
      // Aggregate to a single status: healthy iff qdrant available + dolt
      // available + the retired LevelDB directories untouched.
      //
      // The retired-LevelDB half (retired_leveldb_untouched) is a local
      // filesystem fact, not a probe of a running database: coding stopped
      // opening LevelDB at the Dolt cut-over, and lib/health/retired-leveldb.mjs
      // reports whether anything has opened the old directories since they were
      // armed read-only. 'failed' (touched, or writable again) degrades the
      // aggregate; 'warning' (never armed) is shown but does not.
      // The dolt half counts only while dolt_availability is enabled AND its
      // feature (knowledge) is on — the same gate forEachEnabledRule applies,
      // so a harness install without the knowledge store never goes red for a
      // Dolt server it deliberately does not run. Without this mapping the
      // PSM probe ran every tick and its answer was dropped: the dashboard
      // showed dolt_availability 'unknown' forever and stayed green with the
      // knowledge store's server down.
      const dbRules = RULES?.rules?.databases || {};
      const retiredRule = dbRules.retired_leveldb_untouched;
      const retiredRuleOn = !!retiredRule && retiredRule.enabled !== false;
      const retired = retiredRuleOn ? checkRetiredLevelDb() : null;
      // Quarantined data still in use is worth finding, not a broken database: it
      // is shown on the card and never degrades the aggregate.
      const quarantineRule = dbRules.quarantine_untouched;
      const quarantined = quarantineRule && quarantineRule.enabled !== false ? (absorbQuarantineScans(), quarantineStatus({ repoRoot: REPO_ROOT })) : null;
      const doltRule = dbRules.dolt_availability;
      const doltRuleOn = !!doltRule && doltRule.enabled !== false &&
        (!doltRule.feature || ruleFeatureActive(doltRule.feature, currentFeatures()));
      const retiredOk = !retired || retired.status !== 'failed';
      const qdrantOk = dbStatus?.qdrant?.available === true;
      // `=== true` for the same reason as qdrant: a network probe that gave no
      // answer means nothing, and checkDatabaseHealth initialises it false.
      const doltOk = !doltRuleOn || dbStatus?.dolt?.available === true;

      // ── Debounced, like proxy_functional above and for the same reason ──────
      //
      // The network halves (qdrant, dolt) need `=== true`: checkDatabaseHealth
      // initialises them false and only a successful probe sets them true, so
      // "no answer" means nothing at all.
      //
      // What WAS the bug: a single failed sample was published as `degraded`
      // with no retry. On 2026-08-30 a two-minute host network outage made one
      // `fetch('http://localhost:6333/readyz')` fail and the prompt banner
      // announced a degraded database — while the Qdrant container had zero
      // restarts and had been up two days. A database that is genuinely down
      // stays down across three ticks; a blip does not.
      //
      // Deliberately NOT applied to the retired-LevelDB half: a write to a
      // retired directory is a filesystem fact read locally, not a network
      // sample, so it is reported immediately.
      const netProbeOk = qdrantOk && doltOk;
      const prevDb = currentState.databases || {};
      const db = debounceDbStatus(netProbeOk, prevDb.consecutive_probe_failures);
      const { failures: dbFails } = db;
      const aggregate = retiredOk ? db.status : 'degraded';
      if (!netProbeOk && !db.confirmed) {
        log(`db probe failed (${dbFails}/3) — qdrant=${qdrantOk} dolt=${doltOk}; not calling it degraded yet`, 'DEBUG');
      }
      if (!retiredOk) log(`retired LevelDB tripwire: ${retired.message}`, 'WARN');
      const {
        leveldb_lock_check: _lock, leveldb_accessibility: _access, levelDB: _levelDb,
        retired_leveldb_untouched: _retired, retired_leveldb: _retiredDetail,
        quarantine_untouched: _quarantine, quarantine: _quarantineDetail,
        dolt_availability: _dolt, dolt: _doltProbe, ...keptDb
      } = currentState.databases || {};
      currentState.databases = {
        ...keptDb,
        status: aggregate,
        consecutive_probe_failures: dbFails,
        qdrant: dbStatus?.qdrant,
        // Map probe results to the rule-keyed sub-checks that the dashboard
        // reads (qdrant_availability, dolt_availability, …). Without this,
        // sub-checks stay at their 'unknown' default forever.
        ...(retired ? { retired_leveldb: retired, retired_leveldb_untouched: retired.status } : {}),
        ...(quarantined ? { quarantine: { status: quarantined.status, message: quarantined.message }, quarantine_untouched: quarantined.status } : {}),
        qdrant_availability: qdrantOk ? 'passed' : 'failed',
        ...(doltRuleOn ? { dolt: dbStatus?.dolt, dolt_availability: doltOk ? 'passed' : 'failed' } : {}),
      };
    }
  } catch (err) {
    log(`db_health check threw: ${err.message}`, 'ERROR');
    currentState.databases = { status: 'unknown' };
  }

  // ----- Rule iteration: ALL FOUR CATEGORIES (W6 — D-05 says "each enabled rule -----
  // becomes a registered check on the 5s tick"). Coverage map per category:
  //   - databases: PSM-backed (already populated above by db_health slice;
  //     forEachEnabledRule iterates rules so they appear in /health/state.databases
  //     even if PSM has not yet reported a status — default 'unknown', NEVER 'healthy').
  //   - services:  coordinator + signal-driven (signals from reduced statusline
  //     daemon and health-verifier reporters arrive via POST /signals; rule
  //     iteration ensures each enabled rule has an entry in currentState.services
  //     even before its first signal — default 'unknown').
  //   - files:     coordinator file-mtime check (a generic stat-based handler;
  //     each rule can carry a `path` or `paths` array; coordinator stats them
  //     and surfaces 'unknown' if missing AND no PSM-backed implementation).
  //   - processes: signal-driven (existing path; processes report via signals).
  // For rule kinds with no PSM-backed implementation, the entry gets status:
  // 'unknown' (NEVER 'healthy' — SPEC R6).

  // databases: ensure each enabled DB rule has a slot in currentState.databases.
  // The PSM-backed db_health slice above sets the aggregate; per-rule entries
  // surface here so /health/state.databases.<rule_name> is greppable.
  if (!currentState.databases || typeof currentState.databases !== 'object') {
    currentState.databases = { status: 'unknown' };
  }
  await forEachEnabledRule('databases', async (name, _rule) => {
    // The db_health slice above fills qdrant_availability, dolt_availability
    // and retired_leveldb_untouched. A rule it has not reported on yet
    // defaults to 'unknown' — never 'healthy' (SPEC R6).
    if (currentState.databases[name] === undefined) {
      currentState.databases[name] = 'unknown';
    }
  });

  // services: probe each enabled service rule (Phase 33 G1 closure — plan 33-09).
  // Replaces the previous stub that left every service as 'unknown' forever.
  //
  // Per-rule isolation: a throwing probe surfaces 'unknown' for that rule only
  // (SPEC R6 — never 'healthy' on exception). Probes run CONCURRENTLY via
  // Promise.all so a slow timeout does not serialize the whole tick: the worst
  // case is max(timeouts) ~3s, well under the 5s tick interval.
  //
  // check_type dispatch:
  //   - 'http_health'    → probeHttpHealth(rule.endpoint, rule.timeout_ms ?? 3000)
  //   - 'port_listening' → probeTcpPort('127.0.0.1', rule.port, rule.timeout_ms ?? 2000)
  //   - 'psm_service'    → signal-driven (reporter POSTs service_status); leave for ingestSignal
  //   - other            → status='unknown', NEVER 'healthy' (SPEC R6)
  if (!Array.isArray(currentState.services)) currentState.services = [];
  const serviceRulePromises = [];
  await forEachEnabledRule('services', async (name, rule) => {
    serviceRulePromises.push((async () => {
      let result;
      try {
        const perSvcMode = shouldInject(`services.${name}`);
        if (perSvcMode === 'throw') {
          throw new Error(`forced (shouldInject services.${name}=throw)`);
        }
        if (perSvcMode === 'fail') {
          // Surface 'unknown' for this rule and skip the probe (SPEC R6).
          result = { status: 'unknown', latency_ms: null, error: 'injected fail' };
          // Fall through to the result-recording block below.
          const idx = currentState.services.findIndex(s => s.name === name);
          const prevLastSeen = idx >= 0 ? currentState.services[idx].last_seen : null;
          const entry = {
            name,
            status: result.status,
            last_seen: prevLastSeen,
            latency_ms: result.latency_ms,
            probe_error: result.error
          };
          if (idx < 0) currentState.services.push(entry);
          else currentState.services[idx] = entry;
          return;
        }
        if (rule.check_type === 'http_health' && rule.endpoint) {
          result = await probeHttpHealth(rule.endpoint, rule.timeout_ms || 3000);
        } else if (rule.check_type === 'port_listening' && rule.port) {
          result = await probeTcpPort('127.0.0.1', rule.port, rule.timeout_ms || 2000);
        } else if (rule.check_type === 'psm_service' || rule.check_type === 'process_running') {
          // Signal-driven: reporter POSTs service_status; leave entry for ingestSignal
          // to populate. Ensure a placeholder slot exists so the rule is greppable.
          const idx = currentState.services.findIndex(s => s.name === name);
          if (idx < 0) {
            currentState.services.push({ name, status: 'unknown', last_seen: null });
          }
          return;
        } else {
          // Unknown / unsupported check_type — DO NOT default to 'healthy' (SPEC R6).
          result = {
            status: 'unknown',
            latency_ms: null,
            error: `unsupported check_type: ${rule.check_type}`
          };
        }
      } catch (err) {
        log(`services.${name} probe threw: ${err.message}`, 'ERROR');
        result = { status: 'unknown', latency_ms: null, error: err.message };
      }
      // A blocked-but-alive service reads as a timeout; don't report it dead.
      result = reclassifyBusyService(name, result);
      result = reclassifyTimeoutAsUnknown(result, PROBE_TIMEOUT_ERROR);
      const idx = currentState.services.findIndex(s => s.name === name);
      const prevLastSeen = idx >= 0 ? currentState.services[idx].last_seen : null;
      const entry = {
        name,
        status: result.status,
        last_seen: result.status === 'running' ? Date.now() : prevLastSeen,
        latency_ms: result.latency_ms,
        probe_error: result.error
      };
      if (idx < 0) currentState.services.push(entry);
      else currentState.services[idx] = entry;
    })());
  });
  await Promise.all(serviceRulePromises);

  // files: each enabled rule may carry a `path` or `paths` field; coordinator
  // performs an fs.statSync mtime check. If the file is missing, surface
  // 'unknown' (NEVER 'healthy' — SPEC R6). currentState gains a `files` slot.
  if (!Array.isArray(currentState.files)) currentState.files = [];
  await forEachEnabledRule('files', async (name, rule) => {
    const idx = currentState.files.findIndex(f => f.name === name);
    let status = 'unknown';
    let mtime = null;
    try {
      const paths = Array.isArray(rule.paths) ? rule.paths : (rule.path ? [rule.path] : []);
      if (paths.length === 0) {
        // No path declared — leave 'unknown'; SPEC R6 forbids defaulting to 'healthy'.
      } else {
        // Stat all paths; the freshest mtime represents the rule's recency.
        let freshest = 0;
        for (const p of paths) {
          try {
            const resolved = resolveRulePath(p, REPO_ROOT);
            const s = fs.statSync(resolved);
            if (s.mtimeMs > freshest) freshest = s.mtimeMs;
            status = 'present';  // at least one path stat'd successfully
          } catch { /* keep status as-is; missing path stays 'unknown' */ }
        }
        mtime = freshest > 0 ? new Date(freshest).toISOString() : null;
      }
    } catch (err) {
      log(`files.${name} stat threw: ${err.message}`, 'ERROR');
      status = 'unknown';
    }
    const entry = { name, status, mtime };
    if (idx < 0) currentState.files.push(entry);
    else currentState.files[idx] = entry;
  });

  // processes: probe stale PIDs from consolidation heartbeat, and ensure
  // each enabled rule has an entry.
  if (!Array.isArray(currentState.processes)) currentState.processes = [];

  // Probe stale_pids: check consolidation heartbeat for orphaned processes
  const heartbeatPath = stateFile('consolidation-heartbeat.json');
  let stalePidStatus = 'passed';
  let stalePidDetail = 'No stale PIDs';
  try {
    if (fs.existsSync(heartbeatPath)) {
      const hb = JSON.parse(fs.readFileSync(heartbeatPath, 'utf8'));
      const pid = hb?.pid;
      // `lastHeartbeat`, not `timestamp`. BOTH writers of this file spell it
      // that way — scripts/consolidate-observations.js `bumpHeartbeat()` and
      // observations-api-server.mjs, which also READS it back as
      // `data.lastHeartbeat`. This check was the only reader looking for a
      // `timestamp` key, and nothing has ever written one.
      //
      // The consequence was not a missing value, it was an inverted verdict:
      // `ts` fell to 0, `ageMs` to Infinity, `Infinity > 6min` is always true,
      // so the check reported `warning` for as long as the heartbeat file
      // existed — including while the heartbeat was seconds old. The dashboard
      // banner read "Degraded · 1 violation" off it permanently, and the
      // detail string said so in as many words: "alive but Infinitys old".
      const ts = hb?.lastHeartbeat ? Date.parse(hb.lastHeartbeat) : NaN;
      // A heartbeat we cannot date is a DIFFERENT fact from a stale one, and
      // collapsing the two is what hid this for so long. Keep them apart.
      const dateable = Number.isFinite(ts);
      const ageMs = dateable ? Date.now() - ts : null;
      let alive = false;
      if (pid) { try { process.kill(pid, 0); alive = true; } catch { alive = false; } }
      if (pid && !alive) {
        stalePidStatus = 'passed';
        stalePidDetail = `Cleaned stale heartbeat (dead PID ${pid})`;
        try { fs.unlinkSync(heartbeatPath); } catch { /* ignore */ }
      } else if (pid && alive && !dateable) {
        stalePidStatus = 'warning';
        stalePidDetail = `Malformed heartbeat: PID ${pid} alive but no readable lastHeartbeat`;
      } else if (pid && alive && ageMs > 6 * 60 * 1000) {
        stalePidStatus = 'warning';
        stalePidDetail = `Stale heartbeat: PID ${pid} alive but ${Math.round(ageMs / 1000)}s old`;
      } else if (pid && alive) {
        stalePidStatus = 'passed';
        stalePidDetail = `Active consolidation (PID ${pid})`;
      }
    }
  } catch { /* ignore read errors */ }

  await forEachEnabledRule('processes', async (name, _rule) => {
    const idx = currentState.processes.findIndex(p => p.name === name);
    if (name === 'stale_pids') {
      const entry = { name, pid: null, status: stalePidStatus, detail: stalePidDetail };
      if (idx < 0) currentState.processes.push(entry);
      else currentState.processes[idx] = entry;
    } else if (idx < 0) {
      currentState.processes.push({ name, pid: null, status: 'unknown' });
    }
  });

  // Update timestamp + uptime AFTER checks so /health/state never shows
  // a fresh generated_at while checks themselves are stale.
  currentState.generated_at = new Date().toISOString();
  currentState.coordinator_uptime_s = Math.floor((Date.now() - STARTED_AT) / 1000);
}

/**
 * The 5s tick. Delegates to runAllChecks; the outer guard logs and never
 * overwrites slices to 'healthy' on error (SPEC R6).
 */
async function tick() {
  try {
    const tickMode = shouldInject('tick');
    if (tickMode === 'throw') {
      throw new Error('forced (shouldInject tick=throw)');
    }
    // tick=fail is treated identically to throw at the tick boundary — outer
    // guard logs and currentState slices stay at their last 'unknown' values.
    await runAllChecks();
  } catch (err) {
    // Outer guard: should not be reached because runAllChecks isolates per-check
    // errors. If it IS reached, log and DO NOT mark anything 'healthy'.
    log(`runAllChecks threw at top level: ${err.message}`, 'ERROR');
  }
}

/**
 * D3's periodic LOCAL commit of every learning checkout (lib/history/sync.mjs):
 * obs-api keeps rewriting each repo's kb/ export whether or not a session is
 * open, so a session-end commit alone would leave most of it uncommitted.
 * Also refreshes <data home>/var/sync-state.json, which the status line reads
 * for its "unpushed" hint. Never pushes a learning checkout; a team's shared
 * job-class clone (counts only) is pushed, as on every sync. A child process:
 * a slow `git add` must not stall the tick loop.
 */
const LEARNING_COMMIT_MS = parseInt(process.env.CODING_LEARNING_COMMIT_MS || String(30 * 60_000), 10);
let learningCommitTimer = null;
function learningCommit() {
  execFileAsync('node', [path.join(REPO_ROOT, 'lib', 'history', 'sync.mjs'), 'commit', '--json'], { timeout: 120_000 })
    .then(({ stdout }) => {
      const doc = JSON.parse(stdout || '{}');
      const committed = (doc.repos || []).filter((r) => r.committed).map((r) => r.project);
      if (committed.length) log(`learning repos: committed locally in ${committed.join(', ')}; ${doc.ahead} checkout(s) await \`coding sync --push\``);
    })
    .catch(async (err) => {
      // sync.mjs exits 1 when any checkout failed, and says which and why only
      // in its JSON on stdout — err.message alone is "Command failed: <cmd>".
      let why = null;
      try { why = (await import('../lib/history/sync.mjs')).failureSummary(err.stdout); } catch { /* keep the message */ }
      log(`learning repos: periodic commit failed: ${why || err.message.split('\n')[0]}`, 'WARN');
    })
}
function startLearningCommitLoop() {
  if (!(LEARNING_COMMIT_MS > 0)) return;
  learningCommitTimer = setInterval(learningCommit, LEARNING_COMMIT_MS);
  learningCommitTimer.unref?.();
  setTimeout(learningCommit, 60_000).unref?.();
}

/** Reads that are a pass over the whole folder are noted, not reported (lib/quarantine). */
function absorbQuarantineScans() {
  try {
    const keys = absorbScans();
    if (keys.length) log(`quarantine: ${keys.length} decoy(s) read by a folder scan, watching again: ${keys.join(', ')}`);
  } catch (err) {
    log(`quarantine: could not arm again: ${err.message}`, 'WARN');
  }
}

/** Hourly: size limit for the host daemons' logs, age limit for prompt traces (lib/runtime/trim-logs.mjs). */
const TRIM_LOGS_MS = 60 * 60_000;
function trimDaemonLogs() {
  try {
    const { trimmed, failed } = trimLogs({ dir: logsDir() });
    for (const t of trimmed) log(`logs: trimmed ${path.basename(t.file)}, ${Math.round(t.freed / 1048576)} MB freed`);
    const old = dropOldFiles({ dir: promptTracesDir() });
    if (old.dropped) log(`logs: deleted ${old.dropped} prompt trace(s) older than ${TRACE_KEEP_DAYS} days, ${Math.round(old.freed / 1048576)} MB freed`);
    for (const f of [...failed, ...old.failed]) log(`logs: could not trim ${path.basename(f.file)}: ${f.error}`, 'WARN');
  } catch (err) {
    log(`logs: trimming failed: ${err.message}`, 'WARN');
  }
}
function startLogTrimLoop() {
  setInterval(trimDaemonLogs, TRIM_LOGS_MS).unref?.();
  setTimeout(trimDaemonLogs, 60_000).unref?.();
}

let tickTimer = null;
/**
 * Network changes as events (lib/network/network-change-watcher.mjs): the next
 * tick re-probes the network at once, as after a wake from sleep, and for a
 * minute the location is not debounced and proxydetox is not healed.
 * Recorded in state, so /health/state shows when the last change was seen.
 */
let stopNetworkChangeWatcher = () => {};
function startNetworkWatch() {
  stopNetworkChangeWatcher = startNetworkChangeWatcher({
    log,
    onChange: () => {
      currentState.network.last_network_change_at = Date.now();
      currentState.network.last_probe_end = null;
      log('network: the OS reported a network change — re-probing now', 'INFO');
    },
  });
}

function startTickLoop() {
  tickTimer = setInterval(() => { tick(); }, TICK_MS);
  // Run once immediately so /health/state returns a fresh generated_at right away.
  tick();
}
function stopTickLoop() {
  if (tickTimer) {
    clearInterval(tickTimer);
    tickTimer = null;
  }
}

/**
 * Out-of-band immediate poll. Used by the dashboard's "Run Verification" button (D-04).
 */
async function forceTick() {
  await tick();
}

// ============================================
// HTTP server
// ============================================
const app = express();
// Host + Origin allow-lists instead of wildcard CORS (lib/network/local-only.mjs).
app.use(localOnly());
app.use(express.json({ limit: '1mb' }));

app.get('/health', (_req, res) => {
  res.json({ status: 'ok', port: PORT, role: 'health-coordinator' });
});

app.get('/health/state', (_req, res) => {
  // Mutate uptime on read so /health/state always shows fresh wall-clock uptime
  // even between ticks. generated_at is owned by the tick.
  currentState.coordinator_uptime_s = Math.floor((Date.now() - STARTED_AT) / 1000);
  res.json(currentState);
});

// ── Feature configuration ────────────────────────────────────────────────────
//
// The coordinator owns this API rather than the dashboard, because the
// dashboard server runs INSIDE the coding-services container and the config it
// has to edit is ~/.coding/features.yaml on the HOST — not mounted, and not
// mountable without giving a container write access to the user's home. The
// coordinator is already the host-side executor for dashboard actions
// (/health/remediate, /experiments/run, /kgbench/run), so this fits where it
// sits rather than adding a second privileged path.
//
// It is also the only process that can apply a change: reconciliation runs
// launchctl / systemctl / schtasks, none of which exist in the container.

app.get('/features', (_req, res) => {
  try {
    const resolved = loadFeatures({ force: true });
    const profiles = loadProfiles(configPaths().profiles);
    // Retired names (km, proxy-only, …) still resolve but are not offered.
    const aliases = profileAliases(configPaths().profiles);
    for (const name of Object.keys(aliases)) delete profiles[name];
    res.json({
      ok: true,
      ...resolved,
      // What this endpoint resolves is NOT what the container is running: the
      // container reads the snapshot the last launch or apply wrote. Ship the
      // comparison so the Features tab can say so, rather than showing a
      // confident all-on next to six programs that are not started.
      snapshot: checkSnapshot(),
      profiles: Object.fromEntries(
        Object.entries(profiles).map(([name, set]) => [
          name,
          Object.keys(set).filter((id) => set[id] === true),
        ]),
      ),
    });
  } catch (err) {
    // 200 with ok:false, not 500: an invalid config is a state the editor must
    // be able to SHOW and fix, and a 500 gives the UI nothing to render but an
    // error toast.
    res.json({ ok: false, error: err.message, invalid: err instanceof FeatureConfigError });
  }
});

app.put('/features', async (req, res) => {
  const { features, profile, settings } = req.body || {};
  // `settings` = { run?: mode|null, agents?: string[]|null } — choices rather
  // than on/off features (lib/features/write.mjs setSettings). Written LAST, so
  // a profile switch in the same request cannot be confused for touching them.
  const hasSettings = settings && typeof settings === 'object'
    && ('run' in settings || 'agents' in settings);
  try {
    let resolved; let dropped = [];
    if (typeof profile === 'string' && profile) {
      ({ resolved, dropped } = setProfile(profile));
      if (features && Object.keys(features).length) {
        resolved = setFeatures(features);
      }
    } else if (features && typeof features === 'object') {
      resolved = setFeatures(features, 'profile' in (req.body || {}) ? { profile } : {});
    } else if (!hasSettings) {
      return res.status(400).json({ ok: false, error: "expected { features: {id: boolean} }, { profile: '<name>' } and/or { settings: {run, agents} }" });
    }
    if (hasSettings) {
      const patch = {};
      if ('run' in settings) patch.run = settings.run === 'auto' ? null : settings.run;
      if ('agents' in settings) patch.agents = settings.agents;
      resolved = setSettings(patch);
    }
    res.json({ ok: true, ...resolved, droppedOverrides: dropped });
  } catch (err) {
    const status = err instanceof FeatureConfigError ? 400 : 500;
    res.status(status).json({ ok: false, error: err.message });
  }
});

app.post('/features/apply', async (_req, res) => {
  try {
    const { applyFeatures } = await import(path.join(REPO_ROOT, 'scripts', 'apply-features.mjs'));
    const result = await applyFeatures({ quiet: true });
    res.json({
      ok: true,
      changed: result.changed,
      containerAvailable: result.container.available,
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ── /release ─────────────────────────────────────────────────────────────────
//
// Release notification (P5, lib/install/release-check.mjs). Here for the same
// reason as /features: the install record and the update run on the HOST, and
// an update restarts daemons through launchctl/systemctl. Display only — the
// check fails open into an `error` field; nothing here can break the dashboard.
//
//   GET  /release            the last check; ?refresh=1 checks now
//   GET  /release/notes      markdown notes of the available release (or 204)
//   POST /release/update     start `coding update` (detached; one at a time)
//   GET  /release/update     { running, exit, log } of the last started update

const releaseWatch = createReleaseWatch({ log: (m) => log(m) });

app.get('/release', async (req, res) => {
  const state = req.query.refresh ? await releaseWatch.refresh({ force: true }) : (releaseWatch.state() ?? await releaseWatch.refresh());
  res.json({ ok: true, ...withLiveVersion(state), update: updateStatus() });
});

app.get('/release/notes', async (_req, res) => {
  const md = await releaseNotes(releaseWatch.state());
  if (!md) return res.status(204).end();
  res.type('text/markdown').send(md);
});

app.post('/release/update', async (_req, res) => {
  try {
    // `current`, not this process's own (symlink-resolved) folder: the update
    // must run the code the next start will run, and outlive this one.
    const codeRoot = createRequire(import.meta.url)('../lib/install/layout.cjs').codeRoot();
    const r = await startUpdate({ codeRoot });
    res.status(r.ok ? 202 : 409).json(r);
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get('/release/update', (_req, res) => res.json({ ok: true, ...updateStatus() }));

// ── /teams ───────────────────────────────────────────────────────────────────
//
// Teams = sets of repos (lib/teams/config.cjs). Served here rather than by the
// dashboard for the same reason as /features: the files (~/.coding/teams.yaml,
// the repos discovery walks, <data home>/var/shared) are on the host, and the
// dashboard runs in the container. server.js reverse-proxies /api/teams-config.

async function teamsPayload({ refresh = false, synced } = {}) {
  const teamsConfig = createRequire(import.meta.url)('../lib/teams/config.cjs');
  const { sharedPlan } = await import('../lib/teams/shared.mjs');
  const teamsDoc = teamsConfig.loadTeams({ force: true });
  const found = discoverRepos({ teamsDoc, refresh });
  const repos = found.repos.map((r) => ({
    ...r,
    teams: teamsConfig.teamsOf(r.path, { teamsDoc, learningRemote: r.learningRemote }),
    projectId: teamsConfig.projectIdFor(r.path, { teamsDoc, learningRemote: r.learningRemote }),
  }));
  const teams = Object.values(teamsDoc.teams)
    .map((t) => ({
      id: t.id,
      label: t.label,
      kind: t.kind,
      description: t.description,
      repos: t.repos,
      include: t.include,
      sources: t.sources,
      active: teamsDoc.active.includes(t.id),
      members: repos.filter((r) => r.teams.includes(t.id)).map((r) => r.path),
    }))
    .sort((a, b) => a.label.localeCompare(b.label));
  let shared = [];
  try { shared = sharedPlan({ teamsDoc, repos: found.repos }); } catch (err) { teamsDoc.warnings.push(`shared repos: ${err.message}`); }
  return {
    ok: true,
    teams,
    active: teamsDoc.active,
    activeSource: teamsDoc.activeSource,
    discovery: { ...teamsDoc.discovery, scannedAt: found.scannedAt },
    repos,
    shared,
    ...(synced ? { synced } : {}),
    warnings: teamsDoc.warnings,
    paths: teamsDoc.paths,
  };
}

app.get('/teams', async (_req, res) => {
  try {
    res.json(await teamsPayload());
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.put('/teams', async (req, res) => {
  const body = req.body || {};
  const patch = {};
  for (const key of ['active', 'teams', 'discovery']) if (key in body) patch[key] = body[key];
  if (!Object.keys(patch).length) {
    return res.status(400).json({ ok: false, error: 'expected { active?: string[], teams?: {id: {...}|null}, discovery?: {...} }' });
  }
  try {
    createRequire(import.meta.url)('../lib/teams/config.cjs').writeUserTeams(patch);
  } catch (err) {
    return res.status(400).json({ ok: false, error: err.message });
  }
  try {
    res.json(await teamsPayload({ refresh: 'discovery' in patch }));
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/teams/discover', async (_req, res) => {
  try {
    res.json(await teamsPayload({ refresh: true }));
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/teams/sync', async (_req, res) => {
  try {
    const { syncShared } = await import('../lib/teams/shared.mjs');
    const lines = [];
    const synced = syncShared({ log: (m) => lines.push(m) });
    res.json(await teamsPayload({ synced: { items: synced, log: lines } }));
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/signals', (req, res) => {
  try {
    ingestSignal(req.body);
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

app.post('/health/refresh', async (_req, res) => {
  // D-04: dashboard's "Run Verification" button proxies here.
  // Re-read rules so config changes take effect without coordinator restart.
  try {
    const reloaded = loadRules();
    if (reloaded) RULES = reloaded;
    // Phase 34 D-07: re-evaluate the auto-heal FSM immediately so the
    // kill-switch toggle (rule.auto_heal flip) is visible on /health/state
    // within one tick. Without this the FSM would only re-read the rule on
    // the next 60s pollProxySemantic cycle, missing the spec's 5s budget.
    // Safe to call here: the FSM's failure path only increments
    // consecutive_failures when semantic_ok stayed false, and that flag is
    // unaffected by /health/refresh.
    evaluateAutoHealFSM();
    // Reset network probe age so forceTick re-probes immediately (px toggle)
    currentState.network.last_probe_end = null;
    await forceTick();
    res.json(currentState);
  } catch (err) {
    // SPEC R6: surface failure, never mask as healthy.
    res.status(500).json({ ok: false, error: err.message });
  }
});

// POST /health/remediate — dashboard proxies "Restart" button clicks here so
// host-side processes (ETM, etc.) can be restarted from inside the Docker'd
// dashboard. Lazy-imports HealthRemediationActions to avoid pulling in PSM at
// coordinator startup.
//   body: { action: '<remediation_action>', service?: '<svc_name>' }
//   200: { ok: true, success, message, action, ... }
//   400: missing/unknown action
//   500: dispatcher error
let remediationDispatcher = null;
async function getRemediationDispatcher() {
  if (remediationDispatcher) return remediationDispatcher;
  const mod = await import('./health-remediation-actions.js');
  remediationDispatcher = new mod.HealthRemediationActions({});
  return remediationDispatcher;
}
app.post('/health/remediate', async (req, res) => {
  const { action, service, details } = req.body || {};
  if (!action || typeof action !== 'string') {
    return res.status(400).json({ ok: false, error: 'action required' });
  }
  try {
    const dispatcher = await getRemediationDispatcher();
    const result = await dispatcher.executeAction(action, { service, ...(details || {}) });
    // Trigger an immediate state refresh so the next dashboard poll reflects the change.
    forceTick().catch(() => {});
    return res.status(result.success ? 200 : 500).json({ ok: result.success, ...result });
  } catch (err) {
    log(`remediate ${action} threw: ${err.message}`, 'ERROR');
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// =====================================================================
// Phase 85-03: Experiment-executor host seam (D-01 amended / OQ3)
// =====================================================================
// The detached runner spawn + process-group cancel MUST run on the HOST
// (where the agent CLIs live) — the container has only `node` (Pitfall 4).
// The vkb-server container proxy (Plan 04) reaches these two endpoints over
// HTTP; the handlers delegate to lib/experiments/experiment-executor.mjs,
// which in turn delegates spawn→run-launch.launchRun and cancel→cancelRun,
// writes the terminal 'cancelled' progress patch via run-progress.writeProgress,
// and clears the run-owned active-measurement.json span (OQ3) so the D-02
// 409 slot frees even after a hard SIGKILL.
//
// V4 origin gate: accept the container (host-gateway) AND host-side loopback
// callers; reject everything else. Do NOT reuse the /test/* LOOPBACK_IPS gate —
// it would 403 the container proxy on native Linux (85-PATTERNS V4 note).
// Docker Desktop delivers container traffic from loopback; native Linux Docker
// delivers it from a bridge address in 172.16/12. 10/8 and 192.168/16 were
// accepted too, which on a home or office LAN meant any machine on it.

/**
 * True when the request originates from the host (loopback) OR a container on
 * the Docker private network (host-gateway). Rejects public/external IPs.
 *
 * @param {import('express').Request} req
 * @returns {boolean}
 */
function isExperimentOriginAllowed(req) {
  const raw = req.socket?.remoteAddress || '';
  // Normalize IPv4-mapped IPv6 (::ffff:127.0.0.1 → 127.0.0.1).
  const ip = raw.replace(/^::ffff:/, '');
  // Host-side loopback.
  if (ip === '127.0.0.1' || ip === '::1') return true;
  // Docker bridge networks (docker0 and compose networks): 172.16–31/12.
  const m = /^172\.(\d{1,3})\./.exec(ip);
  if (m) {
    const second = Number(m[1]);
    if (second >= 16 && second <= 31) return true;
  }
  return false;
}

let experimentExecutorModule = null;
async function getExperimentExecutor() {
  if (experimentExecutorModule) return experimentExecutorModule;
  experimentExecutorModule = await import('../lib/experiments/experiment-executor.mjs');
  return experimentExecutorModule;
}

// CR-01 (Phase 85 REVIEW): the coordinator is the real trust boundary — every co-resident
// container on the Docker bridge passes the broad RFC1918 origin gate, so run_id/run_dir MUST
// be validated HERE before they reach the executor's fs sinks. Mirror the container-side
// `_validRunId` charset+length bound and require run_dir to stay under the runs folder (lib/experiments/run-dirs.mjs).
const EXPERIMENT_RUN_ID_RE = /^[A-Za-z0-9._-]{1,12}$/;
function isValidExperimentRunId(runId) {
  return typeof runId === 'string' && EXPERIMENT_RUN_ID_RE.test(runId) && runId !== '.' && runId !== '..';
}

// POST /experiments/run — detached host spawn of the experiment runner (D-01).
//   body: { spec, run_id, run_dir, overrides? }
//   200: { ok: true, success: true, pid }
//   400: missing fields / bad request
//   403: external origin (V4 gate)
//   500: executor error
app.post('/experiments/run', async (req, res) => {
  if (!isExperimentOriginAllowed(req)) {
    log(`experiments/run rejected external origin ${req.socket?.remoteAddress}`, 'WARN');
    return res.status(403).json({ ok: false, error: 'origin not allowed' });
  }
  const { spec, run_id, run_dir, overrides } = req.body || {};
  if (!spec || !run_id || !run_dir) {
    return res.status(400).json({ ok: false, error: 'spec, run_id and run_dir required' });
  }
  // CR-01: reject a traversal-y run_id/run_dir BEFORE the executor touches the filesystem.
  if (!isValidExperimentRunId(run_id)) {
    log(`experiments/run rejected invalid run_id: ${JSON.stringify(run_id)}`, 'WARN');
    return res.status(400).json({ ok: false, error: 'invalid run_id' });
  }
  if (!isContainedRunDir('experiments', run_dir)) {
    log(`experiments/run rejected out-of-tree run_dir: ${JSON.stringify(run_dir)}`, 'WARN');
    return res.status(400).json({ ok: false, error: 'run_dir escapes the experiment runs folder' });
  }
  try {
    const { runExperiment } = await getExperimentExecutor();
    // hostEnv is the coordinator's OWN env — it already carries CODING_REPO,
    // LLM_PROXY_DATA_DIR, LLM_PROXY_PORT, CODING_PROXY_ROUTE (run-launch merges
    // the four contract vars from it onto the child's process.env).
    // Phase 87-07 (CR-02): `overrides` is forwarded WHOLE to runExperiment — the coordinator
    // never filters override keys, so the avenue-fork keys folded in by handleExperimentRun
    // (overrides.origin_span_id + overrides.avenue) reach run-launch's buildRunArgv unchanged
    // (→ --origin-span-id + --avenue on the runner argv). No coordinator passthrough needed.
    const result = await runExperiment({ spec, run_id, run_dir, overrides, env: process.env });
    // slot_busy = the HOST-side D-02 live-run guard (Phase 85-06) — a 409, not a 500.
    const status = result.success ? 200 : (result.slot_busy ? 409 : 500);
    return res.status(status).json({ ok: result.success, ...result });
  } catch (err) {
    log(`experiments/run threw: ${err.message}`, 'ERROR');
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// POST /experiments/cancel — negated-pid group kill + terminal progress patch +
// OQ3 stale-span clear (Plan 02 cancelRun + Plan 01 writeProgress).
//   body: { run_id, run_dir, pid }
//   200: { ok: true, success: true, killed, span_cleared }
//   400: missing fields
//   403: external origin (V4 gate)
//   500: executor error
app.post('/experiments/cancel', async (req, res) => {
  if (!isExperimentOriginAllowed(req)) {
    log(`experiments/cancel rejected external origin ${req.socket?.remoteAddress}`, 'WARN');
    return res.status(403).json({ ok: false, error: 'origin not allowed' });
  }
  const { run_id, run_dir, pid } = req.body || {};
  if (!run_dir || pid === undefined || pid === null) {
    return res.status(400).json({ ok: false, error: 'run_dir and pid required' });
  }
  // CR-01: reject a traversal-y run_id/run_dir BEFORE the executor touches the filesystem.
  if (run_id !== undefined && run_id !== null && !isValidExperimentRunId(run_id)) {
    log(`experiments/cancel rejected invalid run_id: ${JSON.stringify(run_id)}`, 'WARN');
    return res.status(400).json({ ok: false, error: 'invalid run_id' });
  }
  if (!isContainedRunDir('experiments', run_dir)) {
    log(`experiments/cancel rejected out-of-tree run_dir: ${JSON.stringify(run_dir)}`, 'WARN');
    return res.status(400).json({ ok: false, error: 'run_dir escapes the experiment runs folder' });
  }
  try {
    const { cancelExperiment } = await getExperimentExecutor();
    const result = await cancelExperiment({ run_id, run_dir, pid, env: process.env });
    // CR-02: a pid that does not match the run's recorded run.json.pid is a 409 refusal,
    // not a 500 executor error — the request is well-formed but not authorized to signal it.
    const status = result.success ? 200 : (result.pid_mismatch ? 409 : 500);
    return res.status(status).json({ ok: result.success, ...result });
  } catch (err) {
    log(`experiments/cancel threw: ${err.message}`, 'ERROR');
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// =====================================================================
// Phase 87-04 (Wave 2) — AVN-08/AVN-09: avenue merge-status / promote / prune host seam.
// =====================================================================
// State-changing git ops (promote/prune) MUST run on the HOST, never the container (Pitfall 6 /
// the 87-01 host-only trust boundary). These three endpoints mirror the /experiments/run
// delegation + the isExperimentOriginAllowed V4 gate above, and delegate to the fixed-argv
// primitives in lib/experiments/avenue-branch.mjs. Each takes { task_id }, re-validates it via the
// module's own sanitizeTaskId gate (task_id → git argv, T-87-04-05), and returns the primitive's
// JSON VERBATIM (no client recompute). The vkb-server container proxy (api-routes.js) reaches
// these over HTTP behind the same origin gate.

let avenueBranchModule = null;
async function getAvenueBranch() {
  if (avenueBranchModule) return avenueBranchModule;
  avenueBranchModule = await import('../lib/experiments/avenue-branch.mjs');
  return avenueBranchModule;
}

// The avenue primitives sanitize internally, but a well-shaped task_id is required BEFORE argv:
// reject an empty / non-string / '.'/'..' id at the coordinator boundary (mirror the module's
// sanitizeTaskId charset so an unmappable id is a 400, not a silently-coerced branch).
const AVENUE_TASK_ID_RE = /^[A-Za-z0-9._-]+$/;
function isValidAvenueTaskId(id) {
  return typeof id === 'string' && id.length > 0 && id.length <= 80
    && AVENUE_TASK_ID_RE.test(id) && id !== '.' && id !== '..';
}

// POST /experiments/avenue-merge-status — READ-ONLY status compute (never mutates main).
//   body: { task_id }
//   200: { ok:true, state, ahead, behind, conflicts, branch }
//   400: missing/invalid task_id
//   403: external origin (V4 gate)
//   500: primitive error
app.post('/experiments/avenue-merge-status', async (req, res) => {
  if (!isExperimentOriginAllowed(req)) {
    log(`experiments/avenue-merge-status rejected external origin ${req.socket?.remoteAddress}`, 'WARN');
    return res.status(403).json({ ok: false, error: 'origin not allowed' });
  }
  const { task_id } = req.body || {};
  if (!isValidAvenueTaskId(task_id)) {
    log(`experiments/avenue-merge-status rejected invalid task_id: ${JSON.stringify(task_id)}`, 'WARN');
    return res.status(400).json({ ok: false, error: 'invalid task_id' });
  }
  try {
    const { avenueMergeStatus } = await getAvenueBranch();
    const result = avenueMergeStatus({ taskId: task_id, repoRoot: REPO_ROOT });
    return res.status(200).json({ ok: true, ...result }); // VERBATIM — no re-shaping
  } catch (err) {
    log(`experiments/avenue-merge-status threw: ${err.message}`, 'ERROR');
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// POST /experiments/avenue-promote — STATE-CHANGING host-only merge (conflict-blocked).
//   body: { task_id }
//   200: { ok:true, promoted, reason?, conflicts? }
//   400: missing/invalid task_id
//   403: external origin (V4 gate)
//   500: primitive error
app.post('/experiments/avenue-promote', async (req, res) => {
  if (!isExperimentOriginAllowed(req)) {
    log(`experiments/avenue-promote rejected external origin ${req.socket?.remoteAddress}`, 'WARN');
    return res.status(403).json({ ok: false, error: 'origin not allowed' });
  }
  const { task_id } = req.body || {};
  if (!isValidAvenueTaskId(task_id)) {
    log(`experiments/avenue-promote rejected invalid task_id: ${JSON.stringify(task_id)}`, 'WARN');
    return res.status(400).json({ ok: false, error: 'invalid task_id' });
  }
  try {
    const { promoteAvenue } = await getAvenueBranch();
    const result = promoteAvenue({ taskId: task_id, repoRoot: REPO_ROOT });
    return res.status(200).json({ ok: true, ...result }); // VERBATIM — conflict-blocked in the primitive
  } catch (err) {
    log(`experiments/avenue-promote threw: ${err.message}`, 'ERROR');
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// POST /experiments/avenue-prune — STATE-CHANGING host-only worktree+branch removal (on-demand).
//   body: { task_id }
//   200: { ok:true, removed }
//   400: missing/invalid task_id
//   403: external origin (V4 gate)
//   500: primitive error
app.post('/experiments/avenue-prune', async (req, res) => {
  if (!isExperimentOriginAllowed(req)) {
    log(`experiments/avenue-prune rejected external origin ${req.socket?.remoteAddress}`, 'WARN');
    return res.status(403).json({ ok: false, error: 'origin not allowed' });
  }
  const { task_id } = req.body || {};
  if (!isValidAvenueTaskId(task_id)) {
    log(`experiments/avenue-prune rejected invalid task_id: ${JSON.stringify(task_id)}`, 'WARN');
    return res.status(400).json({ ok: false, error: 'invalid task_id' });
  }
  try {
    const { pruneAvenueBranch } = await getAvenueBranch();
    const result = pruneAvenueBranch({ taskId: task_id, repoRoot: REPO_ROOT });
    return res.status(200).json({ ok: true, ...result }); // VERBATIM
  } catch (err) {
    log(`experiments/avenue-prune threw: ${err.message}`, 'ERROR');
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// =====================================================================
// kgbench host seam — launch / cancel / model-probe for the Benchmarks sub-tab.
// =====================================================================
// Same trust boundary and same reason as /experiments/* above: a kgbench cell spawns
// `claude` / `copilot` / `opencode`, and those binaries exist only on the HOST. The
// coding-services container has `node` and nothing else, so the vkb-server's
// /api/kgbench/* routes forward here rather than spawning.
//
// The three handlers are deliberately thin: validation lives in the executor module (one
// place, exercised by its own tests), and each response is the executor's JSON with an `ok`
// flag — never re-shaped, so the dashboard sees exactly what the host decided.

let kgbenchExecutorModule = null;
async function getKgbenchExecutor() {
  if (kgbenchExecutorModule) return kgbenchExecutorModule;
  kgbenchExecutorModule = await import('../lib/kgbench/kgbench-executor.mjs');
  return kgbenchExecutorModule;
}

// Mirror of the experiment gate, against the kgbench runs root. kgbench ids are longer than
// experiment ids (they are operator-chosen and descriptive: `coding-v1-VOID-tool-escape` is
// 26 chars), so the length bound differs — see isValidKgbenchRunId in the executor for why.
const KGBENCH_RUN_ID_RE = /^[A-Za-z0-9._-]{1,48}$/;
function isValidKgbenchRunIdLocal(runId) {
  return typeof runId === 'string' && KGBENCH_RUN_ID_RE.test(runId) && runId !== '.' && runId !== '..';
}

// POST /kgbench/run — detached host launch of scripts/kgbench-supervise.sh.
//   body: { run_id, run_dir, set, reps?, arms?, agents?, models?, only?, deepen?, … }
//   200: { ok:true, success:true, pid }   409: { slot_busy:true, holder }
//   400: missing/invalid fields           403: external origin
app.post('/kgbench/run', async (req, res) => {
  if (!isExperimentOriginAllowed(req)) {
    log(`kgbench/run rejected external origin ${req.socket?.remoteAddress}`, 'WARN');
    return res.status(403).json({ ok: false, error: 'origin not allowed' });
  }
  const body = req.body || {};
  const { run_id, run_dir } = body;
  if (!run_id || !run_dir) {
    return res.status(400).json({ ok: false, error: 'run_id and run_dir required' });
  }
  if (!isValidKgbenchRunIdLocal(run_id)) {
    log(`kgbench/run rejected invalid run_id: ${JSON.stringify(run_id)}`, 'WARN');
    return res.status(400).json({ ok: false, error: 'invalid run_id' });
  }
  if (!isContainedRunDir('kgbench', run_dir)) {
    log(`kgbench/run rejected out-of-tree run_dir: ${JSON.stringify(run_dir)}`, 'WARN');
    return res.status(400).json({ ok: false, error: 'run_dir escapes the kgbench runs folder' });
  }
  try {
    const { runKgbench } = await getKgbenchExecutor();
    const result = await runKgbench({ ...body, env: process.env });
    const status = result.success ? 200 : (result.slot_busy ? 409 : 500);
    return res.status(status).json({ ok: result.success, ...result });
  } catch (err) {
    log(`kgbench/run threw: ${err.message}`, 'ERROR');
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// POST /kgbench/cancel — group-kill the supervisor's process group.
//   body: { run_id, run_dir }   NOTE: no pid. The run's own supervise.pid is the authority;
//   accepting a caller-supplied pid would only add a way to signal the wrong process.
app.post('/kgbench/cancel', async (req, res) => {
  if (!isExperimentOriginAllowed(req)) {
    log(`kgbench/cancel rejected external origin ${req.socket?.remoteAddress}`, 'WARN');
    return res.status(403).json({ ok: false, error: 'origin not allowed' });
  }
  const { run_id, run_dir } = req.body || {};
  if (!run_dir) {
    return res.status(400).json({ ok: false, error: 'run_dir required' });
  }
  if (run_id !== undefined && run_id !== null && !isValidKgbenchRunIdLocal(run_id)) {
    log(`kgbench/cancel rejected invalid run_id: ${JSON.stringify(run_id)}`, 'WARN');
    return res.status(400).json({ ok: false, error: 'invalid run_id' });
  }
  if (!isContainedRunDir('kgbench', run_dir)) {
    log(`kgbench/cancel rejected out-of-tree run_dir: ${JSON.stringify(run_dir)}`, 'WARN');
    return res.status(400).json({ ok: false, error: 'run_dir escapes the kgbench runs folder' });
  }
  try {
    const { cancelKgbench } = await getKgbenchExecutor();
    const result = await cancelKgbench({ run_id, run_dir });
    return res.status(result.success ? 200 : 500).json({ ok: result.success, ...result });
  } catch (err) {
    log(`kgbench/cancel threw: ${err.message}`, 'ERROR');
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// POST /kgbench/probe-models — run scripts/llm-model-probe.mjs on the host and refresh
// llm-proxy/model-availability.json in the proxy's data folder.
//
// Host-only for two reasons: the probe targets the proxy on 127.0.0.1, and it temporarily
// INSTALLS a processOverride to select each candidate (the only way a model can be chosen —
// /api/complete ignores the request-body model). Mutating live routing config is not a thing
// the container gets to do. Slow by construction (probes serialise on the shared override
// key), so this is operator-triggered, never fired on page load.
app.post('/kgbench/probe-models', async (req, res) => {
  if (!isExperimentOriginAllowed(req)) {
    log(`kgbench/probe-models rejected external origin ${req.socket?.remoteAddress}`, 'WARN');
    return res.status(403).json({ ok: false, error: 'origin not allowed' });
  }
  const { provider, models } = req.body || {};
  try {
    const { probeKgbenchModels } = await getKgbenchExecutor();
    const result = await probeKgbenchModels({ provider, models, env: process.env });
    return res.status(result.success ? 200 : 500).json({ ok: result.success, ...result });
  } catch (err) {
    log(`kgbench/probe-models threw: ${err.message}`, 'ERROR');
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// =====================================================================
// Phase 33-15: Test injection endpoints (loopback-gated, AC#13)
// =====================================================================
// Replaces 33-12's plist-propagation approach (empirically falsified — see
// 33-12-SUMMARY). Sets in-memory injection flags consulted by shouldInject().
// Loopback gate: 127.0.0.1, ::1, ::ffff:127.0.0.1 only — Docker containers
// reaching via host.docker.internal are NOT loopback and get 403.

const LOOPBACK_IPS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const VALID_INJECT_KINDS = new Set(['db_health', 'container', 'docker_health']);
const VALID_INJECT_MODES = new Set(['throw', 'fail']);

/**
 * Returns the active injection flags as an array of { kind, mode } objects.
 */
function listActiveInjections() {
  return [...injectionFlags.entries()].map(([k, m]) => ({ kind: k, mode: m }));
}

// POST /test/inject — sets an in-memory injection flag (AC#13).
//   body: { kind, mode } | { reset: true }
//   200: { ok: true, active: [{kind, mode}, ...] }
//   400: invalid kind/mode
//   403: non-loopback caller
app.post('/test/inject', (req, res) => {
  const ip = req.socket.remoteAddress;
  if (!LOOPBACK_IPS.has(ip)) {
    return res.status(403).json({ error: 'loopback only', remote: ip });
  }
  const body = req.body || {};
  if (body.reset === true) {
    injectionFlags.clear();
    return res.json({ ok: true, active: [] });
  }
  const { kind, mode } = body;
  if (!VALID_INJECT_KINDS.has(kind) || !VALID_INJECT_MODES.has(mode)) {
    return res.status(400).json({
      error: 'invalid kind or mode',
      valid_kinds: [...VALID_INJECT_KINDS],
      valid_modes: [...VALID_INJECT_MODES]
    });
  }
  injectionFlags.set(kind, mode);
  return res.json({ ok: true, active: listActiveInjections() });
});

// POST /test/reset — convenience alias for { reset: true } (loopback-gated).
app.post('/test/reset', (req, res) => {
  const ip = req.socket.remoteAddress;
  if (!LOOPBACK_IPS.has(ip)) {
    return res.status(403).json({ error: 'loopback only', remote: ip });
  }
  injectionFlags.clear();
  return res.json({ ok: true, active: [] });
});

// Loopback + docker0 (lib/network/local-only.mjs). Binding 0.0.0.0 exposed the
// unauthenticated /features, /teams and /health/remediate endpoints to the LAN:
// the "network layer" this used to rely on (Docker Desktop loopback, firewall)
// does not apply to a host process.
const server = listenLocal(app, PORT, (addrs) => {
  log(`listening on ${addrs.join(', ')} port ${PORT}`);
  process.stderr.write(`[HealthCoordinator] listening on ${addrs.join(', ')} port ${PORT}\n`);
  startTickLoop();
  startNetworkWatch();
  startLearningCommitLoop();
  startLogTrimLoop();
});

// RESEARCH §1 + §9 pitfall: EADDRINUSE on launchd respawn. Exit non-zero with
// a diagnosable stderr message so launchd's StandardErrorPath is useful.
server.on('error', (err) => {
  if (err && err.code === 'EADDRINUSE') {
    process.stderr.write(`[HealthCoordinator] FATAL: port ${PORT} already in use (EADDRINUSE)\n`);
    log(`FATAL: port ${PORT} already in use (EADDRINUSE)`, 'ERROR');
    process.exit(1);
  }
  process.stderr.write(`[HealthCoordinator] server error: ${err.message}\n`);
  log(`server error: ${err.message}`, 'ERROR');
  process.exit(1);
});

/**
 * Graceful shutdown — mirrors obs-api shutdown pattern (5s force-exit ceiling).
 * The coordinator has no DB or in-flight LLM work to drain, so the timeout is
 * tighter than obs-api's 25s.
 *
 * @param {string} signal
 */
async function shutdown(signal) {
  log(`${signal} — shutting down`, 'INFO');
  process.stderr.write(`[HealthCoordinator] ${signal} — shutting down\n`);
  stopTickLoop();
  stopNetworkChangeWatcher();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 5_000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

runIfMain(import.meta.url, () => {
  /* server already started above on import; runIfMain is a no-op here but
   * preserves the project's CLI-entry convention (lib/utils/esm-cli.js). */
});

// Exported for unit-testability in plan 33-03 and beyond.
export { currentState, ingestSignal, refreshLslStaleness, forceTick, tick };
