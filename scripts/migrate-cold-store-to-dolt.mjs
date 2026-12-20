#!/usr/bin/env node
/**
 * One-shot import of the observation/digest history that lived only in the
 * JSON "cold store" into the Dolt knowledge store.
 *
 * WHY: until 2026-12 obs-api pruned Observation/Digest entities older than 7
 * days from the store (ObservationPruner) and kept the history in
 * `<data home>/kb/observation-export/*.json` (plus per-repo slices in each
 * learning checkout). The LevelDB → Dolt migration copied the store, so Dolt
 * got only the 7-day window. The store now keeps the full history (nothing is
 * pruned; progressive hydration keeps launch fast), so the archive moves in.
 *
 * Sources, all read-only:
 *   1. the cold store: `<data home>/kb/observation-export/` and every
 *      `<repo>/.coding/kb/observation-export/` slice (union by id);
 *   2. id history, to give archive rows back the ids they had in the graph:
 *      Dolt's own history (removed rows) and samples of the git history of
 *      the graph exports (`.coding` kb/knowledge-graph/coding.json, the main
 *      repo's .data/knowledge-graph/exports/general.json). The archive keyed
 *      km-core-era observations by graph id WITHOUT their legacy id, while
 *      digests reference observations by legacy id — this is what links
 *      them again.
 *
 * Decisions (see the report for every skipped row):
 *   - Observation/Digest already in the store (by graph or legacy id): kept
 *     as is.
 *   - Observation/Digest with a store tombstone: a deletion 6.9+ days after
 *     creation is the pruner's (the 7-day retention, hourly) → imported; an
 *     earlier one was deliberate (purge, consolidation) → skipped.
 *   - Duplicate archive rows (the SQLite-era v4 copy of an observation the
 *     km-core era re-keyed to v7): the v7 row is kept.
 *   - Insights are NOT imported by default. Insights were never pruned, so an
 *     insight in the archive but not in the store was deleted; the report
 *     lists them for review, and `--include-insights=<file>` (a JSON array of
 *     ids) imports the chosen ones.
 *   - Imported entities get `updatedAt` = now. km-core's merge keeps an
 *     entity whose `updatedAt` is newer than its tombstone, so the pruner's
 *     tombstones (in Dolt and in every repo's JSON export) cannot drop them.
 *   - Edges like the live writers make them: Observation —capturedBy→
 *     ObservationWriter, Digest —derivedFrom→ Observation, Insight
 *     —synthesizedFrom→ Digest (for the store's insights too, whose digests
 *     were pruned and so lost their lineage edges).
 *
 * Usage:
 *   node scripts/migrate-cold-store-to-dolt.mjs              # dry run: plan + report
 *   node scripts/migrate-cold-store-to-dolt.mjs --apply      # import (obs-api must be stopped)
 *
 * Flags:
 *   --apply                 write (snapshot tag `snapshot/pre-cold-store-import-<ts>` first, one commit)
 *   --out=<dir>             report directory (default <data home>/var/migrate-cold-store)
 *   --include-insights=<f>  JSON array of archive insight ids to import
 *   --database=<name>       target database (default knowledge)
 *   --no-git                skip mining the git history for ids
 *   --git-every-days=<n>    sample one export commit per n days (default 2)
 *
 * Idempotent: a second run finds everything present and imports nothing.
 * Exit codes: 0 ok · 1 verification failed · 2 usage / source / connection error.
 */

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { GraphKMStore, DoltPersistence, defaultOntologyDir, relationKey } from '@fwornle/km-core';

import { doltConnection, observationExportDir, varDir } from '../lib/paths/index.mjs';
import { projectKbDirs } from '../lib/kb/layout.mjs';
import { isMainModule } from '../lib/utils/esm-cli.js';

const REPO = path.resolve(import.meta.dirname, '..');
const AUTHOR = 'migrate-cold-store';
const DAY = 86_400_000;
/** A tombstone this long after creation is the 7-day pruner's (hourly). */
export const PRUNER_MIN_AGE_DAYS = 6.9;
const V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const OBS_API_PORT = Number(process.env.OBSERVATIONS_API_PORT || 12436);

class MigrationError extends Error {}

const log = (m) => process.stderr.write(`[migrate-cold-store] ${m}\n`);

// ── args ─────────────────────────────────────────────────────────────────────

export function parseArgs(argv) {
  const a = { apply: false, out: null, includeInsights: null, database: 'knowledge', git: true, gitEveryDays: 2 };
  for (const arg of argv) {
    const [k, v] = arg.split(/=(.*)/s);
    switch (k) {
      case '--apply': a.apply = true; break;
      case '--out': a.out = v; break;
      case '--include-insights': a.includeInsights = v; break;
      case '--database': a.database = v; break;
      case '--no-git': a.git = false; break;
      case '--git-every-days': a.gitEveryDays = Math.max(0.01, Number(v) || 2); break;
      case '--help': case '-h': a.help = true; break;
      default: throw new MigrationError(`unknown flag ${arg}`);
    }
  }
  return a;
}

// ── ids ──────────────────────────────────────────────────────────────────────

/**
 * A UUIDv7 that is a pure function of (createdAt, seed): the timestamp field
 * is `createdAt` (so ids keep time order), the random bits come from a hash
 * of the seed (the row's legacy id), so a re-run mints the same id.
 */
export function deterministicV7(createdAt, seed) {
  const ms = Math.max(0, Date.parse(createdAt) || 0);
  const ts = ms.toString(16).padStart(12, '0').slice(-12);
  const h = crypto.createHash('sha256').update(String(seed)).digest('hex');
  const variant = ((parseInt(h[3], 16) & 0x3) | 0x8).toString(16);
  return `${ts.slice(0, 8)}-${ts.slice(8, 12)}-7${h.slice(0, 3)}-${variant}${h.slice(4, 7)}-${h.slice(7, 19)}`;
}

export const isV7 = (id) => typeof id === 'string' && V7.test(id);

// ── sources ──────────────────────────────────────────────────────────────────

function readJsonArray(file) {
  try {
    const v = JSON.parse(fs.readFileSync(file, 'utf-8'));
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

/** Union of every cold-store directory, by id (first directory wins). */
export function readColdSources(dirs) {
  const out = { observations: new Map(), digests: new Map(), insights: new Map(), files: [] };
  for (const dir of dirs) {
    for (const kind of ['observations', 'digests', 'insights']) {
      const file = path.join(dir, `${kind}.json`);
      const rows = readJsonArray(file);
      if (rows.length) out.files.push({ file, rows: rows.length });
      for (const r of rows) {
        if (!r || typeof r.id !== 'string') continue;
        const prev = out[kind].get(r.id);
        // A digest copy that still has its refs beats one that lost them.
        if (!prev || (kind === 'digests' && refsOf(prev).length === 0 && refsOf(r).length > 0)) out[kind].set(r.id, r);
      }
    }
  }
  return out;
}

/** A cold digest's observation refs: the nested original if present (the
 *  old exporter stripped the top-level copy), else the top-level one. */
export function refsOf(d) {
  const nested = d?.metadata?.observation_ids;
  if (Array.isArray(nested) && nested.length > 0) return nested;
  return Array.isArray(d?.observationIds) ? d.observationIds : [];
}

/**
 * What the graph's history says about ids: observation graph id → legacy id,
 * digest legacy id → graph id, digest legacy id → its observation refs.
 */
export function emptyIdHistory() {
  return { obsLegacyOf: new Map(), digestGraphOf: new Map(), digestRefsOf: new Map() };
}

/** Fold one serialized graph (an old export) into `h`. */
export function foldGraphIds(h, graph) {
  for (const n of graph?.nodes ?? []) {
    const a = n.attributes ?? {};
    const cls = a.ontologyClass === 'Observation' || a.entityType === 'Observation' ? 'Observation'
      : a.ontologyClass === 'Digest' || a.entityType === 'Digest' ? 'Digest' : null;
    const legacy = a.legacyId?.id;
    if (!cls || typeof legacy !== 'string' || !legacy) continue;
    if (cls === 'Observation') {
      if (!h.obsLegacyOf.has(n.key)) h.obsLegacyOf.set(n.key, legacy);
    } else {
      if (!h.digestGraphOf.has(legacy)) h.digestGraphOf.set(legacy, n.key);
      const refs = a.metadata?.observation_ids;
      if (Array.isArray(refs) && refs.length && !h.digestRefsOf.has(legacy)) h.digestRefsOf.set(legacy, refs);
    }
  }
}

/** Sample the git history of `file` in `repo`: one commit per `everyDays`. */
function mineGitHistory(h, repo, file, everyDays) {
  let lines;
  try {
    lines = execFileSync('git', ['-C', repo, 'log', '--format=%H %ct', '--', file], { encoding: 'utf-8', maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'ignore'] })
      .trim().split('\n').filter(Boolean);
  } catch {
    return 0;
  }
  let lastTaken = Infinity;
  let taken = 0;
  for (const line of lines) { // newest first
    const [sha, ct] = line.split(' ');
    const t = Number(ct) * 1000;
    if (lastTaken - t < everyDays * DAY) continue;
    lastTaken = t;
    try {
      const text = execFileSync('git', ['-C', repo, 'show', `${sha}:${file}`], {
        encoding: 'utf-8', maxBuffer: 512 << 20, stdio: ['ignore', 'pipe', 'ignore'],
      });
      foldGraphIds(h, JSON.parse(text));
      taken++;
    } catch {
      // not JSON at that commit (a symlink, a conflict) — skip
    }
  }
  return taken;
}

// ── the plan (pure) ──────────────────────────────────────────────────────────

/**
 * @param {object} p
 * @param {ReturnType<typeof readColdSources>} p.cold
 * @param {{ entities: Array<{id,legacy,cls,createdAt,refs?,digestIds?}>, tombstones: Map<string,string>,
 *           relations: Set<string>, anchorId: string|null }} p.live
 * @param {ReturnType<typeof emptyIdHistory>} p.history
 * @param {Set<string>} [p.includeInsights]
 * @param {string} p.now - ISO; imported rows' updatedAt
 * @param {string} p.runId
 */
export function planImport({ cold, live, history, includeInsights = new Set(), now, runId }) {
  const prov = { provider: AUTHOR, model: 'observation-export', runId, timestamp: now };
  const report = {
    observations: { archive: cold.observations.size, present: 0, imported: 0, deliberatelyDeleted: [], duplicates: 0 },
    digests: { archive: cold.digests.size, present: 0, imported: 0, deliberatelyDeleted: [], duplicates: 0, refsRecovered: 0, refsUnresolved: 0 },
    insights: { archive: cold.insights.size, present: 0, imported: 0, notImported: [] },
    edges: { capturedBy: 0, derivedFrom: 0, synthesizedFrom: 0 },
    insightDigestRefsUnresolved: [],
  };

  // Indexes of what the store has.
  const liveIds = new Set();
  const liveLegacy = new Set();
  const obsIndex = new Map(); // id or legacy → graph id
  const digestIndex = new Map();
  for (const e of live.entities) {
    liveIds.add(e.id);
    if (e.legacy) liveLegacy.add(e.legacy);
    if (e.cls === 'Observation') { obsIndex.set(e.id, e.id); if (e.legacy) obsIndex.set(e.legacy, e.id); }
    if (e.cls === 'Digest') { digestIndex.set(e.id, e.id); if (e.legacy) digestIndex.set(e.legacy, e.id); }
  }
  const present = (id, legacy) => liveIds.has(id) || liveLegacy.has(id) || (legacy && (liveIds.has(legacy) || liveLegacy.has(legacy)));
  const deliberate = (id, createdAt) => {
    const at = live.tombstones.get(id);
    if (!at) return false;
    return Date.parse(at) - Date.parse(createdAt) < PRUNER_MIN_AGE_DAYS * DAY;
  };
  const graphIdOfLegacyObs = new Map([...history.obsLegacyOf].map(([g, l]) => [l, g]));

  const nodes = [];
  const edges = [];
  const edgeSeen = new Set(live.relations);
  const addEdge = (from, type, to) => {
    const k = relationKey(from, type, to);
    if (edgeSeen.has(k)) return false;
    edgeSeen.add(k);
    edges.push({ key: k, source: from, target: to, attributes: { from, to, type, createdAt: now, metadata: { source: AUTHOR, addedAt: now } } });
    report.edges[type] = (report.edges[type] ?? 0) + 1;
    return true;
  };

  // ── observations ──
  // v7 rows first, so a v4 copy of the same observation is the one skipped.
  const coldObs = [...cold.observations.values()].sort((a, b) => Number(isV7(b.id)) - Number(isV7(a.id)));
  const contentSeen = new Set();
  const importedObs = [];
  for (const r of coldObs) {
    const createdAt = typeof r.createdAt === 'string' ? r.createdAt : null;
    if (!createdAt) continue;
    const legacy = isV7(r.id) ? history.obsLegacyOf.get(r.id) ?? null : r.id;
    const id = isV7(r.id) ? r.id : graphIdOfLegacyObs.get(r.id) ?? deterministicV7(createdAt, r.id);
    const contentKey = `${createdAt}|${String(r.summary ?? '').slice(0, 200)}`;
    if (present(id, legacy)) { report.observations.present++; contentSeen.add(contentKey); continue; }
    if (contentSeen.has(contentKey) || obsIndex.has(id) || (legacy && obsIndex.has(legacy))) { report.observations.duplicates++; continue; }
    if (deliberate(id, createdAt)) { report.observations.deliberatelyDeleted.push({ id, createdAt, summary: String(r.summary ?? '').slice(0, 120) }); continue; }
    contentSeen.add(contentKey);
    const summary = typeof r.summary === 'string' ? r.summary : '';
    const entity = {
      id,
      name: summary.slice(0, 80) || '(no summary)',
      entityType: 'Observation',
      ontologyClass: 'Observation',
      layer: 'evidence',
      description: summary,
      metadata: {
        agent: r.agent ?? 'unknown',
        project: r.project ?? null,
        quality: r.quality ?? 'normal',
        source: r.source ?? null,
        kind: r.kind ?? null,
        runtime: r.runtime ?? null,
        digestedAt: r.digestedAt ?? null,
        llmModel: r.llm?.model ?? null,
        llmProvider: r.llm?.provider ?? null,
        modifiedFiles: Array.isArray(r.modifiedFiles) ? r.modifiedFiles : null,
        summary,
        createdAt,
        importedFrom: 'observation-export',
      },
      ...(legacy ? { legacyId: { system: 'A', id: legacy } } : {}),
      createdAt,
      updatedAt: now,
      validFrom: createdAt,
      createdBy: prov,
    };
    nodes.push({ key: id, attributes: entity });
    importedObs.push(entity);
    obsIndex.set(id, id);
    if (legacy) obsIndex.set(legacy, id);
    report.observations.imported++;
  }
  if (live.anchorId) for (const o of importedObs) addEdge(o.id, 'capturedBy', live.anchorId);

  // ── digests ──
  const themeSeen = new Set();
  for (const r of [...cold.digests.values()].sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))) {
    const createdAt = typeof r.createdAt === 'string' && r.createdAt ? r.createdAt : (r.date ? `${r.date}T00:00:00.000Z` : null);
    if (!createdAt) continue;
    const legacy = r.id;
    const id = history.digestGraphOf.get(legacy) ?? (isV7(legacy) ? legacy : deterministicV7(createdAt, legacy));
    const themeKey = `${r.date}|${r.theme}|${r.project}`;
    // A digest the store has still claims its theme: its archive twin is a
    // duplicate on a re-run too (idempotency).
    if (present(id, legacy)) { report.digests.present++; themeSeen.add(themeKey); continue; }
    if (themeSeen.has(themeKey)) { report.digests.duplicates++; continue; }
    if (deliberate(id, createdAt)) { report.digests.deliberatelyDeleted.push({ id: legacy, date: r.date, theme: r.theme }); continue; }
    themeSeen.add(themeKey);
    let refs = refsOf(r);
    if (refs.length === 0 && history.digestRefsOf.has(legacy)) { refs = history.digestRefsOf.get(legacy); report.digests.refsRecovered++; }
    const m = r.metadata && typeof r.metadata === 'object' ? r.metadata : {};
    const summary = typeof r.summary === 'string' ? r.summary : '';
    nodes.push({
      key: id,
      attributes: {
        id,
        name: (r.theme || summary).slice(0, 80) || '(no theme)',
        entityType: 'Digest',
        ontologyClass: 'Digest',
        layer: 'pattern',
        description: summary,
        metadata: {
          ...m,
          date: r.date,
          theme: r.theme,
          summary,
          observation_ids: refs,
          agents: Array.isArray(r.agents) ? r.agents : [],
          files_touched: Array.isArray(r.filesTouched) ? r.filesTouched : [],
          project: r.project ?? m.project ?? null,
          quality: r.quality ?? 'normal',
          createdAt,
          importedFrom: 'observation-export',
        },
        legacyId: { system: 'A', id: legacy },
        createdAt,
        updatedAt: now,
        validFrom: createdAt,
        createdBy: prov,
      },
    });
    digestIndex.set(id, id);
    digestIndex.set(legacy, id);
    report.digests.imported++;
    for (const ref of refs) {
      const to = obsIndex.get(ref);
      if (to) addEdge(id, 'derivedFrom', to);
      else report.digests.refsUnresolved++;
    }
  }

  // ── insights ──
  const insightsToLink = [];
  for (const e of live.entities) if (e.cls === 'Insight') insightsToLink.push({ id: e.id, digestIds: e.digestIds ?? [] });
  for (const r of cold.insights.values()) {
    if (present(r.id, null)) { report.insights.present++; continue; }
    if (!includeInsights.has(r.id)) {
      report.insights.notImported.push({
        id: r.id, topic: r.topic, project: r.project, lastUpdated: r.lastUpdated,
        tombstoned: live.tombstones.has(r.id),
      });
      continue;
    }
    const createdAt = r.createdAt || r.lastUpdated || now;
    const m = r.metadata && typeof r.metadata === 'object' ? r.metadata : {};
    nodes.push({
      key: r.id,
      attributes: {
        id: r.id,
        name: String(r.topic || r.summary || '').slice(0, 80) || '(no topic)',
        entityType: 'Insight',
        ontologyClass: 'Insight',
        layer: 'pattern',
        description: r.summary ?? '',
        metadata: { ...m, topic: r.topic, summary: r.summary, confidence: r.confidence, digest_ids: r.digestIds ?? [], project: r.project ?? m.project ?? null, importedFrom: 'observation-export' },
        createdAt,
        updatedAt: now,
        validFrom: createdAt,
        createdBy: prov,
      },
    });
    insightsToLink.push({ id: r.id, digestIds: r.digestIds ?? [] });
    report.insights.imported++;
  }
  for (const ins of insightsToLink) {
    for (const d of ins.digestIds) {
      const to = digestIndex.get(d);
      if (to) addEdge(ins.id, 'synthesizedFrom', to);
      else report.insightDigestRefsUnresolved.push({ insight: ins.id, digest: d });
    }
  }

  return { nodes, edges, report };
}

// ── live store (SQL, read-only) ──────────────────────────────────────────────

async function readLive(dolt) {
  const rows = await dolt.query(
    `SELECT id, ontology_class, entity_type, created_at,
            JSON_UNQUOTE(JSON_EXTRACT(legacy_id, '$.id')) AS legacy,
            JSON_EXTRACT(metadata, '$.digest_ids') AS digest_ids
       FROM entities`,
  );
  const asArray = (v) => {
    if (Array.isArray(v)) return v;
    if (typeof v === 'string') { try { const p = JSON.parse(v); return Array.isArray(p) ? p : []; } catch { return []; } }
    return [];
  };
  const entities = rows.map((r) => ({
    id: String(r.id),
    legacy: r.legacy && r.legacy !== 'null' ? String(r.legacy) : null,
    cls: r.ontology_class === 'Observation' || r.entity_type === 'Observation' ? 'Observation'
      : r.ontology_class === 'Digest' || r.entity_type === 'Digest' ? 'Digest'
        : r.ontology_class === 'Insight' || r.entity_type === 'Insight' ? 'Insight' : String(r.ontology_class ?? r.entity_type ?? ''),
    createdAt: r.created_at,
    digestIds: asArray(r.digest_ids),
  }));
  const tombstones = new Map((await dolt.query(`SELECT \`key\` AS k, at FROM tombstones WHERE kind = 'entity'`)).map((r) => [String(r.k), String(r.at)]));
  const relations = new Set((await dolt.query(
    `SELECT from_id, type, to_id FROM relations WHERE type IN ('capturedBy', 'derivedFrom', 'synthesizedFrom')`,
  )).map((r) => relationKey(String(r.from_id), String(r.type), String(r.to_id))));
  const anchor = await dolt.query(`SELECT id FROM entities WHERE name = 'ObservationWriter' AND entity_type = 'SubComponent' LIMIT 1`);
  return { entities, tombstones, relations, anchorId: anchor[0] ? String(anchor[0].id) : null };
}

/** Removed Observation/Digest rows in Dolt's history: more id history. */
async function readDoltHistory(dolt, h) {
  const rows = await dolt.query(
    `SELECT from_id, from_ontology_class AS cls, JSON_UNQUOTE(JSON_EXTRACT(from_legacy_id, '$.id')) AS legacy,
            JSON_EXTRACT(from_metadata, '$.observation_ids') AS refs
       FROM dolt_diff_entities
      WHERE diff_type = 'removed' AND from_ontology_class IN ('Observation', 'Digest')`,
  );
  for (const r of rows) {
    const refs = typeof r.refs === 'string' ? (() => { try { return JSON.parse(r.refs); } catch { return null; } })() : r.refs;
    foldGraphIds(h, { nodes: [{ key: String(r.from_id), attributes: { ontologyClass: r.cls, legacyId: r.legacy ? { id: String(r.legacy) } : undefined, metadata: { observation_ids: Array.isArray(refs) ? refs : undefined } } }] });
  }
  return rows.length;
}

async function obsApiListening() {
  try {
    const res = await fetch(`http://127.0.0.1:${OBS_API_PORT}/health`, { signal: AbortSignal.timeout(1500) });
    return res.ok || res.status > 0;
  } catch {
    return false;
  }
}

// ── main ─────────────────────────────────────────────────────────────────────

export async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (args.help) {
    process.stdout.write(fs.readFileSync(new URL(import.meta.url), 'utf-8').split('\n').slice(1, 60).join('\n') + '\n');
    return 0;
  }
  const conn = doltConnection(args.database);
  const outDir = args.out ? path.resolve(args.out) : path.join(varDir(), 'migrate-cold-store');
  fs.mkdirSync(outDir, { recursive: true });

  // Sources.
  const dirs = [observationExportDir()];
  for (const d of projectKbDirs({ codingRoot: REPO }).values()) dirs.push(path.join(d.kbDir, 'observation-export'));
  const cold = readColdSources(dirs);
  log(`archive: ${cold.observations.size} observations, ${cold.digests.size} digests, ${cold.insights.size} insights from ${cold.files.length} file(s)`);

  const reader = new DoltPersistence({ ...conn, readOnly: true }, outDir);
  let live;
  const history = emptyIdHistory();
  try {
    live = await readLive(reader);
    const removed = await readDoltHistory(reader, history);
    log(`store: ${live.entities.length} entities, ${live.tombstones.size} entity tombstones, anchor ${live.anchorId ?? 'MISSING'}; ${removed} removed history rows in Dolt`);
  } catch (err) {
    throw new MigrationError(`cannot read ${conn.host}:${conn.port}/${conn.database}: ${err.message}`);
  } finally {
    await reader.close().catch(() => undefined);
  }
  if (args.git) {
    const a = mineGitHistory(history, path.join(REPO, '.coding'), 'kb/knowledge-graph/coding.json', args.gitEveryDays);
    const b = mineGitHistory(history, REPO, '.data/knowledge-graph/exports/general.json', 0.01);
    const c = mineGitHistory(history, REPO, '.data/knowledge-graph/exports/coding.json', 0.01);
    log(`git id history: ${a + b + c} export snapshot(s) → ${history.obsLegacyOf.size} observation ids, ${history.digestGraphOf.size} digest ids`);
  }

  const includeInsights = new Set(args.includeInsights ? JSON.parse(fs.readFileSync(args.includeInsights, 'utf-8')) : []);
  const now = new Date().toISOString();
  const runId = `a-mig-${Date.now()}`;
  const plan = planImport({ cold, live, history, includeInsights, now, runId });
  const r = plan.report;

  const summary = {
    mode: args.apply ? 'apply' : 'dry-run',
    database: `${conn.host}:${conn.port}/${conn.database}`,
    observations: { ...r.observations, deliberatelyDeleted: r.observations.deliberatelyDeleted.length },
    digests: { ...r.digests, deliberatelyDeleted: r.digests.deliberatelyDeleted.length },
    insights: { ...r.insights, notImported: r.insights.notImported.length },
    edges: r.edges,
    insightDigestRefsUnresolved: r.insightDigestRefsUnresolved.length,
    reportDir: outDir,
  };
  fs.writeFileSync(path.join(outDir, 'summary.json'), JSON.stringify(summary, null, 2));
  fs.writeFileSync(path.join(outDir, 'insights-not-imported.json'), JSON.stringify(r.insights.notImported, null, 2));
  fs.writeFileSync(path.join(outDir, 'deliberately-deleted.json'), JSON.stringify({ observations: r.observations.deliberatelyDeleted, digests: r.digests.deliberatelyDeleted }, null, 2));
  fs.writeFileSync(path.join(outDir, 'insight-digest-refs-unresolved.json'), JSON.stringify(r.insightDigestRefsUnresolved, null, 2));

  if (!args.apply || plan.nodes.length + plan.edges.length === 0) {
    process.stdout.write(JSON.stringify(summary, null, 2) + '\n');
    return 0;
  }

  if (await obsApiListening()) {
    throw new MigrationError(`obs-api answers on :${OBS_API_PORT} — stop it first (launchctl bootout), it holds the store in memory`);
  }

  // Write through a store whose layout reads and writes no JSON: obs-api
  // merges and exports on its next start.
  const nowhere = path.join(outDir, 'never-written');
  const store = new GraphKMStore({
    dolt: { ...conn, commitDebounceMs: 86_400_000, commitAuthor: `${AUTHOR} <${AUTHOR}@km-core>` },
    exportDir: outDir,
    ontologyDir: defaultOntologyDir(),
    layout: { bucketOf: () => 'general', fileFor: (b) => path.join(nowhere, `${b}.json`), sources: () => [], owns: () => false, alwaysWrite: [] },
    debounceMs: 86_400_000,
  });
  try {
    await store.open();
    // A snapshot tag (SNAPSHOT_ID_REGEX), so it is listed and restorable
    // like any other snapshot.
    const tag = `snapshot/pre-cold-store-import-${now.slice(0, 19).replace(/:/g, '-')}Z`;
    await store.createSnapshotTag(tag, 'before importing the observation-export archive');
    log(`tagged ${tag}`);
    await store.restore({ attributes: {}, options: { type: 'directed', multi: true, allowSelfLoops: true }, nodes: plan.nodes, edges: plan.edges });
    const c = await store.commitVersion(
      `migration: observation-export archive → Dolt (${r.observations.imported} observations, ${r.digests.imported} digests, ` +
        `${r.insights.imported} insights, ${plan.edges.length} edges)`,
      AUTHOR,
    );
    summary.commit = c.commit ?? null;
    summary.tag = tag;
  } finally {
    await store.close().catch(() => undefined);
  }

  // Verify with a fresh read-only reader: every planned id and edge is there.
  const check = new DoltPersistence({ ...conn, readOnly: true }, outDir);
  try {
    const ids = new Set((await check.query('SELECT id FROM entities')).map((x) => String(x.id)));
    const rels = new Set((await check.query('SELECT from_id, type, to_id FROM relations')).map((x) => relationKey(String(x.from_id), String(x.type), String(x.to_id))));
    const missingNodes = plan.nodes.filter((n) => !ids.has(n.key)).map((n) => n.key);
    const missingEdges = plan.edges.filter((e) => !rels.has(e.key)).map((e) => e.key);
    summary.verify = { missingNodes: missingNodes.length, missingEdges: missingEdges.length };
    fs.writeFileSync(path.join(outDir, 'summary.json'), JSON.stringify(summary, null, 2));
    process.stdout.write(JSON.stringify(summary, null, 2) + '\n');
    return missingNodes.length + missingEdges.length === 0 ? 0 : 1;
  } finally {
    await check.close().catch(() => undefined);
  }
}

if (isMainModule(import.meta.url)) {
  main().then((code) => process.exit(code), (err) => {
    log(err instanceof MigrationError ? err.message : (err.stack || err.message));
    process.exit(2);
  });
}
