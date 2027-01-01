// tests/experiments/experiment-runner.test.mjs
//
// RUN-02/03/04 proof for lib/experiments/experiment-runner.mjs — the sequential,
// idempotent, resumable cross-agent matrix loop.
//
// Task 1: launchCell — the terminal-state machine (spawn + 20-min SIGTERM→SIGKILL timer):
//         exit0→complete, exitN→abort, hang→timeout; cwd=worktree, env.LLM_PROXY_DATA_DIR;
//         async (a hung agent does not block the returned promise before the timer fires).
// Task 2: runCell — restore → measured span → launch → inline score in a finally (no cell
//         dropped on abort/timeout; fixed-argv child processes for start/stop).
// Task 3: runMatrix — strictly-sequential idempotent loop, resume done-set (skip only
//         complete; retry timeout/abort), copilot probe gate + recorded skip-Run, and
//         best-effort agent-failure recording.
//
// Pure unit suite: every side-effecting collaborator (restore, agent spawn, measurement
// start/stop, resume ledger, copilot probe, store) is an INJECTED seam. The one real
// child process is the stub-agent fixture, used only for the terminal-state mapping.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';

import { launchCell, runCell, runMatrix, composeTaskId, cellName, configureProxyRoutingEnv, detectSandboxEscape } from '../../lib/experiments/experiment-runner.mjs';
import { piSessionsDir } from '../../lib/paths/index.mjs';
import fs from 'node:fs';
import os from 'node:os';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STUB = path.resolve(__dirname, '_fixtures', 'stub-agent.mjs');

// A fake child_process handle: an EventEmitter with a spy .kill(). Tests drive terminal
// states by emitting 'exit'/'error' explicitly, so no real process or timer is needed.
function fakeChild() {
  const child = new EventEmitter();
  child.killed = [];
  child.kill = (sig) => { child.killed.push(sig); return true; };
  return child;
}

// ---------------------------------------------------------------------------
// Task 1: launchCell — terminal-state machine
// ---------------------------------------------------------------------------

test('launchCell: a stub agent exiting 0 resolves terminal_state complete', async () => {
  const result = await launchCell({
    bin: process.execPath,
    argv: [STUB, 'exit0'],
    worktree: process.cwd(),
    sandboxDataDir: path.join(process.cwd(), '.data'),
    stdio: 'ignore',
  });
  // 85-06 A1: launchCell resolves an object { state, code, signal, reason? }.
  assert.equal(result.state, 'complete');
  assert.equal(result.code, 0);
  assert.equal(result.reason, undefined); // complete carries no reason
});

test('launchCell: a stub agent exiting non-zero resolves abort with an exit-code reason', async () => {
  const result = await launchCell({
    bin: process.execPath,
    argv: [STUB, 'exitN'],
    worktree: process.cwd(),
    sandboxDataDir: path.join(process.cwd(), '.data'),
    stdio: 'ignore',
  });
  assert.equal(result.state, 'abort');
  // A1: the abort now carries a human-readable reason naming the exit code (diagnosability).
  assert.match(result.reason, /exited with code/);
});

test('launchCell: a hanging stub is SIGTERM-killed after the timeout and resolves timeout', async () => {
  const result = await launchCell({
    bin: process.execPath,
    argv: [STUB, 'hang'],
    worktree: process.cwd(),
    sandboxDataDir: path.join(process.cwd(), '.data'),
    timeoutMs: 150, // test-shortened wall-clock timer
    graceMs: 150,
    stdio: 'ignore',
  });
  assert.equal(result.state, 'timeout');
  assert.match(result.reason, /wall-clock timeout/);
});

test('launchCell: child is spawned with cwd=worktree and env.LLM_PROXY_DATA_DIR=sandboxDataDir', async () => {
  let capturedOpts = null;
  const fakeSpawn = (_bin, _argv, opts) => {
    capturedOpts = opts;
    const child = fakeChild();
    setImmediate(() => child.emit('exit', 0, null));
    return child;
  };
  const result = await launchCell({
    bin: 'agent-bin',
    argv: ['-p', 'goal'],
    worktree: '/sandbox/worktree',
    sandboxDataDir: '/sandbox/worktree/.data',
    spawn: fakeSpawn,
  });
  assert.equal(result.state, 'complete');
  assert.equal(capturedOpts.cwd, '/sandbox/worktree');
  assert.equal(capturedOpts.env.LLM_PROXY_DATA_DIR, '/sandbox/worktree/.data');
});

test('launchCell: uses async spawn — a hanging agent does not block the returned promise', async () => {
  // A fake child that never emits exit: the returned promise must stay pending. Race it
  // against a short sentinel; the sentinel MUST win (the launch promise did not resolve).
  const fakeSpawn = () => fakeChild();
  const launch = launchCell({
    bin: 'agent-bin',
    argv: [],
    worktree: '/w',
    sandboxDataDir: '/w/.data',
    // Longer than the sentinel so the launch promise is provably still pending when the
    // sentinel wins; short + tiny grace so no timer dangles past the test (the fake child
    // never emits exit, so the promise settling is irrelevant — only non-blocking matters).
    timeoutMs: 300,
    graceMs: 5,
    spawn: fakeSpawn,
  });
  const sentinel = new Promise((r) => setTimeout(() => r('pending'), 50));
  const winner = await Promise.race([launch.then(() => 'resolved'), sentinel]);
  assert.equal(winner, 'pending');
});

// ---------------------------------------------------------------------------
// Task 2: runCell — restore → measured span → launch → inline score in a finally
// ---------------------------------------------------------------------------

const AGENTS_DIR = path.resolve(__dirname, '..', '..', 'config', 'agents');
const CELL = { agent: 'claude', model: 'sonnet', framework: 'none', env: 'default' };

// Build a runCell invocation with recording seams; `terminal` sets the fake agent result.
// `configureRouting` defaults to a passthrough so no live proxy is probed; a test may inject
// the real helper (with a fake probe) to assert routing. The span uses an explicit MAIN
// dataDir ('/main/.data') distinct from the sandbox ('/wt/.data') to prove the split.
function runCellWith({ terminal = 'complete', cell = CELL, taskClass, configureRouting, restore, captureRepoState } = {}) {
  const calls = [];
  let agentSpawnEnv;
  const restoreFn = restore || (async () => ({ worktree: '/wt', sandboxDataDir: '/wt/.data' }));
  const runMeasurement = async (phase, argv, o) => {
    calls.push({ phase, argv, env: o?.env });
    return 0;
  };
  const spawnAgent = async ({ env }) => { agentSpawnEnv = env; return terminal; };
  const promise = runCell({
    cell,
    rep: 0,
    expId: 'exp1',
    goal: 'do a thing',
    snapshotId: 'snap-1',
    taskClass,
    agentsDir: AGENTS_DIR,
    dataDir: '/main/.data',
    restore: restoreFn,
    runMeasurement,
    spawnAgent,
    configureRouting: configureRouting || (async (_a, env) => env),
    // Hermetic default: no real `git status`. Escape-guard tests inject their own baseline/after seam.
    captureRepoState: captureRepoState || (() => new Set()),
  });
  return { promise, calls, get agentSpawnEnv() { return agentSpawnEnv; } };
}

// ---------------------------------------------------------------------------
// Sandbox-escape fix (2026-07-23): rules neutralization, PWD alignment, escape guard
// ---------------------------------------------------------------------------

test('runCell: neutralizes a restored CLAUDE.md in the sandbox worktree before launch', async () => {
  const wt = fs.mkdtempSync(path.join(os.tmpdir(), 'exp-runcell-wt-'));
  fs.writeFileSync(path.join(wt, 'CLAUDE.md'), 'Primary working directory: /Users/x/coding');
  const restore = async () => ({ worktree: wt, sandboxDataDir: path.join(wt, '.data') });
  const { promise } = runCellWith({ terminal: 'complete', restore });
  await promise;
  assert.equal(fs.existsSync(path.join(wt, 'CLAUDE.md')), false, 'restored CLAUDE.md removed before launch');
});

test('runCell: pins the agent env PWD to the sandbox worktree (and drops OLDPWD)', async () => {
  const wt = fs.mkdtempSync(path.join(os.tmpdir(), 'exp-runcell-pwd-'));
  const restore = async () => ({ worktree: wt, sandboxDataDir: path.join(wt, '.data') });
  const h = runCellWith({ terminal: 'complete', restore });
  await h.promise;
  assert.equal(h.agentSpawnEnv.PWD, wt, 'PWD is the sandbox worktree');
  assert.equal(h.agentSpawnEnv.OLDPWD, undefined, 'stale OLDPWD is dropped');
});

test('runCell: escape guard flags a NEW real-repo file the agent wrote outside .data/', async () => {
  // captureRepoState is called twice: baseline (before launch) then after. Simulate the agent
  // leaking `fizzbuzz.mjs` to the real root by returning it only in the second call.
  let n = 0;
  const captureRepoState = () => (n++ === 0 ? new Set([' M .data/exports/x.json']) : new Set([' M .data/exports/x.json', '?? fizzbuzz.mjs']));
  const { promise } = runCellWith({ terminal: 'complete', captureRepoState });
  const res = await promise;
  assert.deepEqual(res.sandboxEscape, ['fizzbuzz.mjs'], 'the escaped file is surfaced on the summary');
});

test('runCell: escape guard stays silent when nothing escaped (no sandboxEscape field)', async () => {
  const { promise } = runCellWith({ terminal: 'complete' }); // default captureRepoState → empty Sets
  const res = await promise;
  assert.equal(res.sandboxEscape, undefined);
});

test('detectSandboxEscape: new non-.data path is an escape; .data churn and null are ignored', () => {
  const base = new Set([' M .data/exports/a.json']);
  const after = new Set([' M .data/exports/a.json', ' M .data/exports/b.json', '?? leaked.txt']);
  assert.deepEqual(detectSandboxEscape(base, after), ['leaked.txt']);
  assert.deepEqual(detectSandboxEscape(null, after), []);
  assert.deepEqual(detectSandboxEscape(base, null), []);
});

test('runCell: restores then measurement-start with composite task_id + variant/repeat/agent + span→MAIN dataDir', async () => {
  const { promise, calls } = runCellWith({ terminal: 'complete' });
  const res = await promise;
  const start = calls.find((c) => c.phase === 'start');
  assert.ok(start, 'measurement-start was invoked');
  const a = start.argv;
  assert.ok(Array.isArray(a), 'start argv is a fixed array (no shell string)');
  assert.equal(a[a.indexOf('--task-id') + 1], 'exp1--claude-sonnet-none-default--r0');
  assert.equal(a[a.indexOf('--variant') + 1], 'claude-sonnet-none-default');
  assert.equal(a[a.indexOf('--repeat') + 1], '0');
  assert.equal(a[a.indexOf('--agent') + 1], 'claude');
  assert.equal(a[a.indexOf('--model') + 1], 'sonnet');
  assert.equal(a[a.indexOf('--framework') + 1], 'none');
  assert.ok(a.includes('--goal'));
  // The span MUST be written to the MAIN data dir (the shared proxy's dir), NOT the sandbox —
  // this is what makes the proxy stamp the run's task_id onto captured token rows.
  assert.equal(start.env.LLM_PROXY_DATA_DIR, '/main/.data');
  assert.equal(res.terminalState, 'complete');
});

test('runCell: on complete, measurement-stop runs once with --headless --terminal-state complete + span→MAIN dataDir', async () => {
  const { promise, calls } = runCellWith({ terminal: 'complete' });
  await promise;
  const stops = calls.filter((c) => c.phase === 'stop');
  assert.equal(stops.length, 1);
  assert.ok(stops[0].argv.includes('--headless'));
  assert.equal(stops[0].argv[stops[0].argv.indexOf('--terminal-state') + 1], 'complete');
  // stop aggregates from the MAIN token-usage.db → span env is the MAIN dir, matching start.
  assert.equal(stops[0].env.LLM_PROXY_DATA_DIR, '/main/.data');
});

test('runCell: on abort, measurement-stop STILL runs (finally) with the mapped --terminal-state abort', async () => {
  const { promise, calls } = runCellWith({ terminal: 'abort' });
  const res = await promise;
  const stops = calls.filter((c) => c.phase === 'stop');
  assert.equal(stops.length, 1, 'no cell dropped — stop runs on abort too');
  assert.equal(stops[0].argv[stops[0].argv.indexOf('--terminal-state') + 1], 'abort');
  assert.equal(res.terminalState, 'abort');
});

test('runCell: --capture-raw-bodies is forwarded to measurement-start ONLY when captureRawBodies is set (D-12)', async () => {
  // 85-06 D-12: the runner threads the raw-body capture opt-in into each cell's measurement-start
  // argv so the proxy writes raw-bodies.jsonl. Assert BOTH directions: present when set, absent
  // when not (byte-identical omission).
  const startArgvOf = async (captureRawBodies) => {
    const calls = [];
    const restore = async () => ({ worktree: '/wt', sandboxDataDir: '/wt/.data' });
    const runMeasurement = async (phase, argv, o) => { calls.push({ phase, argv, env: o?.env }); return 0; };
    const spawnAgent = async () => 'complete';
    await runCell({
      cell: CELL, rep: 0, expId: 'exp1', goal: 'do a thing', snapshotId: 'snap-1',
      agentsDir: AGENTS_DIR, dataDir: '/main/.data', captureRawBodies,
      restore, runMeasurement, spawnAgent, configureRouting: async (_a, env) => env,
    });
    return calls.find((c) => c.phase === 'start').argv;
  };

  const withCapture = await startArgvOf(true);
  assert.ok(withCapture.includes('--capture-raw-bodies'), 'ON → measurement-start argv carries --capture-raw-bodies');

  const withoutCapture = await startArgvOf(false);
  assert.ok(!withoutCapture.includes('--capture-raw-bodies'), 'OFF → the flag is omitted (byte-identical)');
  // Default (param absent) must also omit — proves OFF-by-default.
  const defaultOff = await (async () => {
    const calls = [];
    await runCell({
      cell: CELL, rep: 0, expId: 'exp1', goal: 'g', snapshotId: 's',
      agentsDir: AGENTS_DIR, dataDir: '/main/.data',
      restore: async () => ({ worktree: '/wt', sandboxDataDir: '/wt/.data' }),
      runMeasurement: async (phase, argv) => { calls.push({ phase, argv }); return 0; },
      spawnAgent: async () => 'complete', configureRouting: async (_a, env) => env,
    });
    return calls.find((c) => c.phase === 'start').argv;
  })();
  assert.ok(!defaultOff.includes('--capture-raw-bodies'), 'absent param → OFF by default');
});

test('runMatrix: captureRawBodies opt threads through to the cell measurement-start argv (D-12)', async () => {
  // End-to-end through runMatrix: a captureRawBodies:true opt must reach the per-cell
  // measurement-start argv (the runner CLI sets this from its own --capture-raw-bodies flag).
  const startArgvs = [];
  const spec = { experiment_id: 'expM', snapshot_id: 'snapM' };
  const resolveSpec = () => ({ goal_sentence: 'do it', repeats: 1, cells: [CELL] });
  await runMatrix(spec, {
    captureRawBodies: true,
    resolveSpec,
    dataDir: '/main/.data',
    agentsDir: AGENTS_DIR,
    restore: async () => ({ worktree: '/wt', sandboxDataDir: '/wt/.data' }),
    runMeasurement: async (phase, argv) => { if (phase === 'start') startArgvs.push(argv); return 0; },
    spawnAgent: async () => 'complete',
    configureRouting: async (_a, env) => env,
    openStore: async () => ({ close: async () => {} }),
    readDone: async () => [],
  });
  assert.equal(startArgvs.length, 1, 'one cell → one measurement-start');
  assert.ok(startArgvs[0].includes('--capture-raw-bodies'), 'runMatrix threaded the capture opt to the cell');
});

test('runMatrix: avenue + originSpanId opts reach the runCell seam → measurement-start --origin-span-id (CR-01)', async () => {
  // Phase 87-07: runMatrix must forward avenue/originSpanId from its opts into the runCell call so
  // the already-correct avenue seam is reachable. Proof at the measurement-start boundary: the
  // per-cell start argv carries --origin-span-id <id>, AND the avenue commit-on-close seam fires.
  const startArgvs = [];
  let commitCalls = 0;
  const spec = { experiment_id: 'expAvn', snapshot_id: 'snapAvn' };
  const resolveSpec = () => ({ goal_sentence: 'fork it', repeats: 1, cells: [CELL] });
  await runMatrix(spec, {
    avenue: true,
    originSpanId: 'origin-xyz',
    // Injectable branch-commit seam — assert it fires on close for an avenue cell.
    commitAvenue: () => { commitCalls += 1; return { committed: true }; },
    resolveSpec,
    dataDir: '/main/.data',
    agentsDir: AGENTS_DIR,
    restore: async () => ({ worktree: '/wt', sandboxDataDir: '/wt/.data' }),
    runMeasurement: async (phase, argv) => { if (phase === 'start') startArgvs.push(argv); return 0; },
    spawnAgent: async () => 'complete',
    configureRouting: async (_a, env) => env,
    openStore: async () => ({ close: async () => {} }),
    readDone: async () => [],
  });
  assert.equal(startArgvs.length, 1, 'one cell → one measurement-start');
  const argv = startArgvs[0];
  const idx = argv.indexOf('--origin-span-id');
  assert.ok(idx >= 0, 'runMatrix threaded originSpanId → measurement-start --origin-span-id');
  assert.equal(argv[idx + 1], 'origin-xyz', 'the exact forked origin span id reaches the persistence boundary');
  assert.equal(commitCalls, 1, 'the injected avenue commit-on-close seam fired (avenue-mode reached runCell)');
});

test('runMatrix: a non-avenue matrix threads NEITHER --origin-span-id NOR any avenue commit (byte-identical)', async () => {
  // The absence proof: with avenue omitted the per-cell start argv is byte-identical to before
  // (no --origin-span-id) and the commit seam is never called — non-avenue cells stay unchanged.
  const startArgvs = [];
  let commitCalls = 0;
  const spec = { experiment_id: 'expPlain', snapshot_id: 'snapPlain' };
  const resolveSpec = () => ({ goal_sentence: 'plain', repeats: 1, cells: [CELL] });
  await runMatrix(spec, {
    // NO avenue / originSpanId. commitAvenue is injected only to PROVE it is never called.
    commitAvenue: () => { commitCalls += 1; return { committed: true }; },
    resolveSpec,
    dataDir: '/main/.data',
    agentsDir: AGENTS_DIR,
    restore: async () => ({ worktree: '/wt', sandboxDataDir: '/wt/.data' }),
    runMeasurement: async (phase, argv) => { if (phase === 'start') startArgvs.push(argv); return 0; },
    spawnAgent: async () => 'complete',
    configureRouting: async (_a, env) => env,
    openStore: async () => ({ close: async () => {} }),
    readDone: async () => [],
  });
  assert.equal(startArgvs.length, 1);
  assert.ok(!startArgvs[0].includes('--origin-span-id'), 'non-avenue start argv omits --origin-span-id');
  assert.equal(commitCalls, 0, 'non-avenue cells never invoke the avenue commit seam');
});

test('runCell: an abort with a launchCell reason propagates that reason (A1 diagnosability)', async () => {
  // 85-06 A1: launchCell now resolves { state, reason } — runCell must surface the reason so
  // an aborted cell records WHY (not a bare "abort"). A spawnAgent seam returning the object
  // shape must be honored (normalizeCellResult); the returned res carries the reason.
  const calls = [];
  const restore = async () => ({ worktree: '/wt', sandboxDataDir: '/wt/.data' });
  const runMeasurement = async (phase, argv, o) => { calls.push({ phase, argv, env: o?.env }); return 0; };
  const spawnAgent = async () => ({ state: 'abort', code: 42, signal: null, reason: 'agent exited with code 42' });
  const res = await runCell({
    cell: CELL, rep: 0, expId: 'exp1', goal: 'do a thing', snapshotId: 'snap-1',
    agentsDir: AGENTS_DIR, dataDir: '/main/.data',
    restore, runMeasurement, spawnAgent,
    configureRouting: async (_a, env) => env,
  });
  assert.equal(res.terminalState, 'abort');
  assert.equal(res.reason, 'agent exited with code 42', 'the abort reason is threaded through runCell');
  const stop = calls.find((c) => c.phase === 'stop');
  assert.equal(stop.argv[stop.argv.indexOf('--terminal-state') + 1], 'abort');
});

test('normalizeCellResult accepts both a bare string (legacy seam) and an object', async () => {
  const { normalizeCellResult } = await import('../../lib/experiments/experiment-runner.mjs');
  assert.deepEqual(normalizeCellResult('complete'), { state: 'complete' });
  assert.deepEqual(
    normalizeCellResult({ state: 'abort', reason: 'boom' }),
    { state: 'abort', reason: 'boom' },
  );
  // A nullish/odd result defaults to an abort with an explanatory reason.
  assert.equal(normalizeCellResult(null).state, 'abort');
  assert.match(normalizeCellResult(null).reason, /no terminal result/);
});

test('runCell: on timeout, measurement-stop STILL runs with --terminal-state timeout', async () => {
  const { promise, calls } = runCellWith({ terminal: 'timeout' });
  await promise;
  const stops = calls.filter((c) => c.phase === 'stop');
  assert.equal(stops[0].argv[stops[0].argv.indexOf('--terminal-state') + 1], 'timeout');
});

test('runCell: start + stop are fixed-argv arrays of strings (no shell string) and carry --task-class when set', async () => {
  const { promise, calls } = runCellWith({ terminal: 'complete', taskClass: 'feature' });
  await promise;
  for (const c of calls) {
    assert.ok(Array.isArray(c.argv), `${c.phase} argv is an array`);
    for (const el of c.argv) assert.equal(typeof el, 'string', `${c.phase} argv element is a string`);
  }
  const stop = calls.find((c) => c.phase === 'stop');
  assert.equal(stop.argv[stop.argv.indexOf('--task-class') + 1], 'feature');
});

test('runCell: opencode is spawned with proxy routing (ANTHROPIC_BASE_URL) + sandbox LLM_PROXY_DATA_DIR', async () => {
  // Inject the REAL configureProxyRoutingEnv with a fake probe reporting the proxy up. Since
  // Phase 82, claude and copilot are ALSO routed (see the dedicated routing test below).
  const routing = async (agent, env) =>
    configureProxyRoutingEnv(agent, env, { port: 12435, probe: async () => ({ status: 'running' }), route: '1' });
  const cell = { agent: 'opencode', model: 'rapid-proxy/claude-haiku-4-5', framework: 'straight', env: 'default' };
  const handle = runCellWith({ terminal: 'complete', cell, configureRouting: routing });
  await handle.promise;
  const env = handle.agentSpawnEnv;
  assert.ok(env, 'agent spawn env was captured');
  assert.equal(env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:12435', 'opencode routed through the proxy');
  assert.equal(env.LLM_PROXY_DATA_DIR, '/wt/.data', 'agent keeps sandbox data dir (isolation preserved)');
});

test('configureProxyRoutingEnv: a cell gets the launcher wiring — opencode config + key kept; claude header + keys removed; unreachable → unrouted', async () => {
  // Cells are wired by lib/agents/proxy-routing.mjs, the same rules an interactive
  // `coding --<agent>` launch gets (pinned by tests/agents/proxy-routing-parity.test.mjs);
  // the cell's composite task_id is TASK_ID, as the launcher passes it.
  const up = async () => ({ status: 'running' });
  const down = async () => ({ status: 'stopped', error: 'ECONNREFUSED' });
  const base = { ANTHROPIC_API_KEY: 'k', LLM_PROXY_DATA_DIR: '/wt/.data' };

  const oc = await configureProxyRoutingEnv('opencode', base, { port: 12435, probe: up, route: '1' });
  assert.equal(oc.ANTHROPIC_BASE_URL, 'http://127.0.0.1:12435');
  assert.equal(oc.ANTHROPIC_API_KEY, 'k', 'opencode keeps its own credential');
  const ocCfg = JSON.parse(oc.OPENCODE_CONFIG_CONTENT);
  assert.equal(ocCfg.provider['github-copilot'].options.baseURL, 'http://127.0.0.1:12435/v1/opencode', 'ambient shim without a task');
  assert.deepEqual(ocCfg.enabled_providers, ['rapid-proxy', 'github-copilot']);
  assert.ok(!('plugin' in ocCfg), 'a cell has no CODING_REPO → no coding plugins in its config');

  const ocT = await configureProxyRoutingEnv('opencode', base, { port: 12435, probe: up, route: '1', taskId: 't-1' });
  assert.equal(ocT.TASK_ID, 't-1');
  assert.equal(JSON.parse(ocT.OPENCODE_CONFIG_CONTENT).provider['github-copilot'].options.baseURL,
    'http://127.0.0.1:12435/v1/opencode/t/t-1', 'task-scoped shim path binds the cell');

  // claude: x-task-id + x-project header; the API-key vars are removed so the Max OAuth path is
  // measured (the passthrough re-injects the Max bearer).
  const cl = await configureProxyRoutingEnv('claude', { ...base, CODING_PROJECT_ID: 'coding' }, { port: 12435, probe: up, route: '1', taskId: 't-1' });
  assert.equal(cl.ANTHROPIC_BASE_URL, 'http://127.0.0.1:12435', 'claude is proxy-routed (Phase 82)');
  assert.equal(cl.ANTHROPIC_CUSTOM_HEADERS, 'x-task-id: t-1\nx-project: coding');
  assert.ok(!('ANTHROPIC_API_KEY' in cl), 'claude cells run on the Max OAuth path, like the launcher');

  const clNoTask = await configureProxyRoutingEnv('claude', base, { port: 12435, probe: up, route: '1' });
  assert.equal(clNoTask.ANTHROPIC_CUSTOM_HEADERS, 'x-task-id: \nx-project: ', 'blank header → neutral row, never the ambient span');

  const unreachable = await configureProxyRoutingEnv('opencode', base, { port: 12435, probe: down, route: '1', taskId: 't-1' });
  assert.deepEqual(unreachable, base, 'proxy down → launched unrouted with its env untouched (fail-soft)');

  const optOut = await configureProxyRoutingEnv('opencode', base, { port: 12435, probe: up, route: '0' });
  assert.ok(!('ANTHROPIC_BASE_URL' in optOut), 'CODING_PROXY_ROUTE=0 → unrouted');
});

test('configureProxyRoutingEnv: copilot BYOK — task-scoped URL, all envs set, proxy-down/opt-out, no baseEnv mutation', async () => {
  const up = async () => ({ status: 'running' });
  const down = async () => ({ status: 'stopped', error: 'ECONNREFUSED' });
  const base = { ANTHROPIC_API_KEY: 'k', LLM_PROXY_DATA_DIR: '/wt/.data', COPILOT_PROVIDER_BASE_URL: 'http://stale/v1' };

  // a. With taskId and model: task-scoped URL + all BYOK envs present; the cell's model wins.
  const cp = await configureProxyRoutingEnv('copilot', base, {
    port: 12435, probe: up, route: '1', taskId: 't-1', model: 'claude-haiku-4-5',
  });
  assert.equal(cp.COPILOT_PROVIDER_BASE_URL, 'http://127.0.0.1:12435/v1/copilot/t/t-1');
  assert.equal(cp.COPILOT_PROVIDER_TYPE, 'openai');
  assert.equal(cp.COPILOT_PROVIDER_API_KEY, 'rapid-proxy-no-auth-placeholder');
  assert.equal(cp.COPILOT_MODEL, 'claude-haiku-4-5');
  assert.equal(cp.COPILOT_AUTO_UPDATE, 'false');

  // b. Without taskId: the ambient /v1/copilot path; a project goes into the path.
  const cpNoTask = await configureProxyRoutingEnv('copilot', { ...base, CODING_PROJECT_ID: 'coding' }, {
    port: 12435, probe: up, route: '1', model: 'claude-haiku-4-5',
  });
  assert.equal(cpNoTask.COPILOT_PROVIDER_BASE_URL, 'http://127.0.0.1:12435/v1/copilot/p/coding');

  // c. Proxy down → the cell's env untouched (the stale inherited URL is the caller's).
  const cpDown = await configureProxyRoutingEnv('copilot', base, {
    port: 12435, probe: down, route: '1', taskId: 't-1', model: 'claude-haiku-4-5',
  });
  assert.deepEqual(cpDown, base);

  // d. Opt-out (CODING_PROXY_ROUTE=0) → inherited BYOK cleared, none set.
  const cpOptOut = await configureProxyRoutingEnv('copilot', base, {
    port: 12435, probe: up, route: '0', taskId: 't-1', model: 'claude-haiku-4-5',
  });
  assert.ok(!('COPILOT_PROVIDER_BASE_URL' in cpOptOut), 'CODING_PROXY_ROUTE=0 → no COPILOT_PROVIDER_BASE_URL');
  assert.ok(!('COPILOT_PROVIDER_TYPE' in cpOptOut), 'CODING_PROXY_ROUTE=0 → no COPILOT_PROVIDER_TYPE');

  // e. baseEnv is not mutated — BYOK envs appear only on the returned copy.
  assert.equal(base.COPILOT_PROVIDER_BASE_URL, 'http://stale/v1', 'baseEnv not mutated');
  assert.ok(!('COPILOT_PROVIDER_TYPE' in base), 'baseEnv not mutated: no COPILOT_PROVIDER_TYPE');
  assert.ok(!('COPILOT_AUTO_UPDATE' in base), 'baseEnv not mutated: no COPILOT_AUTO_UPDATE');
});

test('configureProxyRoutingEnv: a pi cell writes its config into the cell sandbox, never ~/.pi or the repo', async () => {
  const box = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-cell-'));
  try {
    const env = await configureProxyRoutingEnv('pi', { HOME: path.join(box, 'home'), CODING_DATA_HOME: path.join(box, 'data-home'), ANTHROPIC_API_KEY: 'k' }, {
      port: 12435, probe: async () => ({ status: 'running' }), route: '1', taskId: 't-pi',
      targetProjectDir: path.join(box, 'wt'), piConfigDir: path.join(box, 'data', 'pi-agent'),
    });
    assert.equal(env.PI_CODING_AGENT_DIR, path.join(box, 'data', 'pi-agent'));
    assert.equal(env.TASK_ID, 't-pi');
    assert.ok(!('ANTHROPIC_API_KEY' in env));
    const models = JSON.parse(fs.readFileSync(path.join(box, 'data', 'pi-agent', 'models.json'), 'utf8'));
    // x-task-id comes from the headers extension, which reads TASK_ID from pi's env.
    assert.deepEqual(models.providers['rapid-proxy-pi'].headers, { 'x-agent': 'pi' });
    assert.ok(fs.existsSync(path.join(box, 'data', 'pi-agent', 'extensions', 'coding-proxy-headers.ts')));
    assert.ok(!fs.existsSync(path.join(box, 'home', '.pi')), 'the user\'s ~/.pi is never touched');
    assert.equal(env.PI_CODING_AGENT_SESSION_DIR, piSessionsDir(path.join(box, 'wt'), { dataHome: path.join(box, 'data-home'), env: {} }));
    assert.ok(fs.existsSync(env.PI_CODING_AGENT_SESSION_DIR));
  } finally {
    fs.rmSync(box, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Task 3: runMatrix — sequential idempotent loop + copilot probe gate + skip-Run
// ---------------------------------------------------------------------------

// A fake single-owner store that counts open/close so tests prove single-owner discipline.
function fakeStore() {
  const s = { closed: 0, close: async () => { s.closed += 1; } };
  return s;
}

// Base seams for a runMatrix invocation. `cells` is served through an injected resolveSpec
// so tests fully control the matrix (incl. agents real validateCells would reject, e.g.
// pi). Every side effect is recorded for assertions.
function matrixHarness({ cells, repeats = 1, done = [], preflight, spawnImpl } = {}) {
  const rec = { starts: [], stops: [], launched: [], opens: 0, preflights: [] };
  const store = fakeStore();
  const resolveSpec = () => ({ goal_sentence: 'do a thing', repeats, cells });
  const openStore = async () => { rec.opens += 1; return store; };
  const readDone = async () => done;
  const restore = async () => ({ worktree: '/wt', sandboxDataDir: '/wt/.data' });
  const runMeasurement = async (phase, argv) => {
    if (phase === 'start') rec.starts.push(argv);
    else rec.stops.push(argv);
    return 0;
  };
  const defaultSpawn = async ({ argv }) => { rec.launched.push(argv); return 'complete'; };
  const spawnAgent = spawnImpl || defaultSpawn;
  // Passthrough routing seam so runMatrix→runCell never probes a live proxy under test.
  const configureRouting = async (_agent, env) => env;
  // Phase 88-02: the per-cell pre-flight seam. Default returns ok so happy-path cells launch
  // normally (byte-identical); a test injects a failing preflight to prove the recorded-skip path.
  const preflightSeam = preflight || (async (agent, opts) => { rec.preflights.push({ agent, opts }); return { ok: true }; });
  return { rec, store, opts: {
    expId: 'exp1', snapshotId: 'snap-1', agentsDir: AGENTS_DIR,
    resolveSpec, openStore, readDone, restore, runMeasurement, spawnAgent, configureRouting,
    preflight: preflightSeam,
  } };
}

test('runMatrix: iterates cells × repeats strictly sequentially (store opened once; no overlap)', async () => {
  let active = 0;
  let maxActive = 0;
  const spawnImpl = async ({ argv }) => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    await new Promise((r) => setImmediate(r));
    active -= 1;
    return 'complete';
  };
  const cells = [
    { agent: 'claude', model: 'm', framework: 'none', env: 'default' },
    { agent: 'opencode', model: 'm', framework: 'none', env: 'default' },
  ];
  const { rec, store, opts } = matrixHarness({ cells, repeats: 2, spawnImpl });
  const summary = await runMatrix({}, opts);
  assert.equal(maxActive, 1, 'cells never overlap (single-owner sequential)');
  assert.equal(rec.opens, 1, 'store opened exactly once');
  assert.equal(store.closed, 1, 'store closed before launching cells');
  assert.equal(summary.length, 4, 'one result per variant×repeat');
});

test('runMatrix: resume skips ONLY completed cells; timeout/abort cells are re-run (Q3)', async () => {
  const cells = [{ agent: 'claude', model: 'm', framework: 'none', env: 'default' }];
  const done = [
    { task_id: 'exp1--claude-m-none-default--r0', terminal_state: 'complete' },
    { task_id: 'exp1--claude-m-none-default--r1', terminal_state: 'timeout' },
  ];
  const { rec, opts } = matrixHarness({ cells, repeats: 2, done });
  const summary = await runMatrix({}, opts);
  const r0 = summary.find((s) => s.task_id.endsWith('--r0'));
  const r1 = summary.find((s) => s.task_id.endsWith('--r1'));
  assert.equal(r0.status, 'skipped');
  assert.equal(r0.reason, 'already-complete');
  assert.equal(r1.status, 'ran', 'a prior timeout cell is retried');
  assert.equal(rec.launched.length, 1, 'only the re-run cell launched an agent');
});

test('runMatrix: a failing pre-flight lands a recorded skip-Run via the RUN-04 path (no agent launched)', async () => {
  // Phase 88-02: preflight !ok → writeSkipRun (start+stop with --skip-reason) + NO runCell launch.
  const cells = [{ agent: 'copilot', model: 'auto', framework: 'none', env: 'default' }];
  const preflight = async () => ({ ok: false, reason: 'preflight:copilot-model-or-route (HTTP 500)' });
  const { rec, opts } = matrixHarness({ cells, repeats: 1, preflight });
  const summary = await runMatrix({}, opts);
  assert.equal(rec.launched.length, 0, 'no agent launched (spawnAgent seam) for a preflight-failed cell');
  // A skip-Run is recorded via start + stop with --skip-reason carrying the diagnosable reason.
  assert.equal(rec.starts.length, 1, 'exactly the skip-Run measurement-start (no cell span)');
  const stop = rec.stops[0];
  assert.ok(stop.includes('--skip-reason'));
  assert.equal(stop[stop.indexOf('--skip-reason') + 1], 'preflight:copilot-model-or-route (HTTP 500)');
  assert.equal(summary[0].status, 'skipped');
  assert.equal(summary[0].reason, 'preflight:copilot-model-or-route (HTTP 500)');
});

test('runMatrix: an ok pre-flight runs the cell through the normal launch path', async () => {
  const cells = [{ agent: 'copilot', model: 'claude-haiku-4-5', framework: 'none', env: 'default' }];
  const { rec, opts } = matrixHarness({ cells, repeats: 1 }); // default preflight → ok
  const summary = await runMatrix({}, opts);
  assert.equal(rec.launched.length, 1, 'cell launched an agent when the pre-flight passed');
  assert.equal(summary[0].status, 'ran');
  assert.equal(summary[0].terminal_state, 'complete');
});

test('runMatrix: pre-flight is called per cell with the RESOLVED launch model and NO taskId (span-collision-free)', async () => {
  // The gate calls preflight(cell.agent, { model: resolveCellModel(...), port }) — the resolved
  // model (opencode dash→dot) and NEVER a composite taskId (avoids the measurement-start ordering
  // collision that a taskId would create).
  const seen = [];
  const cells = [{ agent: 'opencode', model: 'rapid-proxy/claude-haiku-4-5', framework: 'straight', env: 'default' }];
  const preflight = async (agent, opts) => { seen.push({ agent, opts }); return { ok: true }; };
  const { opts } = matrixHarness({ cells, repeats: 1, preflight });
  await runMatrix({}, opts);
  assert.equal(seen.length, 1, 'preflight invoked once for the single cell');
  assert.equal(seen[0].agent, 'opencode');
  assert.equal(seen[0].opts.model, 'rapid-proxy/claude-haiku-4.5', 'preflight sees the RESOLVED launch model (dash→dot)');
  assert.ok(!('taskId' in seen[0].opts), 'preflight is called WITHOUT a taskId (no span collision)');
});

test('runMatrix: a failed pre-flight on a REQUIRED agent is a recorded skip — NOT a required-agent failure', async () => {
  // A skipped opencode cell must be status:'skipped' so scripts/experiment-run.mjs's REQUIRED_AGENTS
  // filter (which only counts status==='ran' non-complete cells) does NOT fail the whole run.
  const cells = [{ agent: 'opencode', model: 'rapid-proxy/claude-haiku-4-5', framework: 'straight', env: 'default' }];
  const preflight = async () => ({ ok: false, reason: 'preflight:opencode-model-or-route (HTTP 500)' });
  const { rec, opts } = matrixHarness({ cells, repeats: 1, preflight });
  const summary = await runMatrix({}, opts);
  assert.equal(rec.launched.length, 0, 'spawnAgent NOT invoked — the cell never launched');
  assert.equal(summary[0].status, 'skipped');
  // Mirror the REQUIRED_AGENTS gate from scripts/experiment-run.mjs and prove it does not fail.
  const REQUIRED_AGENTS = new Set(['claude', 'opencode']);
  const failed = summary.filter((s) => {
    if (s.status !== 'ran') return false;
    if (!s.terminal_state || s.terminal_state === 'complete') return false;
    return REQUIRED_AGENTS.has(String(s.variant || '').split('-')[0]);
  });
  assert.equal(failed.length, 0, 'a skipped opencode cell does not trip the required-agent gate');
});

test('runMatrix: a cell whose launch throws is recorded best-effort — the matrix does not stall', async () => {
  const cells = [
    { agent: 'pi', model: 'm', framework: 'straight', env: 'default' },
    { agent: 'claude', model: 'm', framework: 'none', env: 'default' },
  ];
  const spawnImpl = async ({ argv }) => {
    if (argv.join(' ').includes('--approve')) throw new Error('spawn ENOENT: pi binary missing');
    return 'complete';
  };
  const { opts } = matrixHarness({ cells, repeats: 1, spawnImpl });
  const summary = await runMatrix({}, opts);
  assert.equal(summary.length, 2, 'the matrix continued past the failing cell');
  const piCell = summary.find((s) => s.task_id.includes('pi'));
  assert.equal(piCell.status, 'ran');
  assert.equal(piCell.terminal_state, 'abort', 'a launch failure is recorded as abort (best-effort)');
  const claude = summary.find((s) => s.task_id.includes('claude'));
  assert.equal(claude.terminal_state, 'complete');
});

test('runMatrix: summary lists one result per attempted cell with a status', async () => {
  const cells = [
    { agent: 'claude', model: 'm', framework: 'none', env: 'default' },
    { agent: 'opencode', model: 'm', framework: 'none', env: 'default' },
  ];
  const { opts } = matrixHarness({ cells, repeats: 2 });
  const summary = await runMatrix({}, opts);
  assert.equal(summary.length, 4);
  for (const s of summary) {
    assert.ok(['ran', 'skipped'].includes(s.status));
    assert.ok(typeof s.task_id === 'string' && s.task_id.startsWith('exp1--'));
  }
});

test('composeTaskId slugifies path separators so an opencode provider/model task_id stays filesystem-safe (fix B) while the variant keeps the slash', () => {
  const cell = { agent: 'opencode', model: 'rapid-proxy/claude-haiku-4-5', framework: 'straight', env: 'default' };
  const taskId = composeTaskId('exp-abc', cell, 0);
  // task_id must carry NO path separator — it is used as a filesystem key downstream (D-10 resume).
  assert.ok(!taskId.includes('/'), `task_id must not contain '/': ${taskId}`);
  assert.ok(!taskId.includes('\\'), `task_id must not contain '\\': ${taskId}`);
  assert.equal(taskId, 'exp-abc--opencode-rapid-proxy-claude-haiku-4-5-straight-default--r0');
  // The variant tag (cellName) intentionally stays human-readable, slash preserved.
  assert.equal(cellName(cell), 'opencode-rapid-proxy/claude-haiku-4-5-straight-default');
});
