// lib/usage/project-usage-worker.mjs — writeProjectUsage on a worker thread.
//
// The summary reads the whole 90-day window of the token DB synchronously
// (better-sqlite3); on obs-api's main thread that blocked every route for
// ~2.3 s each hour (measured 2026-12-18 by lib/runtime/event-loop-watch.mjs).
// Here it runs off the main thread; runProjectUsageInWorker() in
// project-usage.mjs starts this file and waits for its one message.
import { parentPort, workerData } from 'node:worker_threads';
import { writeProjectUsage } from './project-usage.mjs';

try {
  parentPort.postMessage({ ok: true, result: writeProjectUsage(workerData) });
} catch (err) {
  parentPort.postMessage({ ok: false, error: err?.message || String(err) });
}
