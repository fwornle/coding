/**
 * A dolt sql-server for coding's test suites — a real server, never a mock.
 *
 *   await ensureDoltForTests()  →  { url, host, port, started }
 *
 * - KM_DOLT_URL already set (CI service, an operator's scratch server): reused
 *   as is.
 * - Otherwise: a throwaway server on a free port in a temp dir with its own
 *   DOLT_ROOT_PATH (the operator's global Dolt config is never touched),
 *   KM_DOLT_URL pointed at it, killed when the process exits. Memoised per
 *   process, so every suite in one runner shares it.
 *
 * Each test still gets its own database: use `testDatabaseName()` and let the
 * store create it (`createDatabase: true`).
 */

import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { probeDolt } from '../../lib/kb/dolt-probe.mjs';

let pending = null;

export const HAS_DOLT = spawnSync('dolt', ['version'], { stdio: 'ignore' }).status === 0;

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.unref();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

/** `t_<12 hex>` — a database name no other test uses. */
export function testDatabaseName(prefix = 't') {
  return `${prefix}_${randomBytes(6).toString('hex')}`;
}

async function start() {
  if (process.env.KM_DOLT_URL) {
    const u = new URL(process.env.KM_DOLT_URL);
    return { url: process.env.KM_DOLT_URL, host: u.hostname, port: Number(u.port || 3306), started: false };
  }
  if (!HAS_DOLT) {
    throw new Error('dolt is not installed — install Dolt 2.8.3 (brew install dolt, or the GitHub release) to run these tests');
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coding-dolt-test-'));
  const root = path.join(dir, 'root');
  const data = path.join(dir, 'data');
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(data, { recursive: true });
  const env = { ...process.env, DOLT_ROOT_PATH: root };
  for (const [k, v] of [['user.name', 'coding-test'], ['user.email', 'coding-test@km-core']]) {
    spawnSync('dolt', ['config', '--global', '--add', k, v], { env, stdio: 'ignore' });
  }
  const host = '127.0.0.1';
  const port = await freePort();
  const child = spawn('dolt', ['sql-server', '--host', host, '--port', String(port), '--data-dir', data], {
    cwd: dir, env, stdio: 'ignore', detached: false,
  });
  child.unref();
  const cleanup = () => {
    try { child.kill('SIGKILL'); } catch { /* gone */ }
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* best effort */ }
  };
  process.once('exit', cleanup);
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) break;
    const r = await probeDolt({ host, port, timeoutMs: 500 });
    if (r.available) {
      const url = `mysql://root@${host}:${port}`;
      process.env.KM_DOLT_URL = url;
      return { url, host, port, started: true };
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  cleanup();
  throw new Error(`dolt sql-server for tests did not answer on ${host}:${port} within 20s`);
}

export function ensureDoltForTests() {
  if (!pending) pending = start().catch((err) => { pending = null; throw err; });
  return pending;
}
