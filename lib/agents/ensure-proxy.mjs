#!/usr/bin/env node
/**
 * Make sure the LLM proxy is running before the launcher's fail-closed gate.
 *
 * The gate (lib/agents/proxy-routing.mjs) aborts a launch when the proxy does not
 * answer: an agent started by `coding` is measured or does not start. But nothing
 * started the proxy. install.sh installs its login service only on opt-in
 * (CODING_INSTALL_SYSTEM_SERVICES=1) and says "it runs on demand when you use
 * 'coding'". The on-demand path, scripts/start-services-robust.js, still pointed
 * at integrations/llm-cli-proxy, removed when the proxy became its own repo, and
 * the launcher no longer called it. So every install without the opt-in aborted
 * every launch with "LLM proxy unreachable".
 *
 * In order:
 *   1. it answers /health                 → nothing to do
 *   2. its service is installed           → start it (launchd / systemd /
 *                                           supervisor / schtasks: lib/features/daemons.mjs)
 *   3. otherwise                          → start it on demand, detached:
 *                                           scripts/llm-proxy-service.sh, what the
 *                                           login service runs, so both start it alike
 * then wait for /health. It never decides the launch: the gate still does, and
 * still aborts if the proxy did not come up. Nothing here runs when routing is
 * opted out (CODING_PROXY_ROUTE=0) or the llm-proxy feature is off (the caller).
 *
 *   node lib/agents/ensure-proxy.mjs     prints what it did, one line each; exit 0
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { logsDir } from '../paths/index.mjs';
import { runIfMain } from '../utils/esm-cli.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const OPT_OUT = new Set(['0', 'false', 'no', 'off']);
const DAEMON = 'llm-cli-proxy';

async function httpOk(url, timeoutMs) {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    await r.arrayBuffer().catch(() => {});
    return r.ok;
  } catch {
    return false;
  }
}

/** Start scripts/llm-proxy-service.sh detached, so it outlives the launcher. */
function spawnOnDemand(codingRepo, env) {
  const script = path.join(codingRepo, 'scripts', 'llm-proxy-service.sh');
  const logDir = logsDir();
  fs.mkdirSync(logDir, { recursive: true });
  // The script logs here only why it could not start; once running, the proxy
  // logs into the data home (see the script's header).
  const log = fs.openSync(path.join(logDir, 'llm-proxy-service.log'), 'a');
  try {
    const child = spawn('bash', [script], {
      cwd: codingRepo,
      detached: true,
      stdio: ['ignore', log, log],
      env: { ...env, CODING_REPO: codingRepo },
    });
    child.on('error', () => {});
    child.unref();
    return child.pid;
  } finally {
    fs.closeSync(log);
  }
}

/**
 * @param {object} [o]
 * @param {object} [o.env=process.env]
 * @param {string} [o.codingRepo]
 * @param {(url: string, ms: number) => Promise<boolean>} [o.probe]
 * @param {{ isInstalled: Function, start: Function }} [o.daemons]  lib/features/daemons.mjs
 * @param {(repo: string, env: object) => number|undefined} [o.spawnProxy]
 * @param {number} [o.waitMs=60000]  the proxy hydrates its token history first (~30s)
 * @param {number} [o.pollMs=1000]
 * @returns {Promise<{ state: 'running'|'opted-out'|'started'|'failed', how?: string, log: string[] }>}
 */
export async function ensureProxy({
  env = process.env,
  codingRepo = env.CODING_REPO || REPO,
  probe = httpOk,
  daemons,
  spawnProxy = spawnOnDemand,
  waitMs = 60_000,
  pollMs = 1000,
} = {}) {
  const log = [];
  if (OPT_OUT.has(String(env.CODING_PROXY_ROUTE ?? '1').toLowerCase())) return { state: 'opted-out', log };
  const base = `http://127.0.0.1:${env.LLM_PROXY_PORT || '12435'}`;
  if (await probe(`${base}/health`, 2000)) return { state: 'running', log };

  daemons ??= await import(path.join(codingRepo, 'lib', 'features', 'daemons.mjs'));
  let how;
  if (await daemons.isInstalled(DAEMON)) {
    const r = await daemons.start(DAEMON);
    how = 'service';
    log.push(r.ok === false
      ? `⚠️  LLM proxy service did not start: ${r.detail || r.reason || 'unknown error'}`
      : `🔌 LLM proxy not running — started its service (${DAEMON})`);
  } else {
    const pid = spawnProxy(codingRepo, env);
    how = 'on-demand';
    log.push(`🔌 LLM proxy not running and no service installed — started it on demand${pid ? ` (PID ${pid})` : ''}`);
    log.push('    It stops at logout. To keep it running: re-run install.sh with CODING_INSTALL_SYSTEM_SERVICES=1');
  }

  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    if (await probe(`${base}/health`, 2000)) {
      log.push(`✅ LLM proxy answering on ${base}`);
      return { state: 'started', how, log };
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }
  log.push(`⚠️  LLM proxy did not answer on ${base} within ${Math.round(waitMs / 1000)}s — see ${path.join(logsDir(), 'llm-proxy-service.log')}`);
  return { state: 'failed', how, log };
}

runIfMain(import.meta.url, async () => {
  try {
    const r = await ensureProxy();
    for (const line of r.log) process.stdout.write(`${line}\n`);
  } catch (err) {
    // Never fail the launch from here: the gate after this reports and decides.
    process.stdout.write(`⚠️  could not start the LLM proxy: ${err.message}\n`);
  }
});
