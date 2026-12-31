// lib/repro/kb-capture.mjs
//
// Phase 67, Plan 67-04 (Wave 2) — REPRO-01 internal-state capture, KB channel (D-02).
// Captures the live km-core knowledge graph as the atomically-written JSON export — by
// filesystem copy ONLY, never by opening a second GraphKMStore on the live store (RESEARCH
// Pitfall 5; obs-api is the single writer). The live store is the `knowledge` Dolt
// database; the JSON export is the whole-graph snapshot it writes, and the restore source.
// The pre-Dolt LevelDB directory is retired and deliberately NOT captured: nothing reads
// it, and copying it would snapshot data that stopped changing at the cut-over.
//
// captureKb is PURE stdlib (node:fs only) — it deliberately has NO static km-core import
// so it can never open a store. hydrateSandbox (restore side) is the ONLY function that
// touches km-core: it imports the export into a per-sandbox Dolt database, never the live
// `knowledge` one, and imports km-core LAZILY so this module loads with km-core absent
// (tests + capture-only callers never pay for it).
//
// Analog: lib/experiments/store.mjs (km-core store paths + mandatory ontologyDir) + the
// CLAUDE.md km-core hydrate patch note. Diagnostics via process.stderr.write only
// (no console.* — no-console-log, CLAUDE.md); capture is fail-soft (never throws).
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const REPO = process.env.CODING_REPO || path.resolve(import.meta.dirname, '..', '..');

/**
 * Human-readable honesty caveat attached to every capture result (RESEARCH Pitfall 1,
 * threat T-67-04-04): the export is written by a debounced flush, so writes the store
 * accepted in the last few seconds before the copy may not be in it yet.
 */
const KB_CAVEAT =
  'KB captured as the atomic exports/general.json: a whole-graph snapshot as of its last ' +
  'debounced export, so writes from the seconds before capture may be missing. The live ' +
  'store (Dolt) is not copied; restore imports this export into a sandbox database.';

/**
 * Capture the live KB as the atomic JSON export.
 *
 * Copies `<dataDir>/knowledge-graph/exports/general.json` →
 * `<destDir>/kb/exports/general.json`. NEVER opens a GraphKMStore (Pitfall 5). A missing
 * or unreadable export degrades to `exportCaptured: false` rather than throwing, so a
 * partial KB still yields a usable partial snapshot.
 *
 * @param {string} dataDir absolute path to the live LLM_PROXY_DATA_DIR (holds knowledge-graph/)
 * @param {string} destDir absolute path to the snapshot dir (kb/ is created under it)
 * @returns {{ exportCaptured: boolean, caveat: string }}
 */
export function captureKb(dataDir, destDir) {
  let exportCaptured = false;
  try {
    const srcExport = path.join(dataDir, 'knowledge-graph', 'exports', 'general.json');
    if (fs.existsSync(srcExport) && fs.statSync(srcExport).isFile()) {
      const dstExport = path.join(destDir, 'kb', 'exports', 'general.json');
      fs.mkdirSync(path.dirname(dstExport), { recursive: true });
      fs.copyFileSync(srcExport, dstExport);
      exportCaptured = true;
    }
  } catch (err) {
    process.stderr.write(`[kb-capture] export copy skipped: ${err?.message || err}\n`);
  }
  return { exportCaptured, caveat: KB_CAVEAT };
}

/** Name of the marker file (under `<sandbox>/knowledge-graph/`) naming the sandbox database. */
export const SANDBOX_DATABASE_MARKER = 'dolt-database';

/** `sbx_<sha256(sandboxDataDir)[:16]>` — the sandbox's own Dolt database, never `knowledge`. */
export function sandboxDatabaseName(sandboxDataDir) {
  return `sbx_${createHash('sha256').update(path.resolve(sandboxDataDir)).digest('hex').slice(0, 16)}`;
}

/**
 * Hydrate a FRESH sandbox km-core store from a captured JSON export (restore side).
 *
 * Imports the export into the sandbox's own Dolt database
 * (`sandboxDatabaseName(sandboxDataDir)`, never `knowledge`), dropped and
 * recreated first so a repeat restore into the same sandbox starts empty. The
 * export is staged into `<sandbox>/knowledge-graph/exports/`, from which the
 * store imports on `open()`; the database name is written to
 * `<sandbox>/knowledge-graph/dolt-database` so the sandbox's processes can
 * find it. The store is constructed with a mandatory `ontologyDir` (CLAUDE.md
 * km-core rule) and is always closed in a finally.
 *
 * km-core is imported LAZILY so kb-capture.mjs loads even when km-core is absent
 * (capture-only callers and the capture test never trigger this import).
 *
 * @param {string} exportPath absolute path to the captured exports/general.json
 * @param {string} sandboxDataDir absolute path to the sandbox LLM_PROXY_DATA_DIR
 * @param {object} [opts]
 * @param {string} [opts.ontologyDir] ontology dir (defaults to `<REPO>/config/ontologies`)
 * @param {object} [opts.env] environment for the connection (default process.env)
 * @returns {Promise<{ hydrated: boolean, database: string, exportDir: string }>}
 */
export async function hydrateSandbox(exportPath, sandboxDataDir, opts = {}) {
  const graphDir = path.join(sandboxDataDir, 'knowledge-graph');
  const exportDir = path.join(graphDir, 'exports');
  const ontologyDir = opts.ontologyDir || path.join(REPO, 'config', 'ontologies');
  const database = sandboxDatabaseName(sandboxDataDir);

  // Stage the captured export into the sandbox exportDir so open() imports it.
  fs.mkdirSync(exportDir, { recursive: true });
  fs.copyFileSync(exportPath, path.join(exportDir, 'general.json'));
  fs.writeFileSync(path.join(graphDir, SANDBOX_DATABASE_MARKER), `${database}\n`);

  // Lazy import: only the restore path depends on km-core.
  const [{ GraphKMStore, dropDoltDatabase }, { doltConnection }] = await Promise.all([
    import('@fwornle/km-core'),
    import('../paths/index.mjs'),
  ]);
  const conn = doltConnection(database, opts.env || process.env);
  await dropDoltDatabase(conn);
  const dolt = { ...conn, createDatabase: true, commitDebounceMs: 0 };
  const store = new GraphKMStore({
    dolt,
    exportDir,
    ontologyDir, // MANDATORY (CLAUDE.md) — else resolveEntities throws on default-class resolution.
    ontologyStrict: false,
    debounceMs: 0,
  });

  let hydrated = false;
  try {
    await store.open(); // imports the JSON export staged in exportDir.
    hydrated = true;
    return { hydrated, database, exportDir };
  } finally {
    try {
      await store.close();
    } catch (err) {
      process.stderr.write(`[kb-capture] sandbox store close failed: ${err?.message || err}\n`);
    }
  }
}
