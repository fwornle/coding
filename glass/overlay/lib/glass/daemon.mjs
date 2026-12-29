// lib/glass/daemon.mjs — `glass daemon`: one process, one port.
//
//   POST /v1/messages*      claude via ANTHROPIC_BASE_URL → Anthropic forward + tap
//   CONNECT host:443        copilot / opencode / pi via HTTPS_PROXY → model hosts are
//                           decrypted and measured (Anthropic or OpenAI wire), the
//                           rest is tunnelled
//   ANY  /relay/<token>/<provider>/…   opencode providers with a plain-HTTP base URL
//                           (a local model server or another tool's proxy), which
//                           HTTPS_PROXY never sees: forwarded to the URL the session
//                           registered for that provider, and measured
//   GET  /api/token-usage/*, /api/context-breakdown, /api/context-turns   reads
//   POST /sessions, DELETE /sessions/<token>, GET /sessions                wrapper sessions
//   GET  /health, POST /stop
//   GET  /, /assets/*, /api/experiments/runs[/<id>/…]   the UI (ui-api.mjs)
//   GET  /api/ab[/<id>]     A/B experiments of `glass ab` (ui-api.mjs, ab.mjs)
//   GET  /api/statusline[?task_id=]   status-line facts of a live session (statusline.mjs)
//   GET|PATCH /api/offload, PUT /api/offload/key, POST /api/offload/test
//                           the opt-in offload (offload-store.mjs), from the UI
//   GET  /api/cluster       a GPU cluster's nodes, opt-in via cluster.json (cluster.mjs)
//   GET  /api/job-classes[/summary|/coverage|/settings], PATCH …/settings,
//        POST …/test, PUT|DELETE …/team, POST …/team/pull
//                           job classes, opt-in (job-classes.mjs)
//
// Every `glass <agent>` run is a session with its own task id; its rows, context
// turns and breakdown are keyed by it, and closing it archives the span and lets
// the file adapters fill what the proxy could not see. Live sessions are kept in
// run/sessions.json: a daemon that stops (an update, `glass stop`) leaves the
// running ones there, and the next daemon re-adopts every one whose `glass
// <agent>` process still runs — its agent keeps the same token, task and status
// line across the restart. No routing, no providers: each call goes where the
// agent sent it, with the agent's own credentials — unless the user switched the
// opt-in offload on for that agent, and then only easy chat calls go to the
// endpoint the user named, falling back to exactly that forward.
//
// The caller (bin/glass.mjs) sets daemonEnv() on process.env BEFORE importing this
// module — the extracted measurement modules read it at import time.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';

import { accountClause, initTokenDb, resolveTokenDbPath } from '../../proxy/dist/token-usage.js';
import { sanitizeTaskId } from '../../proxy/dist/measurement-span.js';
import { createMeasurement } from '../../proxy/proxy-bridge/measurement.mjs';
import { handleAnthropicMessages, parseRequestJson, readRequestBody } from '../../proxy/proxy-bridge/anthropic-forward.mjs';
import { handleOpenAIPassthrough, forwardPlain, openAIWireOf } from '../../proxy/proxy-bridge/openai-passthrough.mjs';
import { createUsageApi } from '../../proxy/proxy-bridge/usage-api.mjs';
import { createSummaryRunner } from '../../proxy/proxy-bridge/usage-summary-runner.mjs';
import { listTrials, readTrial, readSamples, effectiveStatus, summarize } from '../../proxy/proxy-bridge/model-trials.mjs';
import { attachIntercept } from '../../proxy/proxy-bridge/intercept.mjs';
import { loadRawBodyRedactionPatterns, makeRedactRawBody } from '../../proxy/proxy-bridge/raw-bodies.mjs';
import { canonicalizeModelName } from '../../proxy/proxy-bridge/model-canonical.mjs';
import { sweepAgedCaptures } from '../measurement/context-turns-retention.mjs';
import { captureForegroundTokens } from '../lsl/token/stop-adapter-registry.mjs';
import { sweepVscodeTokenRows } from '../lsl/token/vscode-token-rows.mjs';
import { glassPaths, PKG_ROOT } from './home.mjs';
import { createEgressFetch, upstreamProxy, proxyEnvOf, noProxyOf, egressEnvFor } from './egress.mjs';
import { trialsByTask } from './ab.mjs';
import { createUiApi, abTagOf } from './ui-api.mjs';
import { createLeakScanner } from './ab-leak.mjs';
import { statuslineData, renderReport, TAGS } from './statusline.mjs';
import { createContextTail } from './context-tail.mjs';
import { createUsageSource, codingTokenDb, VSCODE_AGENT } from './combined.mjs';
import { loadCostDefaults, saveExcludedAccounts, saveSources } from './cost.mjs';
import { createNetworkMonitor } from './network.mjs';
import { createOffloadStore } from './offload-store.mjs';
import { createCopilotQuota } from './copilot-quota.mjs';
import { createGlassJobClasses } from './job-classes.mjs';
import { createCluster, createClusterStore } from './cluster.mjs';
import { createUpdateCheck, UPDATE_CHECK_MS } from './update.mjs';
import { createOffloader, createTargetHealth, OFFLOAD_AGENTS, targetProviderId } from '../../proxy/proxy-bridge/offload.mjs';

const PKG = JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'package.json'), 'utf8'));
export const VERSION = PKG.version;
// The online docs' presentation, linked from the UI's header (each target's own site).
const DOCS = PKG.homepage ? new URL('overview/', PKG.homepage).href : null;

// Model hosts decrypted by default; ~/.glass/config.json { "interceptHosts": [...] } replaces the list.
export const DEFAULT_INTERCEPT_HOSTS = Object.freeze([
  'copilot-api.*.ghe.com', 'api.githubcopilot.com', 'api.*.githubcopilot.com',
  'api.openai.com', 'api.anthropic.com',
]);

/** The account label for a row, from the host the agent was talking to. */
export function providerFor(host) {
  if (/(^|\.)githubcopilot\.com$/.test(host) || /^copilot-api\./.test(host)) return 'github-copilot';
  if (host === 'api.openai.com') return 'openai';
  if (host === 'api.anthropic.com') return 'anthropic';
  return host;
}

const json = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

/**
 * The offload endpoint is on the user's own network (a model server on this
 * machine, a cluster on the LAN or VPN) unless it is a public host: those go
 * direct, since a corporate proxy cannot reach a private address anyway.
 */
export function isPrivateHost(hostname) {
  const h = String(hostname || '').replace(/^\[|\]$/g, '').toLowerCase();
  if (h === 'localhost' || h === '::1' || !h.includes('.') || h.endsWith('.local') || h.endsWith('.internal')) return true;
  const m = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(h);
  if (!m) return /^f[cd][0-9a-f]{2}:/.test(h);
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
}

/**
 * A browser page may not drive the daemon's write routes: a cross-site form or
 * fetch cannot set a custom header without a CORS preflight, which the daemon
 * never answers, and an Origin other than the daemon's own is refused outright.
 */
export function uiWriteAllowed(req, port) {
  if (req.headers['x-glass-ui'] !== '1') return false;
  if (!String(req.headers['content-type'] || '').startsWith('application/json')) return false;
  const origin = req.headers.origin;
  if (!origin) return true;
  return [`http://127.0.0.1:${port}`, `http://localhost:${port}`].includes(origin);
}

async function readJson(req) {
  let raw = '';
  for await (const c of req) raw += c;
  try { return raw ? JSON.parse(raw) : {}; } catch { return null; }
}

function stamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function readConfig(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; }
}

/** The model hosts the daemon of `home` decrypts: config.json's interceptHosts, else the default list. */
export function interceptHostsOf(home) {
  const { interceptHosts } = readConfig(glassPaths(home).config);
  return Array.isArray(interceptHosts) && interceptHosts.length ? interceptHosts : [...DEFAULT_INTERCEPT_HOSTS];
}

/** A user-supplied upstream for claude: https anywhere, http only on loopback. */
function safeUpstream(raw) {
  if (!raw) return '';
  try {
    const u = new URL(raw);
    if (u.protocol === 'https:' || (u.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname))) {
      return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, '')}`;
    }
  } catch { /* fall through */ }
  return '';
}

// The Copilot API hosts opencode's github-copilot provider talks to: copilot-api.<tenant>
// for an enterprise login, api[.<plan>].githubcopilot.com otherwise.
const COPILOT_API_HOST = /^(copilot-api\.[a-z0-9.-]+|api(\.[a-z0-9-]+)?\.githubcopilot\.com)$/i;

/**
 * A session's relays: provider id → its base URL split into origin and path.
 * http: URLs (a local model server, another tool's proxy), plus https: for the
 * Copilot API only — opencode's github-copilot reaches it through the relay by
 * configuration instead of interception. Any other HTTPS host is intercepted,
 * never relayed: the relay must not become a general forwarder.
 */
export function relaysOf(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [id, url] of Object.entries(raw)) {
    try {
      const u = new URL(String(url));
      const allowed = u.protocol === 'http:' || (u.protocol === 'https:' && COPILOT_API_HOST.test(u.hostname));
      if (!allowed || !/^[\w.@:+~-]+$/.test(id)) continue;
      out[id] = { origin: u.origin, path: u.pathname.replace(/\/+$/, ''), loopback: ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname) };
    } catch { /* skip */ }
  }
  return out;
}

/**
 * Start the daemon.
 *
 * @param {object} o
 * @param {string} o.home              GLASS_HOME
 * @param {number} o.port
 * @param {Function} [o.fetch]         upstream fetch (default: env-proxy aware undici)
 * @param {number} [o.idleMs]          exit after this long with no session and no request
 * @param {number} [o.retentionDays]
 * @param {(line: string) => void} [o.log]
 * @param {object} [o.network]         network monitor (default: coding's probes, see network.mjs)
 * @param {Function} [o.gh]            runs `gh <args>` for the Copilot quota read (default: the real gh)
 * @param {string[]} [o.vscodeUserDirs] VS Code User directories to read Copilot Chat from (default: this machine's)
 * @returns {Promise<{ port: number, url: string, caPath: string, close: () => Promise<void>, closed: Promise<void> }>}
 */
/**
 * Keep the daemon up when a promise rejects with no handler. Node's default ends
 * the process, and with it every agent's connection: one forgotten `.catch()` on
 * a single request (an offload timeout, 2026-12-19) took glass down three times
 * in 20 minutes. The rejection is a bug and is logged as one, with its stack.
 * Synchronous uncaught exceptions still end the process: after one, the state
 * cannot be trusted.
 */
export function guardRejections(logErr, proc = process) {
  const onRejection = (reason) => {
    logErr(`unhandled rejection (daemon kept running): ${reason?.stack || reason}`);
  };
  proc.on('unhandledRejection', onRejection);
  return () => proc.off('unhandledRejection', onRejection);
}

export async function startDaemon({
  home, port, fetch, idleMs = 30 * 60_000, tickMs = 60_000, retentionDays = 7,
  log = (l) => process.stdout.write(`${new Date().toISOString()} ${l}\n`), network,
  gh, vscodeUserDirs, launchUpdate,
  // coding's proxy on this machine, asked for its standard model (offload dialog).
  codingProxyPort = Number(process.env.LLM_CLI_PROXY_PORT) || 12435,
}) {
  const p = glassPaths(home);
  for (const d of [p.data, p.ca, p.logs]) fs.mkdirSync(d, { recursive: true });
  const logErr = (l) => log(`ERROR ${l}`);
  // The last tunnel the upstream proxy refused, for the network popup.
  let lastRefusal = null;
  const makeEgress = (env) => createEgressFetch(env, port, {
    onRefusal: (r) => {
      lastRefusal = r;
      logErr(`upstream proxy refused the tunnel to ${r.host} (HTTP ${r.status})`);
    },
  });
  // The proxy settings of the newest session's shell. They start as the daemon's
  // own environment (the shell of the first `glass` command) and follow each new
  // session: a daemon started at home must not keep going direct after you join VPN.
  let shellEnv = proxyEnvOf(process.env);
  // What egress uses: the shell's settings, corrected by the network monitor's
  // last probe when the machine has moved since that shell was opened.
  let egressEnv = shellEnv;
  // glass's own port, for "a proxy pointing back at glass is no proxy": the
  // requested one until the server is bound (port 0 binds a random one).
  let selfPort = port;
  let egress = fetch || makeEgress(egressEnv);
  function applyEgress(network, cause) {
    const { env: next, why } = egressEnvFor(shellEnv, network, selfPort);
    const before = upstreamProxy(egressEnv, selfPort);
    const after = upstreamProxy(next, selfPort);
    if (before === after && noProxyOf(egressEnv) === noProxyOf(next)) return;
    egressEnv = next;
    if (!fetch) egress = makeEgress(next);
    intercept.setUpstream({ upstreamProxy: after, noProxy: noProxyOf(next) });
    log(`egress proxy ${before || 'direct'} → ${after || 'direct'} (${why || cause})`);
  }
  function adoptProxyEnv(env) {
    if (!env || typeof env !== 'object') return;
    shellEnv = proxyEnvOf(env);
    applyEgress(netMonitor.facts(), 'proxy settings of the newest glass session');
  }
  const direct = fetch || createEgressFetch({}, port); // a relay to loopback never takes the corporate proxy
  const config = readConfig(p.config);
  // GitHub's month-to-date count for the Copilot account (copilot-quota.mjs):
  // `gh` asks with its own login, through the same egress proxy as the agents.
  const copilotQuota = createCopilotQuota({
    statePath: path.join(p.run, 'copilot-quota.json'), config,
    env: () => ({ ...process.env, ...egressEnv }), log, ...(gh ? { run: gh } : {}),
  });
  // A newer glass release (update.mjs): offered on the status line and in the UI.
  // The update it starts must replace this daemon: its home and port, not the defaults.
  const updateCheck = createUpdateCheck({
    version: VERSION, dir: p.run, config,
    env: () => ({ ...process.env, ...egressEnv, GLASS_HOME: home, GLASS_PORT: String(selfPort) }), log, ...(gh ? { run: gh } : {}), ...(launchUpdate ? { launch: launchUpdate } : {}),
  });

  const tokenDb = initTokenDb(p.data);
  const redactRawBody = makeRedactRawBody(loadRawBodyRedactionPatterns(PKG_ROOT, process.env.LLM_PROXY_REDACTION_CONFIG));
  const measurement = createMeasurement({
    dataDir: p.data,
    tokenDb: () => tokenDb,
    redactRawBody,
    canonicalModel: canonicalizeModelName,
    log,
    logErr,
  });
  // Where coding is installed too, the usage views read its rows as well
  // (combined.mjs; cost.json includeCoding switches it off), and VS Code's
  // estimated Copilot Chat rows unless includeVscode is false, and with the
  // offload target under one name: coding's router calls the same endpoint by its
  // own provider id, and without this the views show one server as two accounts.
  // Per-session views read glass's own DB.
  // offloadStore is created further down; the target is read per request.
  const offloadTarget = () => {
    const { target } = offloadStore.getConfig();
    return { provider: targetProviderId(target.name), url: target.url };
  };
  const usageSource = createUsageSource({
    own: () => tokenDb,
    glassDbPath: resolveTokenDbPath(p.data),
    wanted: () => loadCostDefaults(home).includeCoding !== false,
    vscodeWanted: () => loadCostDefaults(home).includeVscode !== false,
    target: offloadTarget,
    log,
  });
  // The account selection lives in ~/.glass/cost.json (cost.mjs) and filters
  // every usage read, as coding's proxy does with its cost settings.
  // The summary runs on a worker thread (usage-summary-worker.mjs builds the
  // same union as usageSource): computed inline, an `hours=all` summary held
  // this one thread — and every agent call it forwards — for seconds.
  const usageSummary = createSummaryRunner({
    dbPath: resolveTokenDbPath(p.data),
    workerUrl: new URL('./usage-summary-worker.mjs', import.meta.url),
  });
  const summarizeUsage = (opts) => {
    const st = usageSource.state();
    return usageSummary({
      ...opts,
      source: { coding: st.included ? st.path : null, vscode: loadCostDefaults(home).includeVscode !== false, target: offloadTarget() },
    });
  };
  // The A/B trials by task id, for the routing views: running ones from their open sessions.
  const abTrials = () => trialsByTask(p.data, [...sessions.values()]);
  const usageRead = createUsageApi({
    tokenDb: () => usageSource.handle(),
    summarize: summarizeUsage,
    measurement,
    abTrials,
    // What /api/token-usage/decisions says glass's policy is: it offloads to its
    // endpoint and keeps everything else on the agent's own model (no standard model).
    policy: () => {
      const c = offloadStore.getConfig();
      return {
        standardModel: null,
        standardNote: 'the agent\u2019s own model',
        offload: c.enabled && Boolean(c.target.url),
        targets: c.enabled && c.target.url ? [{ provider: targetProviderId(c.target.name), network: null }] : [],
        network: null,
      };
    },
    accounts: {
      excluded: () => loadCostDefaults(home).excludeAccounts ?? [],
      setExcluded: (list) => saveExcludedAccounts(home, list),
    },
  });

  // ── opt-in offload ──
  // One store of cluster.json and its keys, shared: offload to a cluster gateway uses CLUSTER_OPS_KEY.
  const clusterStore = createClusterStore(home);
  const offloadStore = createOffloadStore(home, { cluster: clusterStore });
  // Job classes (job-classes.mjs): off until the user switches labelling on; then
  // the user's own Copilot account labels each human turn in the background.
  const jobClasses = createGlassJobClasses({
    home, dataDir: p.data, db: tokenDb.db, redact: redactRawBody, pkgRoot: PKG_ROOT,
    githubHost: () => copilotQuota.view().host, version: VERSION, log, logErr,
    fetch: (...a) => egress(...a), ghEnv: () => ({ ...process.env, ...egressEnv }), ...(gh ? { run: gh } : {}),
  });
  const onTurn = jobClasses.onTurn;
  const targetFetch = (url, init) => {
    let host = '';
    try { host = new URL(url).hostname; } catch { /* egress */ }
    return (isPrivateHost(host) ? direct : egress)(url, init);
  };
  const offloadHealth = createTargetHealth({
    fetch: targetFetch, getConfig: offloadStore.getConfig, getKey: offloadStore.getKey, setTimer: () => null, clearTimer: () => {},
  });
  const offloader = createOffloader({ fetch: targetFetch, getConfig: offloadStore.getConfig, getKey: offloadStore.getKey, health: offloadHealth });
  const offload = { offloader, getConfig: offloadStore.getConfig };
  // A `glass ab` trial measures the model its variant names: offload would answer with another.
  const offloadFor = (s) => (s?.ab ? null : offload);
  // A GPU cluster's nodes (cluster.mjs): only with cluster.json, polled only while the page reads it.
  const cluster = createCluster({ home, fetch: targetFetch, log, store: clusterStore });
  // Probed only while offload is on: a switched-off feature makes no network call.
  const probeIfOn = () => (offloadStore.getConfig().enabled ? offloadHealth.probe() : Promise.resolve(offloadHealth.state));
  probeIfOn().catch(() => {});
  const offloadTimer = setInterval(() => { probeIfOn().catch(() => {}); }, 60_000);
  offloadTimer.unref();
  // The standard model of coding's proxy, when one runs on this machine: it
  // answers the proxy-auto turns of agents that reach that proxy (pi does, when
  // coding is installed), so the offload dialog shows it beside the endpoint and
  // writes it to the same shared offload.json. Asked over loopback with a short
  // timeout and cached for 30 s; null (no field) when nothing answers — glass on
  // its own passes the agent's own model through and has no standard model.
  let standardCache = { at: 0, value: null };
  async function codingStandard({ fresh = false } = {}) {
    if (!fresh && Date.now() - standardCache.at < 30_000) return standardCache.value;
    let value = null;
    try {
      const r = await direct(`http://127.0.0.1:${codingProxyPort}/api/llm/offload`, { signal: AbortSignal.timeout(1500) });
      const j = r.ok ? await r.json() : null;
      value = j?.standard && typeof j.standard === 'object' ? j.standard : null;
    } catch { /* no coding proxy here */ }
    standardCache = { at: Date.now(), value };
    return value;
  }
  const offloadViewWithStandard = async (opts) => {
    const standard = await codingStandard(opts);
    return standard ? { ...offloadView(), standard } : offloadView();
  };

  const offloadView = () => {
    const cfg = offloadStore.getConfig();
    return {
      config: cfg, ...(({ key, file, path: keyPath, problem }) => ({ keySet: Boolean(key), keyFile: file, keyPath, keyProblem: problem }))(offloadStore.keyState()), agents: OFFLOAD_AGENTS,
      // The machine's shared offload settings (coding's proxy reads the same file).
      settings: { file: offloadStore.file, envFile: offloadStore.keyFile },
      health: { ...offloadHealth.state, current: offloadHealth.state.url === cfg.target.url },
      counters: { ...offloader.counters }, inFlight: offloader.inFlight(),
    };
  };

  // ── sessions ──
  const sessions = new Map(); // token → session
  const sessionsFile = path.join(p.run, 'sessions.json');
  const alive = (pid) => {
    if (!pid) return false;
    try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; }
  };
  // Owner-only: the file holds the sessions' proxy credentials.
  function saveSessions() {
    try {
      fs.mkdirSync(p.run, { recursive: true });
      fs.writeFileSync(sessionsFile, `${JSON.stringify([...sessions.values()], null, 2)}\n`, { mode: 0o600 });
    } catch (err) {
      logErr(`sessions save: ${err.message}`);
    }
  }
  const publicSessions = () => [...sessions.values()].map(({ token, relays, ...s }) => s);
  // The named live session, else the newest (`glass watch` with no --task).
  const liveSession = (want) => {
    const live = [...sessions.values()].sort((x, y) => y.started_at.localeCompare(x.started_at));
    return want ? live.find((x) => x.taskId === want) : live[0];
  };
  const uiRead = createUiApi({
    uiDir: path.join(PKG_ROOT, 'ui'), dataDir: p.data, tokenDb: () => tokenDb, usageDb: () => usageSource.handle(),
    dbPath: resolveTokenDbPath(p.data), measurement, liveSessions: publicSessions,
    accountFilter: () => accountClause(loadCostDefaults(home).excludeAccounts ?? []),
  });
  // VS Code is offered once glass has read a Copilot Chat request from it.
  const vscodeFound = () => {
    try { return Boolean(tokenDb.db.prepare(`SELECT 1 FROM token_usage WHERE agent = ? LIMIT 1`).get(VSCODE_AGENT)); } catch { return false; }
  };
  const sourcesView = () => {
    const found = vscodeFound();
    usageSource.handle(); // looks at Copilot's call log, so state() can say it is unusable
    return { coding: usageSource.state(), vscode: { found, included: found && loadCostDefaults(home).includeVscode !== false } };
  };
  // [N:… P:…]: probed only while a session is live (nothing else reads it).
  const netMonitor = network || createNetworkMonitor({ log });
  netMonitor.start({ active: () => sessions.size > 0 });
  // A network change after the session's shell was opened: re-pick egress.
  netMonitor.subscribe?.((facts) => applyEgress(facts, 'proxy settings of the newest glass session'));
  let lastActivity = Date.now();
  const touch = () => { lastActivity = Date.now(); };

  function openSession(body) {
    const agent = String(body.agent || '');
    // Inside glass's tmux session the id starts with its name (glass-claude-0688), so
    // the routing view can show which session a call came from (sessionLabelOf).
    const tmuxName = typeof body.tmux === 'string' && body.tmux.startsWith(`glass-${agent}-`) && /^glass-[a-z0-9]+-[0-9a-f]{4}$/.test(body.tmux) ? body.tmux : `glass-${agent}`;
    const taskId = sanitizeTaskId(`${tmuxName}-${stamp()}-${crypto.randomBytes(3).toString('hex')}`);
    const token = crypto.randomBytes(18).toString('base64url');
    const s = {
      token, taskId, agent, intercept: body.intercept !== false,
      cwd: typeof body.cwd === 'string' ? body.cwd : '', project: typeof body.project === 'string' ? body.project : '',
      pid: Number(body.pid) || null, started_at: new Date().toISOString(), relays: relaysOf(body.relays),
      ...abTagOf(body.ab),
      ...(typeof body.leak === 'string' && path.isAbsolute(body.leak) ? { leak: body.leak } : {}),
    };
    if (s.leak && !leakScannerOf(s)) throw new Error(`leak spec ${s.leak} could not be read`);
    sessions.set(token, s);
    saveSessions();
    netMonitor.tick(); // the first status line should not wait a whole interval
    log(`session open ${taskId} (${agent}${s.intercept ? '' : ', no intercept'})`);
    return s;
  }

  async function closeSession(token) {
    const s = sessions.get(token);
    if (!s) return null;
    sessions.delete(token);
    saveSessions();
    const span = {
      task_id: s.taskId, agent: s.agent, started_at: s.started_at, ended_at: new Date().toISOString(),
      meta: {
        source: 'glass', cwd: s.cwd, project: s.project, intercept: s.intercept, ...(s.ab ? { ab: s.ab } : {}),
        ...(s.leak ? { leak: leakVerdict(s) } : {}),
      },
    };
    leakScanners.delete(s.token);
    try {
      const dir = path.join(p.data, 'measurements');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, `${s.taskId}.json`), `${JSON.stringify(span, null, 2)}\n`);
    } catch (err) {
      logErr(`span archive ${s.taskId}: ${err.message}`);
    }
    // File adapters fill what the proxy could not see. An intercepted session's
    // model calls are all on the wire — opencode's adapter would re-add its
    // github-copilot calls under a different key (in coding that provider
    // bypasses the proxy) — so adapters run only for claude, whose adapter dedups
    // on the request id, and for --no-intercept sessions, where they are the
    // measurement — unless opencode's github-copilot (the only provider its
    // adapter imports) was relayed, and so is on the wire already.
    const relayedCopilot = s.agent === 'opencode' && Boolean(s.relays?.['github-copilot']);
    let adapters = s.intercept ? 'skipped (intercepted)' : 'skipped (github-copilot relayed)';
    if (s.agent === 'claude' || (!s.intercept && !relayedCopilot)) {
      try {
        // byokMetered: false — a copilot BYOK provider is the user's own here,
        // not coding's proxy, so its calls are on no wire glass measured.
        const r = await captureForegroundTokens(span, { agent: s.agent, reconcile: true, byokMetered: false, dbPath: resolveTokenDbPath(p.data) });
        adapters = typeof r === 'number' ? `${r} rows` : JSON.stringify(r);
      } catch (err) {
        adapters = `failed: ${err.message}`;
        logErr(`adapter capture ${s.taskId}: ${err.message}`);
      }
    }
    log(`session close ${s.taskId} (adapters: ${adapters})`);
    return { ...span, adapters };
  }

  // The session an intercepted request belongs to: its Proxy-Authorization token,
  // else — for a client that sent none — the only live intercepting session. A
  // token this daemon does not know is never guessed: filed under the only live
  // session, an orphaned agent's calls would count as another agent's.
  // ── leak scanning (ab-leak.mjs) ──
  // A session opened with a leak spec (glass ab --leak-term/--leak-file) has every model
  // request scanned before it is forwarded: the body is read here, scanned, and handed
  // on unchanged (the forwarders read it with one async iteration, which the replay
  // serves). The verdict goes into the session's span when it closes.
  const leakScanners = new Map();
  function leakScannerOf(s) {
    if (!s?.leak) return null;
    let sc = leakScanners.get(s.token);
    if (!sc) {
      try { sc = { scanner: createLeakScanner(JSON.parse(fs.readFileSync(s.leak, 'utf8'))), unscanned: 0 }; } catch { return null; }
      leakScanners.set(s.token, sc);
    }
    return sc;
  }
  async function scanForLeaks(s, req) {
    const sc = leakScannerOf(s);
    if (!sc || req.method !== 'POST') return;
    const raw = await readRequestBody(req);
    req[Symbol.asyncIterator] = async function* replay() { yield raw; };
    const body = parseRequestJson(raw, req.headers['content-encoding']);
    if (body) sc.scanner.scan(body);
    else sc.unscanned += 1;
  }
  const pathIsModelCall = (req) => req.method === 'POST'
    && ((req.url || '').split('?')[0].startsWith('/v1/messages') || Boolean(openAIWireOf(req.url)));
  function leakVerdict(s) {
    const sc = leakScannerOf(s);
    if (!sc) return { error: `leak spec ${s.leak} could not be read`, contaminated: null, hits: [] };
    return { ...sc.scanner.result(), unscanned: sc.unscanned };
  }

  function sessionForBinding(binding) {
    if (binding) return sessions.get(binding) || null;
    const live = [...sessions.values()].filter((s) => s.intercept && s.agent !== 'claude');
    return live.length === 1 ? live[0] : null;
  }

  async function onIntercepted(req, res, { host, binding }) {
    touch();
    // The request goes where the agent connected to, not where its Host header points:
    // naming another host inside a decrypted connection would make this an open forwarder.
    const connected = req.socket.glassHost;
    if (connected && host.toLowerCase() !== connected.toLowerCase()) {
      logErr(`intercept ${connected}: refused a request for host ${host}`);
      return json(res, 421, { error: `connected to ${connected}, asked for ${host}` });
    }
    const s = sessionForBinding(binding);
    const agent = s?.agent || 'unknown';
    const taskId = s?.taskId || '';
    if (s && pathIsModelCall(req)) await scanForLeaks(s, req);
    const upstreamBase = `https://${host}`;
    const provider = providerFor(host);
    if (provider === 'github-copilot') copilotQuota.noteApiHost(host);
    const pathOnly = (req.url || '').split('?')[0];
    if (req.method === 'POST' && pathOnly.startsWith('/v1/messages')) {
      return handleAnthropicMessages(req, res, {
        measurement, fetch: egress, upstreamBase, agent, provider, subscription: '',
        bindTaskId: () => taskId, logErr, onTurn,
      });
    }
    if (req.method === 'POST' && openAIWireOf(req.url)) {
      return handleOpenAIPassthrough(req, res, {
        measurement, fetch: egress, upstreamBase, provider, agent, taskId, project: s?.project || '', logErr, offload: offloadFor(s), onTurn,
      });
    }
    return forwardPlain(req, res, { fetch: egress, upstreamBase, logErr });
  }

  // /relay/<token>/<provider><rest> → <provider's base URL><rest>, measured like an
  // intercepted call. The token keeps it from being an open forwarder.
  async function onRelay(req, res) {
    const m = /^\/relay\/([^/]+)\/([^/?]+)(.*)$/.exec(req.url || '');
    const s = m && sessions.get(decodeURIComponent(m[1]));
    const relay = s && s.relays[decodeURIComponent(m[2])];
    if (!relay) return json(res, 404, { error: 'no such relay' });
    const provider = decodeURIComponent(m[2]);
    req.url = `${relay.path}${m[3]}` || '/';
    await scanForLeaks(s, req);
    const upstreamBase = relay.origin;
    const via = relay.loopback ? direct : egress;
    // Another local proxy (coding's, on 12435) records the call too. Named with this
    // session, its copy is filed under glass's task id, which the combined usage
    // view drops (combined.mjs) — so the call counts once. A model server ignores them.
    if (relay.loopback) {
      Object.assign(req.headers, { 'x-task-id': s.taskId, 'x-agent': s.agent });
      if (s.project) req.headers['x-project'] = s.project;
    }
    const pathOnly = req.url.split('?')[0];
    if (req.method === 'POST' && pathOnly.endsWith('/messages')) {
      return handleAnthropicMessages(req, res, {
        measurement, fetch: via, upstreamBase, agent: s.agent, provider, subscription: '',
        bindTaskId: () => s.taskId, logErr, onTurn,
      });
    }
    return handleOpenAIPassthrough(req, res, {
      measurement, fetch: via, upstreamBase, provider, agent: s.agent, taskId: s.taskId, project: s.project, logErr, offload: offloadFor(s), onTurn,
    });
  }

  let shuttingDown = false;
  let resolveClosed;
  const closed = new Promise((r) => { resolveClosed = r; });

  // Parses only what each session's context log gained since the last refresh.
  const contextTail = createContextTail({ root: path.join(p.data, 'measurements') });
  const lineData = (session) => statuslineData({
    session, db: tokenDb?.db, costDb: usageSource.handle()?.db, measurement, contextTail, egress: upstreamProxy(egressEnv, selfPort), network: netMonitor.facts(), glass: VERSION,
    refusal: lastRefusal, offload: { config: offloadStore.getConfig(), reachable: offloadHealth.usable(offloadStore.getConfig()) },
    costCfg: loadCostDefaults(home), update: updateCheck.available(),
  });

  // The handler's own catch answers a failed request; this one is the floor
  // under it: no request may end the daemon, whatever a route returns.
  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch((err) => {
      logErr(`${req.method} ${req.url}: ${err?.stack || err}`);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  async function handleRequest(req, res) {
    touch();
    try {
      const url = req.url || '';
      if (req.method === 'GET' && url === '/health') {
        return json(res, 200, { ok: true, glass: VERSION, docs: DOCS, pid: process.pid, port, sessions: sessions.size, data: p.data, update: updateCheck.available() });
      }
      if (url === '/sessions' && req.method === 'POST') {
        const body = await readJson(req);
        if (!body || !['claude', 'copilot', 'opencode', 'pi'].includes(body.agent)) return json(res, 400, { error: 'agent must be claude, copilot, opencode or pi' });
        adoptProxyEnv(body.proxyEnv);
        let s;
        try { s = openSession(body); } catch (err) { return json(res, 400, { error: err.message }); }
        return json(res, 200, { taskId: s.taskId, token: s.token, caPath: intercept.caPath });
      }
      if (url === '/sessions' && req.method === 'GET') {
        return json(res, 200, { sessions: publicSessions() });
      }
      if (url.startsWith('/sessions/') && req.method === 'DELETE') {
        const span = await closeSession(decodeURIComponent(url.slice('/sessions/'.length)));
        return span ? json(res, 200, span) : json(res, 404, { error: 'no such session' });
      }
      // The Cost tab's prices without coding's settings API: the contract
      // discount / FX from the build's and the user's cost files (cost.mjs).
      if (req.method === 'GET' && url === '/api/cost-defaults') return json(res, 200, loadCostDefaults(home));
      // No settings API here, said as an answer rather than a 404: the page asks
      // on every load, and a 404 is a red console error each time. `settings:
      // null` sends it to /api/cost-defaults, as the 404 did.
      if (req.method === 'GET' && url === '/api/llm/settings') return json(res, 200, { settings: null });
      // The Sessions page reads a run's observations and digests where coding
      // records them; glass records neither. An empty list, not a 404 per run.
      if (req.method === 'GET' && (url.split('?')[0] === '/api/observations' || url.split('?')[0] === '/api/digests')) {
        return json(res, 200, { data: [] });
      }
      if (req.method === 'GET' && (url === '/api/statusline' || url.startsWith('/api/statusline?'))) {
        const want = new URL(url, 'http://localhost').searchParams.get('task_id');
        const s = liveSession(want);
        if (!s) return json(res, 404, { error: want ? `no live session ${want}` : 'no live session' });
        return json(res, 200, { ...lineData(s), ca_path: intercept.caPath });
      }
      if (req.method === 'GET' && (url === '/report/net' || url.startsWith('/report/net?'))) {
        // The network field's link outside tmux (Claude Code's own status line,
        // glass watch): the popup's report, as a page.
        const s = liveSession(new URL(url, 'http://localhost').searchParams.get('task'));
        const text = s ? renderReport(TAGS.net, { d: lineData(s), port, caPath: intercept.caPath }) : 'No live glass session.';
        const esc = text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        res.end(`<!doctype html><meta charset="utf-8"><title>glass · network</title>`
          + `<style>body{font:14px/1.5 ui-monospace,Menlo,Consolas,monospace;margin:24px;background:#fff;color:#111}`
          + `@media (prefers-color-scheme:dark){body{background:#111;color:#ddd}}</style><pre>${esc}</pre>`);
        return undefined;
      }
      if (url === '/stop' && req.method === 'POST') {
        json(res, 200, { stopping: true });
        setImmediate(() => shutdown('stop requested'));
        return undefined;
      }
      if (req.method === 'POST' && url.split('?')[0].startsWith('/v1/messages')) {
        const upstreamBase = safeUpstream(req.headers['x-glass-upstream']) || 'https://api.anthropic.com';
        delete req.headers['x-glass-upstream'];
        const taskOf = typeof req.headers['x-task-id'] === 'string' ? req.headers['x-task-id'].trim() : '';
        const bound = taskOf && [...sessions.values()].find((x) => x.taskId === taskOf);
        if (bound) await scanForLeaks(bound, req);
        // Which account a direct call bills is the login's KIND, read from which
        // header carries it — never from the credential: an x-api-key is a metered
        // API key, an Authorization bearer is a Claude subscription (Max or Pro,
        // indistinguishable on the wire). An LLM proxy in between names the
        // account itself (x-llm-provider), which takes precedence in the forward.
        const provider = req.headers['x-api-key'] ? 'anthropic-api' : 'anthropic';
        // `return await`, not `return`: a promise returned from inside this try
        // bypasses its catch. A client that hangs up mid-request rejects it
        // ('aborted'), and unawaited that rejection went unhandled and ended the
        // daemon — every glass session lost its API at once.
        return await handleAnthropicMessages(req, res, {
          measurement, fetch: egress, upstreamBase, provider, subscription: '', logErr, onTurn,
        });
      }
      if (url.startsWith('/api/job-classes') && await jobClasses.handle(req, res, {
        json, readJson, writeAllowed: (r) => uiWriteAllowed(r, selfPort),
      })) return undefined;
      if (url === '/api/offload' && req.method === 'GET') return json(res, 200, await offloadViewWithStandard());
      if (url.split('?')[0] === '/api/cluster') {
        if (req.method !== 'GET') return json(res, 405, { error: 'the cluster is read-only here — cluster.json configures it' });
        return json(res, 200, /[?&]peek=1\b/.test(url) ? cluster.peek() : await cluster.read());
      }
      if (url.startsWith('/api/offload') && req.method !== 'GET') {
        if (!uiWriteAllowed(req, selfPort)) return json(res, 403, { error: 'offload settings change only from the glass UI or CLI' });
        const body = await readJson(req);
        if (!body) return json(res, 400, { error: 'body must be JSON' });
        if (url === '/api/offload' && req.method === 'PATCH') {
          // A standard model must be one coding's proxy serves; without that proxy
          // there is nothing it could apply to.
          if (typeof body.standardModel === 'string' && body.standardModel.trim()) {
            const standard = await codingStandard({ fresh: true });
            if (!standard) return json(res, 400, { error: 'no coding proxy answers on this machine, so there is no standard model to set' });
            if (standard.choices?.length && !standard.choices.includes(body.standardModel.trim())) {
              return json(res, 400, { error: `standard model "${body.standardModel.trim()}" is not one of ${standard.choices.join(', ')}` });
            }
          }
          const before = offloadStore.getConfig();
          const next = offloadStore.update(body);
          log(`offload settings changed: ${next.enabled ? 'on' : 'off'} for ${OFFLOAD_AGENTS.filter((a) => next.agents[a]).join(', ') || 'no agent'}`);
          if (next.enabled && (!before.enabled || before.target.url !== next.target.url)) await probeIfOn();
          // fresh: coding's proxy re-reads the file on its next load, so its view now says what is in force.
          return json(res, 200, await offloadViewWithStandard({ fresh: 'standardModel' in body }));
        }
        if (url === '/api/offload/key' && req.method === 'PUT') {
          offloadStore.setKey(body.key);
          await probeIfOn();
          return json(res, 200, await offloadViewWithStandard());
        }
        if (url === '/api/offload/test' && req.method === 'POST') {
          // An explicit test probes even while offload is off: it is how the user
          // checks an endpoint before switching it on.
          await offloadHealth.probe();
          return json(res, 200, await offloadViewWithStandard());
        }
        return json(res, 404, { error: `no route for ${req.method} ${url}` });
      }
      if (url === '/api/glass/sources' && req.method === 'GET') return json(res, 200, sourcesView());
      if (url.split('?')[0] === '/api/glass/copilot-quota' && req.method === 'GET') {
        return json(res, 200, await copilotQuota.refresh({ force: /[?&]refresh=1\b/.test(url) }));
      }
      if (url.split('?')[0] === '/api/glass/update') {
        if (req.method === 'GET') return json(res, 200, await updateCheck.refresh({ force: /[?&]refresh=1\b/.test(url) }));
        if (req.method !== 'POST') return json(res, 405, { error: 'GET or POST' });
        if (!uiWriteAllowed(req, selfPort)) return json(res, 403, { error: 'an update starts only from the glass UI' });
        const r = updateCheck.start();
        return json(res, r.ok ? 202 : 409, r);
      }
      if (url === '/api/glass/sources') {
        if (req.method !== 'PUT') return json(res, 405, { error: 'GET or PUT' });
        if (!uiWriteAllowed(req, selfPort)) return json(res, 403, { error: 'sources change only from the glass UI' });
        const body = await readJson(req);
        const given = ['coding', 'vscode'].filter((k) => body && k in body);
        if (!given.length || given.some((k) => typeof body[k] !== 'boolean')) {
          return json(res, 400, { error: 'expected { coding?: boolean, vscode?: boolean }' });
        }
        saveSources(home, body);
        usageSource.recheck();
        if ('coding' in body) log(`usage views: coding's figures ${body.coding ? 'included' : 'left out'}`);
        if ('vscode' in body) log(`usage views: VS Code's Copilot Chat ${body.vscode ? 'included' : 'left out'}`);
        return json(res, 200, sourcesView());
      }
      // The account selection is a setting like offload's: same gate on its write.
      if (url.startsWith('/api/token-usage/accounts') && req.method !== 'GET' && !uiWriteAllowed(req, selfPort)) {
        return json(res, 403, { error: 'the account selection changes only from the glass UI' });
      }
      // Model trials, read-only: a coding machine's (rapid-llm-proxy
      // model-trials.mjs), kept next to coding's token DB. They are started and
      // accepted in coding's dashboard, where the proxy that runs them lives.
      if (url.split('?')[0] === '/api/trials' || url.startsWith('/api/trials/')) {
        if (req.method !== 'GET') return json(res, 405, { error: "trials are started and accepted in coding's dashboard" });
        const db = codingTokenDb();
        const dir = db ? path.join(path.dirname(db), 'trials') : null;
        const view = (t) => {
          const samples = readSamples(dir, t.id);
          return { trial: { ...t, status: effectiveStatus(t, samples) }, summary: summarize(t, samples), samples };
        };
        const id = url.split('?')[0].slice('/api/trials/'.length);
        if (!id) return json(res, 200, { trials: dir ? listTrials(dir).map((t) => { const v = view(t); return { ...v.trial, summary: v.summary }; }) : [] });
        const trial = dir ? readTrial(dir, id) : null;
        return trial ? json(res, 200, view(trial)) : json(res, 404, { error: `no trial ${id}` });
      }
      if (url.startsWith('/relay/')) return await onRelay(req, res);
      if (usageRead(req, res)) return undefined;
      if (await uiRead(req, res)) return undefined;
      return json(res, 404, { error: `no route for ${req.method} ${url.split('?')[0]}` });
    } catch (err) {
      logErr(`${req.method} ${req.url}: ${err?.stack || err}`);
      if (!res.headersSent) json(res, 500, { error: String(err?.message || err) });
      else res.end();
      return undefined;
    }
  }

  const intercept = attachIntercept(server, {
    caDir: p.ca,
    hosts: interceptHostsOf(home),
    upstreamProxy: upstreamProxy(egressEnv, port),
    noProxy: noProxyOf(egressEnv),
    onRequest: onIntercepted,
    logErr,
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  const boundPort = server.address().port;
  selfPort = boundPort;
  fs.writeFileSync(p.lock, `${JSON.stringify({ pid: process.pid, port: boundPort, glass: VERSION, started_at: new Date().toISOString() }, null, 2)}\n`);

  // Re-adopt the previous daemon's sessions — only now, with the port won, so a
  // daemon that loses the race never touches the running one's sessions. Those
  // whose agent has exited meanwhile are closed (span archived, adapters run).
  let previous = [];
  try { previous = JSON.parse(fs.readFileSync(sessionsFile, 'utf8')); } catch { /* none */ }
  for (const s of Array.isArray(previous) ? previous : []) {
    // taskId names the span file closeSession writes: a stored id must already be a
    // sanitized one (sanitizeTaskId throws on an unsafe one — skip it, don't crash).
    let safeId = false;
    try { safeId = typeof s?.taskId === 'string' && sanitizeTaskId(s.taskId) === s.taskId; } catch { /* unsafe */ }
    if (s && typeof s.token === 'string' && safeId) {
      sessions.set(s.token, { ...s, relays: s.relays || {} });
    }
  }
  let ended = 0;
  for (const s of [...sessions.values()]) if (!alive(s.pid)) { await closeSession(s.token); ended++; }
  if (sessions.size || ended) log(`re-adopted ${sessions.size} live session(s) from the previous daemon, closed ${ended} that had ended`);
  if (sessions.size) netMonitor.tick(); // their status lines should not wait a whole interval
  log(`glass ${VERSION} daemon on 127.0.0.1:${boundPort} (data ${p.data}, CA ${intercept.caPath})`);

  const sweep = () => {
    try {
      const r = sweepAgedCaptures({
        measurementsDir: path.join(p.data, 'measurements'),
        breakdownsDir: path.join(p.data, 'llm-proxy', 'context-breakdown'),
        retentionDays, log,
      });
      if (r.removed) log(`retention: removed ${r.removed} of ${r.checked} captures older than ${retentionDays} days`);
    } catch (err) {
      logErr(`retention sweep: ${err.message}`);
    }
  };
  sweep();
  const sweepTimer = setInterval(sweep, 3_600_000);

  // What glass observes without being in anyone's path: VS Code's Copilot Chat
  // requests, read from the chat sessions VS Code keeps (into glass's own DB —
  // coding's is merged into the views, so one writer means one count), and
  // GitHub's month-to-date figure for the account. Neither counts as activity:
  // an idle daemon still shuts down.
  const vscodeSeen = new Map();
  const observe = () => {
    try {
      const r = sweepVscodeTokenRows({ dbPath: resolveTokenDbPath(p.data), userDirs: vscodeUserDirs, sinceMs: Date.now() - 45 * 86_400_000, seen: vscodeSeen });
      if (r.inserted) log(`vscode: ${r.inserted} Copilot Chat request(s) from ${r.files} session file(s)`);
    } catch (err) {
      logErr(`vscode sweep: ${err.message}`);
    }
    copilotQuota.refresh().catch((err) => logErr(`copilot quota: ${err.message}`));
  };
  observe();
  const observeTimer = setInterval(observe, 15 * 60_000);
  observeTimer.unref();
  const checkUpdate = () => updateCheck.refresh().catch((err) => logErr(`update check: ${err.message}`));
  checkUpdate();
  const updateTimer = setInterval(checkUpdate, UPDATE_CHECK_MS);
  updateTimer.unref();
  // The team's job-class gate, kept current without anyone running publish: this
  // machine's counts out, the team's in (job-classes.mjs autoSync; only once
  // published by hand). Shortly after start, then every 30 minutes, as coding's sync.
  const teamSync = () => jobClasses.autoSync().catch((err) => logErr(`job classes: team sync: ${err.message}`));
  const teamSyncFirst = setTimeout(teamSync, 60_000);
  teamSyncFirst.unref();
  const teamSyncTimer = setInterval(teamSync, 30 * 60_000);
  teamSyncTimer.unref();
  const idleTimer = setInterval(() => {
    // A `glass <agent>` that was killed never closes its session: reap it, or
    // the daemon would never go idle.
    for (const s of [...sessions.values()]) if (s.pid && !alive(s.pid)) closeSession(s.token);
    if (sessions.size === 0 && Date.now() - lastActivity > idleMs) shutdown(`idle for ${Math.round(idleMs / 60_000)} min`);
  }, tickMs);
  sweepTimer.unref();

  async function shutdown(reason) {
    if (shuttingDown) return;
    shuttingDown = true;
    log(`shutting down: ${reason}`);
    clearInterval(sweepTimer);
    clearInterval(idleTimer);
    clearInterval(offloadTimer);
    cluster.stop();
    clearInterval(observeTimer);
    clearInterval(updateTimer);
    clearTimeout(teamSyncFirst);
    clearInterval(teamSyncTimer);
    await updateCheck.settled();
    await copilotQuota.settled(); // a gh still running would write into the home after exit
    netMonitor.stop();
    // Sessions whose agent still runs stay in sessions.json for the next daemon.
    for (const s of [...sessions.values()]) if (!alive(s.pid)) await closeSession(s.token);
    intercept.close();
    server.closeAllConnections?.();
    await new Promise((r) => server.close(() => r()));
    try {
      const lock = JSON.parse(fs.readFileSync(p.lock, 'utf8'));
      if (lock.pid === process.pid) fs.rmSync(p.lock, { force: true });
    } catch { /* no lock */ }
    usageSource.close();
    // Its worker holds the DB files open until its thread has ended. A summary still
    // being computed cannot be interrupted: do not wait for that one.
    let giveUp;
    await Promise.race([usageSummary.close(), new Promise((r) => { giveUp = setTimeout(r, 2000); })]);
    clearTimeout(giveUp);
    try { tokenDb.db.close(); } catch { /* already closed */ }
    resolveClosed();
  }

  return { port: boundPort, url: `http://127.0.0.1:${boundPort}`, caPath: intercept.caPath, close: () => shutdown('closed'), closed };
}
