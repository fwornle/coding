// lib/glass/usage-summary-worker.mjs — glass's token-usage summary on a worker thread.
//
// The daemon serves /api/token-usage/summary from the proxy's usage-api, which
// computes it synchronously: an `hours=all` summary takes seconds (coding's
// proxy measured ~13 s), and on the daemon's one thread that stalls every agent
// call glass forwards for as long. The proxy's usage-summary-runner keeps a
// worker and queues requests on it; this is the worker glass gives it, because
// glass's views do not read one file: they read the same union the daemon's
// usage source builds (combined.mjs) — glass's DB, coding's when included, and
// VS Code's estimated rows unless left out.
//
// Each request carries `opts.source = { coding, vscode, target }`: the coding DB
// path to include (or null), whether VS Code rows count, and the offload target
// whose aliases read under its name (or null). The handle is rebuilt
// only when that changes, exactly as createUsageSource().handle() would pick
// it: glass's own table when nothing is combined, VS Code counts and there is no
// target, otherwise
// openCombined, falling back to glass's own table if coding's cannot be read.
import { isMainThread, parentPort, workerData } from 'node:worker_threads';
import { createRequire } from 'node:module';
import { getSummary } from '../../proxy/dist/token-usage.js';
import { openCombined, offloadTargetOf } from './combined.mjs';

const { openDb } = createRequire(import.meta.url)('../../proxy/proxy-bridge/db-open.cjs');
// Only as a worker: imported on the main thread (the extract's build smoke
// imports every module) it does nothing.
const glassDbPath = isMainThread ? null : workerData?.dbPath;
let current = null; // { key, handle }

const ownHandle = () => ({ db: openDb(glassDbPath, { readonly: true, fileMustExist: true }) });

function handleFor({ coding = null, vscode = true, target = null } = {}) {
  const tgt = offloadTargetOf(target);
  const key = `${coding || ''}|${vscode}|${tgt ? `${tgt.name}@${tgt.host}` : ''}`;
  if (current?.key === key) {
    current.handle.refresh?.(); // newly rebuilt Copilot sessions (openCombined)
    return current.handle;
  }
  if (current) { try { current.handle.db.close(); } catch { /* already closed */ } }
  let handle;
  if (!coding && vscode && !tgt) handle = ownHandle();
  else {
    try { handle = openCombined(glassDbPath, coding, { vscode, target: tgt }); } catch { handle = ownHandle(); }
  }
  current = { key, handle };
  return handle;
}

if (!isMainThread && parentPort) parentPort.on('message', ({ id, opts }) => {
  const { source, ...summaryOpts } = opts || {};
  try {
    parentPort.postMessage({ id, ok: true, body: JSON.stringify(getSummary(handleFor(source), summaryOpts)) });
  } catch (err) {
    parentPort.postMessage({ id, ok: false, error: err?.message || String(err) });
  }
});
