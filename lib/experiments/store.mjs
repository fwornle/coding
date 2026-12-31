// lib/experiments/store.mjs
//
// openExperimentStore() — the SINGLE dedicated-store factory for the v7.4
// performance-measurement experiment KB (Phase 71, KB-01 / D-01 / D-02).
//
// Every experiment CLI (run-write, query, classify) MUST open the store through
// this factory — never `new GraphKMStore` inline. This guarantees the mandatory
// explicit `ontologyDir` (CLAUDE.md "km-core scripts" rule) so the strict-path
// `putEntity` validates `entityType` against the live OntologyRegistry. Without
// `ontologyDir` the registry getter returns undefined and entityType validation
// silently degrades to a noop (KB-01 regression — see RESEARCH Pitfall 2 +
// Anti-Patterns).
//
// Store location: the Dolt database experimentDatabaseName(repoRoot) on the
// coding-services dolt sql-server — never the shared `knowledge` database.
// Ontology dir: a STANDALONE dir holding ONLY upper.json (copied) +
// experiment-ontology.json, so the experiment registry's class catalog is
// exactly the experiment classes + upper bases.
import { createHash } from 'node:crypto';
import path from 'node:path';
import process from 'node:process';
import { GraphKMStore } from '@fwornle/km-core';
import { doltConnection } from '../paths/index.mjs';
import { experimentsRoot, isCodingRepo } from './run-dirs.mjs';

const REPO = process.env.CODING_REPO || path.resolve(import.meta.dirname, '..', '..');

/**
 * The Dolt database holding the experiment KB of `repoRoot`: `experiments`
 * for the coding repo itself, `experiments_<sha256(repoRoot)[:12]>` for any
 * other root, so each repoRoot keeps its own store.
 */
export function experimentDatabaseName(repoRoot = REPO) {
  if (isCodingRepo(repoRoot)) return 'experiments';
  const root = path.resolve(repoRoot);
  return `experiments_${createHash('sha256').update(root).digest('hex').slice(0, 12)}`;
}

/**
 * Open the dedicated experiment km-core store with the experiment ontology.
 *
 * Callers OWN the close: wrap usage in `try { ... } finally { await store.close(); }`.
 * Every write is committed to Dolt at once (`commitDebounceMs: 0`), so a CLI
 * that exits right after its write leaves nothing pending.
 *
 * @param {object} [opts]
 * @param {string} [opts.repoRoot] - Explicit repo root override. Defaults to
 *   `process.env.CODING_REPO` then the canonical checkout path. Selects the
 *   ontology and export dirs and the database (experimentDatabaseName), so a
 *   test can open an isolated store without touching the shared one.
 * @param {boolean} [opts.readOnly] - Open a read-only Dolt store: writes
 *   throw and opening imports nothing. Use it for every read path, above all
 *   polled HTTP routes. A database nothing has written yet is initialised
 *   once (schema plus the experiment exports) before the read-only open.
 * @param {object} [opts.dolt] - Dolt connection override (lib/paths
 *   `doltConnection` shape). Default: `doltConnection(experimentDatabaseName(repoRoot))`.
 * @returns {Promise<import('@fwornle/km-core').GraphKMStore>} the opened store
 */
export async function openExperimentStore(opts = {}) {
  const repoRoot = opts.repoRoot || REPO;
  const readOnly = opts.readOnly === true;
  const conn = opts.dolt || doltConnection(experimentDatabaseName(repoRoot));
  const where = `${conn.host}:${conn.port}/${conn.database}`;
  if (!readOnly) {
    const store = await openWith(repoRoot, { ...conn, commitDebounceMs: 0, createDatabase: true });
    process.stderr.write(`[experiments] opened store ${where}\n`);
    return store;
  }
  try {
    const store = await openWith(repoRoot, { ...conn, readOnly: true });
    process.stderr.write(`[experiments] opened store ${where} (read-only)\n`);
    return store;
  } catch (err) {
    if (!UNINITIALISED.test(String(err?.message))) throw err;
  }
  // A database nothing has written yet (fresh install, new repoRoot): create
  // it and its schema once, importing the experiment exports, then read.
  process.stderr.write(`[experiments] initialising ${where}\n`);
  await (await openWith(repoRoot, { ...conn, commitDebounceMs: 0, createDatabase: true })).close();
  const store = await openWith(repoRoot, { ...conn, readOnly: true });
  process.stderr.write(`[experiments] opened store ${where} (read-only)\n`);
  return store;
}

/** The read-only open failed because the database or its schema is missing. */
const UNINITIALISED = /database not found|Unknown database|no km-core schema/i;

async function openWith(repoRoot, dolt) {
  const exportDir = path.join(experimentsRoot(repoRoot), 'exports');
  const ontologyDir = path.join(repoRoot, 'config', 'ontologies-experiment');
  const store = new GraphKMStore({
    dolt,
    exportDir,
    ontologyDir,
    ontologyStrict: false,
    debounceMs: 0,
    domains: ['experiment'],
  });
  await store.open();
  return store;
}
