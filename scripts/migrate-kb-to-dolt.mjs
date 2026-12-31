#!/usr/bin/env node
/**
 * One-shot migration of coding's knowledge stores from LevelDB to Dolt
 * (.planning/dolt-persistence-plan.md, Step 7).
 *
 * Per store (`knowledge` = the coding KB obs-api owns, `experiments` = the
 * experiment KB):
 *
 *   1. Read the sources: the LevelDB (`graph:state` plus every other key as a
 *      record `<prefix>:<id>`) and every JSON export the layout names, merged
 *      with km-core's `mergeGraphs` — the same merge a store's hydrate runs.
 *   2. Open the target database (created when missing).
 *   3. Already equal to the sources → `already-migrated`, nothing written.
 *   4. Otherwise import the merged graph (`restore`, the trusted bulk path:
 *      the data is already curated) and the records, then commit once,
 *      authored `migrate-kb-to-dolt`.
 *   5. Verify with a fresh read-only store: same entity ids and relation
 *      keys, identical canonical JSON per entity and relation, same tombstone
 *      keys, same records per prefix.
 *
 * The target store reads no JSON sources itself and is never asked to
 * export, so every export file is left exactly as it was. Nothing is
 * deleted: the LevelDB directories stay where they are and are printed in
 * the report, for the operator to remove once Dolt has proven itself.
 *
 * Flags:
 *   --store=knowledge|experiments|all   default all
 *   --dry-run                           read the sources and report; no target
 *   --verify                            only compare the target with the sources
 *   --exports-only                      skip LevelDB (after a corruption)
 *   --layout=owner|domain               knowledge exports: obs-api's per-project
 *                                       layout (default) or one directory
 *   --repo=<dir>                        the coding checkout (default: this one)
 *   --leveldb=<dir>                     source LevelDB override (rehearsals)
 *   --database=<name>                   target database (single store only)
 *   --help
 *
 * Connection: `KM_DOLT_URL` (default mysql://root@127.0.0.1:3850), resolved
 * by `lib/paths` `doltConnection`.
 *
 * Exit codes: 0 ok or already migrated · 1 verification mismatch ·
 *             2 usage, connection or source error.
 * Output: JSON report on stdout, progress on stderr.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { ClassicLevel } from 'classic-level';
import {
  GraphKMStore,
  defaultOntologyDir,
  domainLayout,
  mergeGraphs,
  pruneTombstones,
  relationKey,
  tombstonesOf,
} from '@fwornle/km-core';

import { doltConnection, graphDbDir, graphExportsDir } from '../lib/paths/index.mjs';
import { kbLayout } from '../lib/kb/layout.mjs';
import { experimentDatabaseName } from '../lib/experiments/store.mjs';
import { experimentsRoot } from '../lib/experiments/run-dirs.mjs';
import { isMainModule } from '../lib/utils/esm-cli.js';

const DEFAULT_REPO = path.resolve(import.meta.dirname, '..');
const AUTHOR = 'migrate-kb-to-dolt';
const TOMBSTONE_TTL_MS = 90 * 86_400_000; // GraphKMStore's default tombstoneTtlDays
const MAX_MISMATCHES = 20;
// Writes are committed once, by the migration itself, never by the debounce.
const NO_DEBOUNCED_COMMIT_MS = 86_400_000;

const HELP = `Usage: node scripts/migrate-kb-to-dolt.mjs [flags]

  --store=knowledge|experiments|all   which store (default all)
  --dry-run                           read the sources and report only
  --verify                            compare the target with the sources only
  --exports-only                      skip LevelDB, migrate the JSON exports
  --layout=owner|domain               knowledge export layout (default owner)
  --repo=<dir>                        coding checkout (default: this one)
  --leveldb=<dir>                     source LevelDB (single store only)
  --database=<name>                   target database (single store only)
  --help

Exit: 0 ok / already migrated, 1 verification mismatch, 2 usage/connection/source error.
`;

/** An error that ends the run with exit code 2. */
class MigrationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'MigrationError';
  }
}

const log = (msg) => process.stderr.write(`[migrate-kb-to-dolt] ${msg}\n`);

// ── arguments ────────────────────────────────────────────────────────────────

export function parseArgs(argv) {
  const args = { store: 'all', layout: 'owner', dryRun: false, verify: false, exportsOnly: false, help: false };
  for (const a of argv) {
    const [flag, ...rest] = a.split('=');
    const value = rest.join('=');
    switch (flag) {
      case '--store': args.store = value; break;
      case '--layout': args.layout = value; break;
      case '--repo': args.repo = value; break;
      case '--leveldb': args.leveldb = value; break;
      case '--database': args.database = value; break;
      case '--dry-run': args.dryRun = true; break;
      case '--verify': args.verify = true; break;
      case '--exports-only': args.exportsOnly = true; break;
      case '--help': case '-h': args.help = true; break;
      default: throw new MigrationError(`unknown flag ${a}`);
    }
  }
  if (!['knowledge', 'experiments', 'all'].includes(args.store)) throw new MigrationError(`--store must be knowledge, experiments or all, not ${args.store}`);
  if (!['owner', 'domain'].includes(args.layout)) throw new MigrationError(`--layout must be owner or domain, not ${args.layout}`);
  if (args.store === 'all' && (args.database || args.leveldb)) throw new MigrationError('--database and --leveldb need a single --store');
  if (args.dryRun && args.verify) throw new MigrationError('--dry-run and --verify exclude each other');
  if (args.leveldb && args.exportsOnly) throw new MigrationError('--leveldb and --exports-only exclude each other');
  return args;
}

/** What one store is migrated from and to. */
export function storeSpecs(args) {
  const repo = path.resolve(args.repo || DEFAULT_REPO);
  const specs = [];
  if (args.store === 'knowledge' || args.store === 'all') {
    const exportDir = graphExportsDir();
    const curated = path.join(repo, 'config', 'ontologies', 'obs-api');
    specs.push({
      store: 'knowledge',
      database: args.database || 'knowledge',
      leveldb: args.exportsOnly ? null : path.resolve(args.leveldb || graphDbDir()),
      exportDir,
      layout: args.layout === 'domain' ? domainLayout(exportDir) : kbLayout({ mode: 'owner', codingRoot: repo }),
      ontologyDir: fs.existsSync(path.join(curated, 'upper.json')) ? curated : defaultOntologyDir(),
    });
  }
  if (args.store === 'experiments' || args.store === 'all') {
    const exportDir = path.join(experimentsRoot(repo), 'exports');
    const ontologies = path.join(repo, 'config', 'ontologies-experiment');
    specs.push({
      store: 'experiments',
      database: args.database || experimentDatabaseName(repo),
      leveldb: args.exportsOnly ? null : path.resolve(args.leveldb || path.join(experimentsRoot(repo), 'leveldb')),
      exportDir,
      layout: domainLayout(exportDir, ['experiment']),
      ontologyDir: fs.existsSync(path.join(ontologies, 'upper.json')) ? ontologies : defaultOntologyDir(),
    });
  }
  return specs;
}

// ── sources ──────────────────────────────────────────────────────────────────

/**
 * The LevelDB's graph and records. A directory that does not exist is no
 * source (`present: false`); one that exists but cannot be opened is an error.
 */
export async function readLevelDb(dir) {
  if (!dir || !fs.existsSync(dir)) return { present: false, state: null, records: [], skippedKeys: [] };
  const db = Reflect.construct(ClassicLevel, [dir, { valueEncoding: 'utf8', createIfMissing: false }]);
  try {
    await db.open();
  } catch (err) {
    const cause = err?.cause?.message || err?.message || String(err);
    throw new MigrationError(
      `LevelDB at ${dir} is locked or unreadable (${cause}) — stop obs-api / container writers, or use --exports-only`,
    );
  }
  let state = null;
  const records = [];
  const skippedKeys = [];
  try {
    for await (const [key, value] of db.iterator()) {
      if (key === 'graph:state') {
        state = JSON.parse(value);
        continue;
      }
      const colon = key.indexOf(':');
      if (colon <= 0 || key.startsWith('graph:')) { skippedKeys.push(key); continue; }
      let parsed;
      try { parsed = JSON.parse(value); } catch { skippedKeys.push(key); continue; }
      records.push({ prefix: key.slice(0, colon), id: key.slice(colon + 1), value: parsed });
    }
  } catch (err) {
    throw new MigrationError(`LevelDB at ${dir} could not be read (${err.message}) — use --exports-only`);
  } finally {
    await db.close().catch(() => undefined);
  }
  return { present: true, state, records, skippedKeys };
}

/** Every JSON export the layout names that parses as a graph. */
export function readJsonSources(layout) {
  const files = [];
  const graphs = [];
  const seen = new Set();
  for (const f of layout.sources()) {
    const file = path.resolve(f);
    if (seen.has(file)) continue;
    seen.add(file);
    let g;
    try { g = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { continue; }
    if (!Array.isArray(g?.nodes)) continue;
    if (!Array.isArray(g.edges)) g.edges = [];
    files.push(file);
    graphs.push(g);
  }
  return { files, graphs };
}

/** The graph the target must hold: LevelDB + exports, merged as hydrate merges. */
export function expectedGraph(state, jsonGraphs, now = Date.now()) {
  const { graph, stats } = mergeGraphs([state, ...jsonGraphs]);
  const kept = pruneTombstones(tombstonesOf(graph), TOMBSTONE_TTL_MS, now);
  graph.attributes = { ...(graph.attributes || {}), kmTombstones: kept };
  return { graph, stats };
}

// ── comparison ───────────────────────────────────────────────────────────────

/** JSON with keys sorted at every level and `undefined` dropped (D-10). */
export function canonicalJson(v) {
  const norm = (x) => {
    if (Array.isArray(x)) return x.map((y) => (y === undefined ? null : norm(y)));
    if (x && typeof x === 'object') {
      const out = {};
      for (const k of Object.keys(x).sort()) if (x[k] !== undefined) out[k] = norm(x[k]);
      return out;
    }
    return x;
  };
  return JSON.stringify(norm(v));
}

function nodeMap(g) {
  return new Map((g.nodes || []).map((n) => [n.key, canonicalJson(n.attributes)]));
}

function edgeMap(g) {
  return new Map((g.edges || []).map((e) => [
    relationKey(e.source, String(e.attributes?.type ?? ''), e.target),
    canonicalJson(e.attributes),
  ]));
}

function tombstoneKeys(g) {
  const t = tombstonesOf(g);
  return new Set([
    ...Object.keys(t.entities).map((k) => `entity ${k}`),
    ...Object.keys(t.relations).map((k) => `relation ${k}`),
  ]);
}

const printable = (key) => key.replace(/\u0000/g, ' -> ');

/**
 * Differences between the expected graph/records and what the target holds.
 * Records are compared per prefix as multisets of canonical values (the
 * RecordStore lists values, not ids).
 */
export function compare(expected, actual, expectedRecords, actualRecords) {
  const out = [];
  const add = (m) => { out.push(m); };
  const diffMaps = (kind, want, have) => {
    for (const [k, v] of want) {
      if (!have.has(k)) add(`${kind} ${printable(k)}: missing in Dolt`);
      else if (have.get(k) !== v) add(`${kind} ${printable(k)}: content differs`);
    }
    for (const k of have.keys()) if (!want.has(k)) add(`${kind} ${printable(k)}: only in Dolt`);
  };
  diffMaps('entity', nodeMap(expected), nodeMap(actual));
  diffMaps('relation', edgeMap(expected), edgeMap(actual));
  const wantT = tombstoneKeys(expected);
  const haveT = tombstoneKeys(actual);
  for (const k of wantT) if (!haveT.has(k)) add(`tombstone ${printable(k)}: missing in Dolt`);
  for (const k of haveT) if (!wantT.has(k)) add(`tombstone ${printable(k)}: only in Dolt`);
  const byPrefix = new Map();
  for (const r of expectedRecords) {
    if (!byPrefix.has(r.prefix)) byPrefix.set(r.prefix, []);
    byPrefix.get(r.prefix).push(canonicalJson(r.value));
  }
  for (const [prefix, want] of byPrefix) {
    const have = (actualRecords.get(prefix) || []).map(canonicalJson);
    if (have.length !== want.length) { add(`records '${prefix}': ${want.length} expected, ${have.length} in Dolt`); continue; }
    const a = [...want].sort();
    const b = [...have].sort();
    if (a.some((v, i) => v !== b[i])) add(`records '${prefix}': values differ`);
  }
  return out;
}

// ── target ───────────────────────────────────────────────────────────────────

/** A layout with no sources whose files are never written: the target store
 *  must neither import the exports itself nor rewrite them. */
function inertLayout() {
  const nowhere = path.join(os.tmpdir(), 'migrate-kb-to-dolt-never-written');
  return {
    bucketOf: () => 'general',
    fileFor: (bucket) => path.join(nowhere, `${bucket}.json`),
    sources: () => [],
    owns: () => false,
    alwaysWrite: [],
  };
}

function location(conn) {
  return `${conn.host}:${conn.port}/${conn.database}`;
}

async function openTarget(spec, conn, { readOnly }) {
  const dolt = readOnly
    ? { ...conn, readOnly: true }
    : { ...conn, createDatabase: true, commitDebounceMs: NO_DEBOUNCED_COMMIT_MS, commitAuthor: `${AUTHOR} <${AUTHOR}@km-core>` };
  const exportDir = spec.exportDir;
  const ontologyDir = spec.ontologyDir;
  const store = new GraphKMStore({ dolt, exportDir, ontologyDir, layout: inertLayout(), debounceMs: 0 });
  try {
    await store.open();
  } catch (err) {
    await store.close().catch(() => undefined);
    throw new MigrationError(`cannot open Dolt database ${location(conn)}: ${err.message}`);
  }
  return store;
}

/** What the target holds, read through a fresh read-only store. */
async function readTarget(spec, conn, prefixes) {
  const store = await openTarget(spec, conn, { readOnly: true });
  try {
    const graph = await store.toSerialized();
    const records = new Map();
    for (const p of prefixes) records.set(p, await store.records.listRecords(p));
    return { graph, records };
  } finally {
    await store.close().catch(() => undefined);
  }
}

// ── one store ────────────────────────────────────────────────────────────────

/**
 * Migrate (or dry-run / verify) one store. `mode` is 'migrate', 'dry-run'
 * or 'verify'. Returns the report entry; `mismatches` non-empty = exit 1.
 */
export async function migrateStore(spec, mode, env = process.env) {
  const conn = doltConnection(spec.database, env);
  log(`${spec.store}: reading sources`);
  const level = await readLevelDb(spec.leveldb);
  const json = readJsonSources(spec.layout);
  const { graph: expected, stats } = expectedGraph(level.state, json.graphs);
  const t = tombstonesOf(expected);
  const prefixes = [...new Set(level.records.map((r) => r.prefix))].sort();
  const report = {
    store: spec.store,
    database: spec.database,
    target: location(conn),
    status: null,
    sources: {
      leveldb: spec.leveldb ? { path: spec.leveldb, present: level.present, graphState: level.state !== null } : null,
      jsonFiles: json.files.length,
    },
    counts: {
      entities: expected.nodes.length,
      relations: expected.edges.length,
      tombstones: Object.keys(t.entities).length + Object.keys(t.relations).length,
      records: level.records.length,
      recordsByPrefix: Object.fromEntries(prefixes.map((p) => [p, level.records.filter((r) => r.prefix === p).length])),
      danglingRelations: stats.dangling,
      skippedLevelDbKeys: level.skippedKeys.length,
    },
    commit: null,
    mismatches: [],
  };
  log(`${spec.store}: ${report.counts.entities} entities, ${report.counts.relations} relations, ` +
    `${report.counts.tombstones} tombstones, ${report.counts.records} records ` +
    `(LevelDB ${!spec.leveldb ? 'skipped' : level.present ? 'read' : 'absent'}, ${json.files.length} JSON file(s))`);

  if (mode === 'dry-run') {
    report.status = 'dry-run';
    return report;
  }

  const check = async () => {
    const actual = await readTarget(spec, conn, prefixes);
    const all = compare(expected, actual.graph, level.records, actual.records);
    return { all, actual };
  };

  if (mode === 'verify') {
    const { all } = await check();
    report.status = all.length === 0 ? 'verified' : 'mismatch';
    report.mismatchCount = all.length;
    report.mismatches = all.slice(0, MAX_MISMATCHES);
    return report;
  }

  const store = await openTarget(spec, conn, { readOnly: false });
  try {
    const before = await check();
    if (before.all.length === 0) {
      report.status = 'already-migrated';
      log(`${spec.store}: ${location(conn)} already holds the sources — nothing written`);
      return report;
    }
    const held = (await store.toSerialized()).nodes.length;
    if (held > 0) {
      throw new MigrationError(
        `${location(conn)} already holds ${held} entities that differ from the sources ` +
          `(${before.all.length} difference(s), first: ${before.all[0]}) — refusing to write over them; ` +
          'pick another --database or drop that one by hand',
      );
    }
    log(`${spec.store}: importing into ${location(conn)}`);
    await store.restore(expected);
    for (const r of level.records) await store.records.putRecord(r.prefix, r.id, r.value);
    const c = await store.commitVersion(`migration: LevelDB + JSON exports → Dolt (${spec.store})`, AUTHOR);
    report.commit = c.committed ? c.commit : null;
  } finally {
    await store.close().catch((err) => log(`${spec.store}: close failed: ${err.message}`));
  }

  const after = await check();
  report.status = after.all.length === 0 ? 'migrated' : 'mismatch';
  report.mismatchCount = after.all.length;
  report.mismatches = after.all.slice(0, MAX_MISMATCHES);
  log(`${spec.store}: ${report.status}${report.commit ? ` (commit ${report.commit})` : ''}`);
  return report;
}

// ── main ─────────────────────────────────────────────────────────────────────

export async function main(argv = process.argv.slice(2), env = process.env) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (err) {
    process.stderr.write(`${err.message}\n\n${HELP}`);
    return 2;
  }
  if (args.help) {
    process.stdout.write(HELP);
    return 0;
  }
  const mode = args.dryRun ? 'dry-run' : args.verify ? 'verify' : 'migrate';
  const stores = [];
  try {
    for (const spec of storeSpecs(args)) stores.push(await migrateStore(spec, mode, env));
  } catch (err) {
    const message = err instanceof MigrationError ? err.message : `unexpected: ${err?.stack || err}`;
    log(`FATAL: ${message}`);
    process.stdout.write(`${JSON.stringify({ ok: false, mode, error: message, stores }, null, 2)}\n`);
    return 2;
  }
  const mismatched = stores.some((s) => s.status === 'mismatch');
  const keptLevelDb = stores.map((s) => s.sources.leveldb).filter((l) => l?.present).map((l) => l.path);
  process.stdout.write(`${JSON.stringify({ ok: !mismatched, mode, stores, keptLevelDb }, null, 2)}\n`);
  if (keptLevelDb.length > 0 && mode === 'migrate') {
    log(`LevelDB kept (not deleted): ${keptLevelDb.join(', ')}`);
  }
  return mismatched ? 1 : 0;
}

if (isMainModule(import.meta.url)) {
  main().then((code) => { process.exitCode = code; });
}
