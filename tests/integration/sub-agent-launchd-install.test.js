/**
 * Integration tests for the Phase 51 Plan 11 launchd integration —
 *
 *   - launchd/com.coding.sub-agent-sweep.plist
 *   - launchd/com.coding.sub-agent-live-claude.plist
 *   - launchd/com.coding.sub-agent-live-opencode.plist
 *   - launchd/com.coding.sub-agent-live-copilot.plist
 *   - scripts/install-launchd-daemons.sh (the one installer for every host daemon)
 *   - scripts/sub-agent-sweep-job.sh
 *
 * Mirrors the Plan 50-03 lsl-resolver-launchd test pattern with one extra
 * test for the 4-plist iteration in the installer. We spawn the wrapper as
 * a subprocess and assert on exit code + stderr + the state file. The sweep
 * CLI itself is stubbed via SWEEP_BIN pointing at a tmpdir bash shim; the
 * LLM proxy probe is stubbed via LLM_CLI_PROXY_URL pointing at a tiny in-test
 * HTTP server.
 *
 * The wrapper honors three env overrides (Plan-permitted for testability):
 *   - SUB_AGENT_SWEEP_STATE_FILE — override the path of the state JSON
 *   - SWEEP_BIN — override the node command (default = `node scripts/...mjs`)
 *   - LLM_CLI_PROXY_URL — proxy reachability probe target
 */

import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { spawnSync, spawn } from 'child_process';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../..');
const WRAPPER_PATH = path.join(REPO_ROOT, 'scripts/sub-agent-sweep-job.sh');
const INSTALLER_PATH = path.join(REPO_ROOT, 'scripts/install-launchd-daemons.sh');
const LAUNCHD_DIR = path.join(REPO_ROOT, 'launchd');

const PLISTS = [
  'com.coding.sub-agent-sweep',
  'com.coding.sub-agent-live-claude',
  'com.coding.sub-agent-live-opencode',
  'com.coding.sub-agent-live-copilot',
];

/**
 * Run the wrapper as a subprocess. Returns { code, stdout, stderr }.
 */
function runWrapper(env) {
  return new Promise((resolve, reject) => {
    const child = spawn('bash', [WRAPPER_PATH], {
      env: { ...process.env, ...env },
      cwd: REPO_ROOT,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.on('error', reject);
  });
}

/**
 * Tiny HTTP server simulating the LLM proxy. We can dial its response
 * code per test to exercise reachable / unreachable code paths.
 */
function startFakeProxy(statusCode) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      res.statusCode = statusCode;
      res.end();
    });
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      resolve({ server, url: `http://127.0.0.1:${port}` });
    });
  });
}

function stopFakeProxy(handle) {
  return new Promise((resolve) => handle.server.close(() => resolve()));
}

/**
 * Fake health-coordinator serving /health/state.
 *
 * The wrapper's AFK gate (sub-agent-sweep-job.sh "1b") asks the coordinator
 * whether the operator is present and, on user_active === false, exits 0 WITHOUT
 * running the sweep or writing state. Tests 4 and 5 did not stub it, so they hit
 * the real coordinator on :3034 and their outcome depended on whether the
 * developer happened to be at the keyboard — they passed in isolation and failed
 * in a full run for that reason alone, with a diff ("state file missing") that
 * pointed nowhere near the cause.
 */
function startFakeCoordinator(userActive) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ user_active: userActive }));
    });
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, url: `http://127.0.0.1:${server.address().port}` });
    });
  });
}

/**
 * Build a tmpdir + a fake sweep script that mimics the Plan 51-01 CLI.
 * `exitCode` controls how the fake CLI terminates. We also write its
 * captured argv into a sidecar file so tests can assert --since
 * propagated correctly.
 */
function makeFakeSweep(tmpDir, exitCode) {
  const fakePath = path.join(tmpDir, 'fake-sweep.sh');
  const argvLog = path.join(tmpDir, 'fake-sweep-argv.json');
  const body = [
    '#!/usr/bin/env bash',
    'set -e',
    `echo "$@" > "${argvLog}"`,
    `exit ${exitCode}`,
    '',
  ].join('\n');
  fs.writeFileSync(fakePath, body, { mode: 0o755 });
  return { fakePath, argvLog };
}

describe('Phase 51 Plan 11 — launchd plists + installer + sweep wrapper integration', () => {
  let tmpDir;
  let proxy;
  let coordinator;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sub-agent-sweep-'));
  });

  afterEach(async () => {
    if (proxy) { await stopFakeProxy(proxy); proxy = null; }
    if (coordinator) { await stopFakeProxy(coordinator); coordinator = null; }
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  });

  test('Test 1: all four plists pass plutil -lint', () => {
    for (const label of PLISTS) {
      const plistPath = path.join(LAUNCHD_DIR, `${label}.plist`);
      expect(fs.existsSync(plistPath)).toBe(true);
      const r = spawnSync('/usr/bin/plutil', ['-lint', plistPath], { encoding: 'utf8' });
      expect(r.status).toBe(0);
      expect(r.stdout || '').toMatch(/OK/);
    }
  });

  test('Test 2: install script passes bash -n (syntax-clean)', () => {
    const r = spawnSync('bash', ['-n', INSTALLER_PATH], { encoding: 'utf8' });
    expect(r.status).toBe(0);
  });

  test('Test 3: sweep wrapper passes bash -n (syntax-clean) + starts with set -euo pipefail', () => {
    const r = spawnSync('bash', ['-n', WRAPPER_PATH], { encoding: 'utf8' });
    expect(r.status).toBe(0);
    const body = fs.readFileSync(WRAPPER_PATH, 'utf8');
    // Plan acceptance: `head -3 ... | grep -F "set -euo pipefail"` returns 1 line.
    const firstThree = body.split('\n').slice(0, 3).join('\n');
    expect(firstThree).toMatch(/set -euo pipefail/);
  });

  test('Test 4: first run with no state file — defaults --since to 7 days ago + writes fresh state', async () => {
    proxy = await startFakeProxy(400);  // 4xx = reachable probe success
    coordinator = await startFakeCoordinator(true);  // operator present ⇒ do not skip
    const statePath = path.join(tmpDir, 'state.json');
    const { fakePath, argvLog } = makeFakeSweep(tmpDir, 0);
    expect(fs.existsSync(statePath)).toBe(false);

    const { code, stderr } = await runWrapper({
      SUB_AGENT_SWEEP_STATE_FILE: statePath,
      SWEEP_BIN: fakePath,
      LLM_CLI_PROXY_URL: proxy.url,
      HEALTH_COORDINATOR_URL: coordinator.url,
    });

    expect(code).toBe(0);
    expect(fs.existsSync(statePath)).toBe(true);
    expect(fs.existsSync(argvLog)).toBe(true);
    const capturedArgv = fs.readFileSync(argvLog, 'utf8').trim();
    const sinceMatch = capturedArgv.match(/--since\s+(\S+)/);
    expect(sinceMatch).toBeTruthy();
    const sinceMs = Date.parse(sinceMatch[1]);
    expect(Number.isFinite(sinceMs)).toBe(true);
    const ageHours = (Date.now() - sinceMs) / 3_600_000;
    expect(ageHours).toBeGreaterThanOrEqual(167);  // 7d minus a margin
    expect(ageHours).toBeLessThanOrEqual(169);
    expect(capturedArgv).toMatch(/--limit\s+100/);
    expect(capturedArgv).toMatch(/--project\s+coding/);
    expect(stderr).toMatch(/no prior state/i);
  }, 15000);

  test('Test 5: subsequent run — reads last_run_at from state file as --since; updates state on success', async () => {
    proxy = await startFakeProxy(400);
    coordinator = await startFakeCoordinator(true);  // operator present ⇒ do not skip
    const statePath = path.join(tmpDir, 'state.json');
    const priorIso = '2026-04-01T12:00:00Z';
    fs.writeFileSync(statePath, JSON.stringify({ last_run_at: priorIso, last_run_limit: 100 }));
    const priorMtime = fs.statSync(statePath).mtimeMs;
    const { fakePath, argvLog } = makeFakeSweep(tmpDir, 0);

    await new Promise((r) => setTimeout(r, 50));

    const { code } = await runWrapper({
      SUB_AGENT_SWEEP_STATE_FILE: statePath,
      SWEEP_BIN: fakePath,
      LLM_CLI_PROXY_URL: proxy.url,
      HEALTH_COORDINATOR_URL: coordinator.url,
    });

    expect(code).toBe(0);
    const capturedArgv = fs.readFileSync(argvLog, 'utf8').trim();
    expect(capturedArgv).toContain(`--since ${priorIso}`);
    const newState = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    expect(newState.last_run_at).toBeTruthy();
    expect(newState.last_run_at).not.toBe(priorIso);
    expect(fs.statSync(statePath).mtimeMs).toBeGreaterThan(priorMtime);
  }, 15000);

  test('Test 5a: operator AFK (coordinator user_active=false) — exits 0, runs no sweep, leaves state untouched', async () => {
    // The branch that was silently deciding Tests 4 and 5 before they stubbed the
    // coordinator, and which had no test of its own. Pinning it means a change to the
    // AFK gate fails HERE, naming the gate, instead of surfacing as "state file
    // missing" in an unrelated test on a machine where the operator happened to be away.
    proxy = await startFakeProxy(400);
    coordinator = await startFakeCoordinator(false);  // operator away ⇒ skip the run
    const statePath = path.join(tmpDir, 'state.json');
    const { fakePath, argvLog } = makeFakeSweep(tmpDir, 0);

    const { code, stderr } = await runWrapper({
      SUB_AGENT_SWEEP_STATE_FILE: statePath,
      SWEEP_BIN: fakePath,
      LLM_CLI_PROXY_URL: proxy.url,
      HEALTH_COORDINATOR_URL: coordinator.url,
    });

    expect(code).toBe(0);
    // The --since window must be preserved for the first run after the operator
    // returns, so the state file stays absent and the CLI is never invoked.
    expect(fs.existsSync(statePath)).toBe(false);
    expect(fs.existsSync(argvLog)).toBe(false);
    expect(stderr).toMatch(/AFK/i);
  }, 15000);

  test('Test 6: LLM proxy unreachable — wrapper exits 0 without running sweep or updating state', async () => {
    const closedPort = (await (async () => {
      const tmp = http.createServer();
      await new Promise((r) => tmp.listen(0, '127.0.0.1', r));
      const p = tmp.address().port;
      await new Promise((r) => tmp.close(r));
      return p;
    })());
    const statePath = path.join(tmpDir, 'state.json');
    const { fakePath, argvLog } = makeFakeSweep(tmpDir, 0);
    expect(fs.existsSync(statePath)).toBe(false);

    const { code, stderr } = await runWrapper({
      SUB_AGENT_SWEEP_STATE_FILE: statePath,
      SWEEP_BIN: fakePath,
      LLM_CLI_PROXY_URL: `http://127.0.0.1:${closedPort}`,
    });

    expect(code).toBe(0);                                  // NOT 1 — keeps launchd schedule clean
    expect(fs.existsSync(statePath)).toBe(false);          // state not updated
    expect(fs.existsSync(argvLog)).toBe(false);            // sweep CLI never invoked
    expect(stderr).toMatch(/proxy unreachable/i);
  }, 15000);

  test('Test 7: atomic state write — wrapper source uses .tmp + mv', () => {
    const wrapperBody = fs.readFileSync(WRAPPER_PATH, 'utf8');
    expect(wrapperBody).toMatch(/\.tmp/);
    expect(wrapperBody).toMatch(/\bmv\b/);
    // The literal idiom: write to STATE_FILE.tmp, then mv → STATE_FILE.
    expect(wrapperBody).toMatch(/mv\s+"?\$\{?TMP_FILE\}?"?\s+"?\$\{?STATE_FILE\}?"?/);
    // And zero console.* calls (it's bash; matches Plan 50-03 gate).
    const consoleCalls = (wrapperBody.match(/\bconsole\./g) || []).length;
    expect(consoleCalls).toBe(0);
    // log() helper redirects to stderr.
    expect(wrapperBody).toMatch(/log\(\)\s*\{[^}]*>&2/m);
    // And there must be a timestamped prefix on log lines.
    expect(wrapperBody).toMatch(/\[sub-agent-sweep\]/);
  });

  test('Test 7a: proxy reachability probe targets GET /health (post sweep-llm-proxy-probe-fix)', () => {
    // Regression guard for the silent-no-op bug surfaced during Phase 51-16 UAT
    // (todo: .planning/todos/pending/sweep-llm-proxy-probe-fix.md). The original
    // probe POST'd {} to /api/complete and expected 4xx, but the proxy returns
    // 500 (not 400) for "no messages or prompt" validation errors. That made
    // every sweep run a silent no-op for 24+ hours. The fix switches to GET
    // /health which the proxy returns 200 for. This test locks the new shape:
    //   - probe must target /health
    //   - probe must NOT POST an empty body to /api/complete
    const wrapperBody = fs.readFileSync(WRAPPER_PATH, 'utf8');
    // GET /health (the canonical reachability endpoint) — must appear with $PROXY_URL.
    // Multi-line tolerant: bash uses `\` for line-continuation between curl and the URL.
    expect(wrapperBody).toMatch(/\$\{?PROXY_URL\}?\/health/);
    // Must not be doing the broken empty-POST validation pattern.
    expect(wrapperBody).not.toMatch(/-X\s+POST[\s\S]{0,200}\/api\/complete/);
    expect(wrapperBody).not.toMatch(/-d\s+'\{\}'[\s\S]{0,200}\/api\/complete/);
  });

  test('Test 8a: ProgramArguments[0] of every plist resolves to an executable file on the host (closes CR-04 test gap — REVIEW Addendum)', () => {
    // Per Phase 51 Plan 12: the original plists hardcoded /usr/local/bin/node
    // in ProgramArguments[0] which does NOT exist on Apple Silicon. Plan 12
    // fixed this via Strategy A (wrapper pattern) — ProgramArguments[0] is
    // now /bin/sh (live daemons) or /bin/bash (sweep), both always
    // executable on macOS. This test gates future regressions: any plist
    // that hardcodes a missing absolute path (e.g. /usr/local/bin/node on
    // Apple Silicon) will now fail CI BEFORE the operator runs the installer.
    //
    // REVIEW Addendum CR-04 "Why this isn't caught":
    //   tests/integration/sub-agent-launchd-install.test.js only checks
    //   plist structure, NEVER asserts ProgramArguments[0] is an executable
    //   file on the host. This test closes that gap.
    for (const label of PLISTS) {
      const plistPath = path.join(LAUNCHD_DIR, `${label}.plist`);
      const r = spawnSync('/usr/bin/plutil', ['-extract', 'ProgramArguments.0', 'raw', plistPath], { encoding: 'utf8' });
      expect(r.status).toBe(0);
      const programArg0 = (r.stdout || '').trim();
      // Must be an absolute path — launchd does NOT apply EnvironmentVariables.PATH to arg0.
      expect(programArg0).toMatch(/^\//);
      // Must exist and be executable on the install host. fs.constants.X_OK
      // is the POSIX check used by the kernel when execve()-ing the path.
      expect(() => fs.accessSync(programArg0, fs.constants.X_OK)).not.toThrow();
    }
  });

  test('Test 8: installer installs by daemon id + KeepAlive policy differs by job class', () => {
    const installerBody = fs.readFileSync(INSTALLER_PATH, 'utf8');
    // The installer no longer names labels: it takes ids and resolves each to
    // launchd/com.coding.<id>.plist, so every label here must have its template.
    expect(installerBody).toMatch(/launchd\/\$\{label\}\.plist/);
    for (const label of PLISTS) {
      expect(fs.existsSync(path.join(LAUNCHD_DIR, `${label}.plist`))).toBe(true);
    }
    // Bootstrap idiom present.
    expect(installerBody).toMatch(/launchctl\s+bootstrap/);
    expect(installerBody).toMatch(/launchctl\s+bootout/);
    // Set -euo pipefail.
    expect(installerBody).toMatch(/set -euo pipefail/);

    // Sweep plist has NO KeepAlive (one-shot via StartInterval per the
    // Plan 50-03 precedent — avoids tight-loop on failure).
    const sweepBody = fs.readFileSync(path.join(LAUNCHD_DIR, 'com.coding.sub-agent-sweep.plist'), 'utf8');
    expect((sweepBody.match(/<key>KeepAlive<\/key>/g) || []).length).toBe(0);
    expect(sweepBody).toMatch(/<key>StartInterval<\/key>\s*<integer>1800<\/integer>/);

    // Each live daemon plist HAS KeepAlive (restart on crash) + StderrPath
    // redirected into <var>/logs/live-<agent>.log so the heartbeat stderr never
    // bleeds into the user's terminal (Wave-5 follow-up defect mitigation).
    for (const agent of ['claude', 'opencode', 'copilot']) {
      const livePlist = path.join(LAUNCHD_DIR, `com.coding.sub-agent-live-${agent}.plist`);
      const body = fs.readFileSync(livePlist, 'utf8');
      expect((body.match(/<key>KeepAlive<\/key>/g) || []).length).toBeGreaterThanOrEqual(1);
      // ...and it must be UNCONDITIONAL. Asserting the literal `<true/>` form
      // rather than merely the absence of SuccessfulExit, because the obvious
      // narrower fix is also broken: these daemons trap SIGTERM and exit(0),
      // so SuccessfulExit=false made every signalled stop permanent (14.5h
      // outage, 2026-09-01), while the NetworkState=true that sat beside it
      // is not implemented at all per `man 5 launchd.plist` — a dict keeping
      // only that key restarts the job under NO condition. Verified by
      // SIGTERM against a live daemon, not by reading the plist.
      expect(body).toMatch(/<key>KeepAlive<\/key>\s*<true\/>/);
      expect(body).not.toMatch(/<key>SuccessfulExit<\/key>/);
      expect(body).not.toMatch(/<key>NetworkState<\/key>/);
      expect(body).toMatch(/<key>ThrottleInterval<\/key>\s*<integer>60<\/integer>/);
      // Critical defect mitigation: stderr redirected to <var>/logs/live-<agent>.log.
      expect(body).toMatch(new RegExp(`<key>StandardErrorPath</key>\\s*<string>__CODING_VAR__/logs/live-${agent}\\.log</string>`));
      expect(body).toMatch(new RegExp(`<key>StandardOutPath</key>\\s*<string>__CODING_VAR__/logs/live-${agent}\\.log</string>`));
    }
  });
});
