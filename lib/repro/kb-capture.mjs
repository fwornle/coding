// lib/repro/kb-capture.mjs
//
// Phase 67, Plan 67-04 (Wave 2) — REPRO-01 internal-state capture, KB channel (D-02).
// Captures the live km-core knowledge graph as (a) a BYTE-EXACT filesystem copy of the
// LevelDB dir and (b) the atomically-written JSON export — by filesystem copy ONLY,
// never by opening a second GraphKMStore on the live single-owner DB (RESEARCH Pitfall 5;
// obs-api holds the sole writer handle). The JSON export is the canonical restore source
// (the km-core hydrate() patch prefers it over the LevelDB cache — CLAUDE.md "km-core
// node_modules patch").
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
 * threat T-67-04-04): a filesystem copy of a live LevelDB is consistent only as of the
 * instant the copy opened; mid-copy writes may not be reflected. The JSON export — an
 * atomically-written whole-graph snapshot — is the canonical, compaction-independent
 * restore source. Do NOT over-promise byte-exact LevelDB semantics.
 */
const KB_CAVEAT =
  'KB captured by filesystem copy: the leveldb/ artifact is byte-exact only for the ' +
  'point-in-time it was read (consistent-at-span-open; the live DB is single-owner and ' +
  'may have been mid-write). The atomic exports/general.json is the canonical restore ' +
  'source (km-core hydrate() prefers the JSON export over the LevelDB cache).';

/**
 * Capture the live KB as a byte-exact filesystem artifact + the atomic JSON export.
 *
 * Copies `<dataDir>/knowledge-graph/leveldb/` → `<destDir>/kb/leveldb/` and
 * `<dataDir>/knowledge-graph/exports/general.json` → `<destDir>/kb/exports/general.json`.
 * NEVER opens a GraphKMStore on the live dir (Pitfall 5). Best-effort per artifact — a
 * missing/broken artifact degrades to a `false` flag rather than throwing, so a partial
 * KB still yields a usable partial snapshot.
 *
 * @param {string} dataDir absolute path to the live LLM_PROXY_DATA_DIR (holds knowledge-graph/)
 * @param {string} destDir absolute path to the snapshot dir (kb/ is created under it)
 * @returns {{ levelDbCaptured: boolean, exportCaptured: boolean, caveat: string }}
 */
export function captureKb(dataDir, destDir) {
  let levelDbCaptured = false;
  let exportCaptured = false;

  // 1) Byte-exact leveldb/ copy (target the LIVE `leveldb/` subdir — NOT the stale
  //    `level.db` / `leveldb.before-*` backups; RESEARCH State-of-the-Art).
  try {
    const srcLevel = path.join(dataDir, 'knowledge-graph', 'leveldb');
    if (fs.existsSync(srcLevel) && fs.statSync(srcLevel).isDirectory()) {
      const dstLevel = path.join(destDir, 'kb', 'leveldb');
      fs.mkdirSync(path.dirname(dstLevel), { recursive: true });
      // recursive byte-exact copy; no store handle is ever opened.
      fs.cpSync(srcLevel, dstLevel, { recursive: true });
      levelDbCaptured = true;
    }
  } catch (err) {
    process.stderr.write(`[kb-capture] leveldb copy skipped: ${err?.message || err}\n`);
  }

  // 2) Atomic JSON export copy (canonical restore source).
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

  return { levelDbCaptured, exportCaptured, caveat: KB_CAVEAT };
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
 * @param {string} [opts.ontologyDir] ontology dir (defaults to `<REPO>/.data/ontologies`)
 * @param {object} [opts.env] environment for the connection (default process.env)
 * @returns {Promise<{ hydrated: boolean, database: string, exportDir: string }>}
 */
export async function hydrateSandbox(exportPath, sandboxDataDir, opts = {}) {
  const graphDir = path.join(sandboxDataDir, 'knowledge-graph');
  const exportDir = path.join(graphDir, 'exports');
  const ontologyDir = opts.ontologyDir || path.join(REPO, '.data', 'ontologies');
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
