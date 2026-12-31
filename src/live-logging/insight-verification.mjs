// Checks insights against the code in a process of its own.
//
// The check is thousands of synchronous git calls (10 minutes for 1,577 insights,
// 2026-12-31). Inside obs-api they held the event loop, and the viewer and every
// other request waited. The child only computes: it opens no store, and the caller
// writes the verdicts.

import { fork } from 'node:child_process';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const CHILD = fileURLToPath(new URL('./insight-verification-child.mjs', import.meta.url));

/**
 * @param {Object} job
 * @param {string} job.dbPath  what the consolidator derives its project root from
 * @param {Array<{id: string, summary: string, metadata: Object}>} job.insights
 * @param {Object} [options]
 * @param {AbortSignal|null} [options.signal]  ends the child
 * @param {number} [options.timeoutMs]
 * @param {(done: number, total: number) => void} [options.onProgress]
 * @returns {Promise<Object[]>} one verdict per insight, in order
 */
export function verifyInOwnProcess(job, { signal = null, timeoutMs = 45 * 60_000, onProgress = () => {} } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('insight verification aborted'));
    const child = fork(CHILD, [], { execArgv: [], stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      child.kill();
      fn(value);
    };
    const onAbort = () => finish(reject, new Error('insight verification aborted'));
    const timer = setTimeout(() => finish(reject, new Error(`insight verification gave no answer within ${timeoutMs} ms`)), timeoutMs);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
    child.on('message', (m) => {
      if (m?.progress !== undefined) onProgress(m.progress, job.insights.length);
      else if (m?.ok) finish(resolve, m.results);
      else finish(reject, new Error(m?.error || 'insight verification failed'));
    });
    child.once('error', (err) => finish(reject, err));
    child.once('exit', (code, sig) => finish(reject, new Error(`insight verification exited (${sig ?? code}) without an answer`)));
    // Background work: people's requests and git calls go first.
    try { os.setPriority(child.pid, 10); } catch { /* not permitted — runs at normal priority */ }
    child.send(job, (err) => { if (err) finish(reject, err); });
  });
}
