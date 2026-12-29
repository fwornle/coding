// lib/glass/client.mjs — the wrapper's side of the daemon: health, lazy start,
// sessions. Never throws to the caller for a daemon that is down — `glass <agent>`
// must be able to fall back to running the agent unmeasured.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { glassPaths } from './home.mjs';

const BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'bin', 'glass.mjs');

// Every request gets its own connection. The daemon closes a kept-alive one after
// 5 s idle, and a process busy with synchronous work (`glass ab` copying a trial's
// repository) does not see that: its next request went out on the closed connection
// and failed with ECONNRESET.
async function call(port, method, route, body, timeoutMs = 3000) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}${route}`, {
      method,
      headers: { connection: 'close', ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const data = await res.json().catch(() => null);
    return { ok: res.ok, status: res.status, data };
  } catch (err) {
    return { ok: false, status: 0, data: null, error: err };
  }
}

/**
 * The daemon's /health, or null when nothing glass answers on the port. A stopped daemon
 * refuses at once; a busy one may need more than the default `timeoutMs`.
 */
export async function health(port, timeoutMs = 1500) {
  const r = await call(port, 'GET', '/health', null, timeoutMs);
  return r.ok && r.data?.ok && r.data.glass ? r.data : null;
}

/**
 * A healthy daemon on `port` — started detached when none answers.
 *
 * The daemon this starts may lose the port: every live `glass <agent>` runs
 * keepDaemon, so after a `glass stop` (or the stop in `glass update --restart`)
 * the sessions start one too, and a daemon that loses the port exits
 * (daemon.mjs). Its exit therefore does not mean no daemon came up: the port is
 * watched for `graceMs` more, as the winner already holds it and only has to
 * answer. A child that exits for another reason (a broken install) costs that
 * grace, not the whole `waitMs`.
 * @returns {Promise<object|null>} its health, or null when none answered in time
 */
export async function ensureDaemon({ home, port, env, waitMs = 8000, graceMs = 3000, check = health, start = startDaemon }) {
  const up = await check(port);
  if (up) return up;
  const child = start({ home, port, env });
  let deadline = Date.now() + waitMs;
  child?.once?.('exit', () => { deadline = Math.min(deadline, Date.now() + graceMs); });
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 150));
    const h = await check(port);
    if (h) return h;
  }
  return null;
}

/** A detached `glass daemon` on `port`, logging to <home>/logs/daemon.log. */
function startDaemon({ home, port, env }) {
  const p = glassPaths(home);
  fs.mkdirSync(p.logs, { recursive: true });
  const logFd = fs.openSync(path.join(p.logs, 'daemon.log'), 'a');
  const child = spawn(process.execPath, [BIN, 'daemon'], {
    detached: true, stdio: ['ignore', logFd, logFd], env: { ...env, GLASS_HOME: home, GLASS_PORT: String(port) },
    windowsHide: true,
  });
  child.unref();
  fs.closeSync(logFd);
  return child;
}

/**
 * Bring the daemon back while a session is running. A running agent talks to the
 * daemon's port directly, so a daemon that was stopped (`glass stop`) or died left
 * every live session on "connection refused" until some NEW `glass` command
 * happened to start one: `glass stop` promised the sessions "carry on with the next
 * one", and nothing started it. Each `glass <agent>` now checks every few seconds
 * and starts it when it does not answer; the new daemon re-adopts the sessions.
 * Several sessions racing is safe: a daemon that loses the port exits before it
 * touches them (daemon.mjs). A deleted home (`glass uninstall`) is left deleted.
 *
 * @returns {() => void} stops the watch
 */
export function keepDaemon({
  home, port, env, intervalMs = 5000,
  check = health, ensure = ensureDaemon, homeExists = () => fs.existsSync(home),
}) {
  let busy = false;
  const timer = setInterval(async () => {
    if (busy || !homeExists()) return;
    busy = true;
    try {
      if (!(await check(port))) await ensure({ home, port, env });
    } catch { /* next tick tries again */ } finally {
      busy = false;
    }
  }, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

/** The opened session, or null; `onError` then gets the reason as text. */
export async function openSession(port, body, onError = () => {}) {
  const r = await call(port, 'POST', '/sessions', body);
  if (r.ok) return r.data;
  onError(r.data?.error || r.error?.cause?.message || r.error?.message || `HTTP ${r.status}`);
  return null;
}

export async function closeSession(port, token) {
  const r = await call(port, 'DELETE', `/sessions/${encodeURIComponent(token)}`, null, 30_000);
  return r.ok ? r.data : null;
}

export async function listSessions(port) {
  const r = await call(port, 'GET', '/sessions');
  return r.ok ? r.data.sessions : null;
}

/** The daemon's last read of GitHub's Copilot figure (no new read before it is due), or null. */
export async function copilotQuotaView(port) {
  const r = await call(port, 'GET', '/api/glass/copilot-quota');
  return r.ok ? r.data : null;
}

/** What the usage views include ({ coding, vscode }), coding with a `warning` when its figures may be off; or null. */
export async function usageSources(port) {
  const r = await call(port, 'GET', '/api/glass/sources');
  return r.ok ? r.data : null;
}

export async function recentRows(port, limit = 5) {
  const r = await call(port, 'GET', `/api/token-usage/recent?limit=${limit}&scope=both`);
  return r.ok ? r.data.data : null;
}

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; } };

/**
 * Ask the daemon to stop. With `waitMs`, also wait until its process has exited:
 * until then it holds the token DB and its log open, which Windows will not delete.
 * @returns {Promise<boolean>} whether a daemon answered
 */
export async function stopDaemon(port, { waitMs = 0 } = {}) {
  const pid = waitMs ? (await health(port, waitMs))?.pid : null;
  const r = await call(port, 'POST', '/stop', null, waitMs || undefined);
  const deadline = Date.now() + waitMs;
  while (r.ok && pid && alive(pid) && Date.now() < deadline) await new Promise((res) => setTimeout(res, 100));
  return r.ok;
}

/**
 * Status-line facts of a live session (the newest one without `taskId`).
 * @returns {Promise<{ state: 'ok'|'none'|'down', data: object|null }>}
 */
export async function statusline(port, taskId) {
  const q = taskId ? `?task_id=${encodeURIComponent(taskId)}` : '';
  const r = await call(port, 'GET', `/api/statusline${q}`, null, 1500);
  if (r.ok) return { state: 'ok', data: r.data };
  return { state: r.status === 404 ? 'none' : 'down', data: null };
}

export async function contextTurns(port, taskId) {
  const r = await call(port, 'GET', `/api/context-turns?task_id=${encodeURIComponent(taskId)}`);
  return r.ok ? r.data.contextTurns || [] : [];
}
