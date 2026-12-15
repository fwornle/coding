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
// Store location (D-01): a DEDICATED LevelDB at .data/experiments/ — NEVER the
// shared .data/knowledge-graph/ store. Ontology dir (D-02): a STANDALONE dir
// holding ONLY upper.json (copied) + experiment-ontology.json so the experiment
// registry's class catalog is exactly the 7 experiment classes + upper bases.
//
// Analog: scripts/backfill-project-tag.mjs (GraphKMStore construction + open).
import { createHash } from 'node:crypto';
import path from 'node:path';
import process from 'node:process';
import { GraphKMStore } from '@fwornle/km-core';

const REPO = process.env.CODING_REPO || path.resolve(import.meta.dirname, '..', '..');

/**
 * The Dolt database holding the experiment KB of `repoRoot`: `experiments`
 * for the coding repo itself, `experiments_<sha256(repoRoot)[:12]>` for any
 * other root, so each repoRoot keeps its own store.
 */
export function experimentDatabaseName(repoRoot = REPO) {
  const root = path.resolve(repoRoot);
  if (root === path.resolve(REPO)) return 'experiments';
  return `experiments_${createHash('sha256').update(root).digest('hex').slice(0, 12)}`;
}

/**
 * Open the dedicated experiment km-core store with the experiment ontology.
 *
 * Callers OWN the close: wrap usage in `try { ... } finally { await store.close(); }`.
 * The store is opened on-demand per-CLI-invocation and closed promptly — LevelDB
 * is single-owner, so two CLIs must not run concurrently against it (Pitfall 5).
 *
 * @param {object} [opts]
 * @param {string} [opts.repoRoot] - Explicit repo root override. Defaults to
 *   `process.env.CODING_REPO` then the canonical checkout path. An explicit arg
 *   lets tests open an isolated throwaway store/ontology without mutating the
 *   shared `process.env.CODING_REPO` (which races under concurrent test runs).
 * @param {boolean} [opts.readOnly] - Open for reading only: `close()` will NOT
 *   write the graph snapshot back to LevelDB. Default false (writers unchanged).
 *
 *   MANDATORY for anything on a polled HTTP route. km-core's `persistGraph` is a
 *   single `db.put('graph:state', JSON.stringify(graph))`, so an ordinary
 *   open/read/close still rewrites the WHOLE graph as one ~8 MB value. The
 *   dashboard polls `/api/experiments/runs` every 30s (performance.tsx:173);
 *   each poll appended one ~1 MB SST until the store reached 4,821 files /
 *   4.6 GB backing a graph that exports to 8.3 MB, at which point `open()`
 *   alone blew past the container's 4 GiB cgroup limit and the kernel
 *   OOM-killed vkb-server on every poll — 175 kills, and each SIGKILL is an
 *   unclean close, so compaction never caught up. Reads must not write.
 * @returns {Promise<import('@fwornle/km-core').GraphKMStore>} the opened store
 */
export async function openExperimentStore(opts = {}) {
  const repoRoot = opts.repoRoot || REPO;
  const dbPath = path.join(repoRoot, '.data', 'experiments', 'leveldb');
  const store = new GraphKMStore({
    dbPath,
    exportDir:   path.join(repoRoot, '.data', 'experiments', 'exports'),
    ontologyDir: path.join(repoRoot, '.data', 'ontologies-experiment'),
    ontologyStrict: false,
    debounceMs: 0,
    domains: ['experiment'],
    persistOnClose: !opts.readOnly,
  });
  await store.open();
  process.stderr.write(`[experiments] opened store dbPath=${dbPath}\n`);
  return store;
}
