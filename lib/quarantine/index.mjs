// lib/quarantine/index.mjs — retired data: moved out of the way, watched, then deleted.
//
// Old stores and one-off output used to stay where they were, next to live data,
// because nobody could say whether something still read them. Quarantine answers
// that by experiment: the data moves to ~/.coding/quarantine/<id>/ and a DECOY
// stays at the old path.
//
//   write   the decoy is read-only, so a write fails at once; a decoy that was
//           replaced or changed is reported
//   read    the decoy's files carry an access time older than their modification
//           time, and reading one moves it (macOS and Linux relatime skip the update
//           when it is not older). Checked with stat alone, which does not count.
//
// Security scanners open every new file once, milliseconds after it appears, and a
// file whose write was just refused. The first is waited out (`settle`); the second
// makes a refused write show up as a hit, which is what we want.
//
// Only FILE access times count. Listing a folder moves the folder's own, and
// Spotlight, `git status` and `du` do that all day. So a decoy folder carries the
// names a program would open (`bait`) besides its marker.
//
// Checking whether a path exists leaves no trace; tests/quarantine/ covers that
// side by keeping these paths out of the source.
//
// Nothing here deletes data. scripts/quarantine.mjs is the command, and the health
// coordinator publishes `status()` as databases.quarantine_untouched.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const dataHome = require('../paths/data-home.cjs');
const scope = require('../scope/resolve.cjs');

export const MARKER = 'QUARANTINED.json';
const OLD_MS = 3 * 24 * 3600 * 1000;
const DAY_S = 24 * 3600;
// Changing a decoy makes the machine's own file scanner read it, up to a second later.
const ARM_GRACE_MS = 60_000;
// Reads of this many decoys, none further than the gap from the next, are one pass over
// the folder (a recursive search, a virus scan), not a program using a retired item.
const SCAN_MIN = 3;
const SCAN_GAP_MS = 30_000;
const KEEP_HITS = 20;
const SETTLE_MS = Number(process.env.QUARANTINE_SETTLE_MS) || 2000;

/**
 * What is retired. `base`: 'repo' = the coding checkout, 'data' = the data home.
 * `path` may end in a `*` glob on its last segment (files only). `searched`: it lies in
 * a folder in daily use, where any search opens it, so only a write counts.
 */
export const CATALOGUE = Object.freeze([
  { id: 'health-verification-history', base: 'repo', path: '.health/verification-history', why: 'reports of the file-based health verifier, last written 2026-05-07' },
  { id: 'ukb-trace-reports', base: 'repo', path: '.data/ukb-trace-reports', why: 'traces of UKB runs up to 2026-03' },
  { id: 'workflow-configs', base: 'repo', path: '.data/workflow-configs', why: 'per-run configs up to 2026-05' },
  { id: 'knowledge-graph-stores', base: 'repo', path: '.data/knowledge-graph', bait: ['exports/general.json'], why: 'graph stores and exports from before the data home and Dolt' },
  { id: 'knowledge-graph-backup', base: 'repo', path: '.data/knowledge-graph.legacy-pre-42.2.bak', why: 'backup of the graph store before phase 42.2' },
  { id: 'knowledge-graph-backup-older', base: 'repo', path: '.data/knowledge-graph.legacy-pre-42.2.bak.old', why: 'older backup of the same store' },
  { id: 'exports', base: 'repo', path: '.data/exports', bait: ['coding.json'], why: 'export frozen since 2026-05-24' },
  { id: 'repo-backups', base: 'repo', path: '.data/backups', why: 'one-off backups up to 2026-09' },
  { id: 'health-verifier-files', base: 'repo', path: '.health/verif*.json', why: 'status files of the same verifier, last written 2026-05-07' },
  { id: 'observations-db', base: 'repo', path: '.observations/observations.db', why: 'SQLite observations store, replaced in phase 44' },
  { id: 'observations-db-archive', base: 'repo', path: '.observations/observations.db.archived.*', why: 'its archived copy' },
  { id: 'observations-token-usage', base: 'repo', path: '.observations/token-usage.db*', why: '991 calls of semantic-analysis, 2026-09-08 to 10-01; in the live token database since 2027-01-01' },
  { id: 'agent-cache', base: 'repo', path: '.cache/agent-cache', why: 'output of AgentAgnosticCache, which nothing used; removed 2027-01-01' },
  { id: 'cache-tests', base: 'repo', path: '.cache/test-levelgraph-poc', why: 'output of an old experiment' },
  { id: 'cache-test-export', base: 'repo', path: '.cache/test-export.json', why: 'the same' },
  { id: 'claude-resume', base: 'repo', path: '.claude-resume', why: 'notes of one documentation update, 2026-04; also in the git history' },
  { id: 'spec-workflow', base: 'repo', path: '.spec-workflow', bait: ['config.toml', 'session.json'], why: 'output of the spec-workflow MCP server, no longer used; also in the git history' },
  { id: 'ruff-cache', base: 'repo', path: '.ruff_cache', why: 'cache of one lint run, 2026-04' },
  { id: 'lsl-config', base: 'repo', path: '.lsl/config.json', why: 'written by a deploy script that is gone; also in the git history' },
  { id: 'etm-coding-log', base: 'repo', path: '.data/etm-coding.log', why: 'log up to 2026-05' },
  { id: 'etm-rapid-automations-log', base: 'repo', path: '.data/etm-rapid-automations.log', why: 'log up to 2026-05' },
  { id: 'smoke-run-log', base: 'repo', path: '.data/78-05-smoke-run.log', why: 'one smoke run, 2026-07' },
  { id: 'insight-mentions-summary', base: 'repo', path: '.data/backfill-insight-mentions-2026-08-29*', why: 'summary of one backfill run' },
  { id: 'insight-consolidation-plan', base: 'repo', path: '.data/insight-consolidation-plan.md', why: 'plan of a finished one-off' },
  { id: 'knowledge-audit-report', base: 'repo', path: '.data/knowledge-audit-report.md', why: 'finished one-off report' },
  { id: 'insight-truthfulness-audit', base: 'repo', path: '.data/llm-proxy-insight-truthfulness-audit.md', why: 'finished one-off report' },
  { id: 'workflow-logs', base: 'repo', path: '.data/workflow-logs', why: 'logs of the separate workflow runner, removed 2026-09' },
  { id: 'workflow-exit-log', base: 'repo', path: '.data/workflow-exit.log', why: 'its exit log' },
  { id: 'batch-debug', base: 'repo', path: '.data/batch-debug.json', why: 'written by the batch pipeline, removed 2026-12-24' },
  { id: 'ontology-suggestions', base: 'repo', path: '.data/ontologies', bait: ['upper.json', 'coding-ontology.json'], why: 'class suggestions nothing read, 2026-03; the ontologies are in config/' },
  { id: 'repo-llm-proxy', base: 'repo', path: '.data/llm-proxy', bait: ['token-usage.db', 'model-availability.json', 'llm-settings.json'], why: 'strays of tools that did not know the data home' },
  { id: 'empty-token-usage', base: 'repo', path: '.data/token-usage.db', why: 'an empty database created by a wrong path' },
  { id: 'empty-token-usage-older', base: 'repo', path: '.data/token_usage.db', why: 'the same, other spelling' },
  { id: 'browser-profiles', base: 'repo', path: '.browser-profiles', why: 'profile of a billing scraper that is gone' },
  { id: 'playwright-mcp', base: 'repo', path: '.playwright-mcp', why: 'output of the Playwright MCP server, replaced by gsd-browser' },
  { id: 'migration-backups', base: 'data', path: 'var/backups', why: 'backups from the tenancy migration, 2026-10-03' },
  { id: 'migration-tarballs', base: 'data', path: 'var/*-backup-2026-10-06.tar.gz', why: 'transcript folders archived on 2026-10-06' },
  { id: 'digest-refs-sweeper-log', base: 'data', path: 'var/logs/digest-refs-sweeper.log', searched: true, why: 'log of a daemon retired on 2026-12-30' },
  { id: 'export-before-redaction', base: 'data', path: 'kb/knowledge-graph/exports/general.json.bak-redact-*', why: 'export before a redaction pass, 2026-12-11' },
]);

/** Folders of the checkout that hold nothing but decoys now: a new entry is a program that still writes there. */
export const EMPTIED = Object.freeze(['.data', '.health', '.observations', '.cache']);

const fail = (m) => { throw new Error(m); };
const lstat = (p) => { try { return fs.lstatSync(p); } catch (e) { if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null; throw e; } };

export function quarantineRoot(opts = {}) {
  return opts.quarantineRoot || path.join(opts.home || scope.codingHome(opts) || os.homedir(), '.coding', 'quarantine');
}

/** The existing paths an entry names. */
export function originals(entry, opts = {}) {
  const base = entry.base === 'data' ? (opts.dataHome || dataHome.dataHome(opts)) : (opts.repoRoot || fail('quarantine: repoRoot is required'));
  const full = path.join(base, entry.path);
  if (!full.includes('*')) return lstat(full) ? [full] : [];
  const dir = path.dirname(full);
  const re = new RegExp(`^${path.basename(full).split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`);
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return []; }
  return names.filter((n) => re.test(n)).sort().map((n) => path.join(dir, n));
}

function measure(p) {
  const st = fs.lstatSync(p);
  if (!st.isDirectory()) return { files: 1, bytes: st.size, newest: st.mtimeMs };
  return fs.readdirSync(p).map((n) => measure(path.join(p, n)))
    .reduce((a, b) => ({ files: a.files + b.files, bytes: a.bytes + b.bytes, newest: Math.max(a.newest, b.newest) }), { files: 0, bytes: 0, newest: 0 });
}

/** Whether this file system shows a read in a file's access time. */
export function readsVisible(dir) {
  const probe = path.join(dir, `.atime-probe-${process.pid}`);
  try {
    fs.writeFileSync(probe, 'x');
    const old = (Date.now() - OLD_MS) / 1000;
    fs.utimesSync(probe, old, old + DAY_S);
    fs.readFileSync(probe);
    return fs.statSync(probe).atimeMs > old * 1000 + 1000;
  } catch { return false; } finally { fs.rmSync(probe, { force: true }); }
}

// ── decoys ───────────────────────────────────────────────────────────────────

function decoyFiles(original, entry, isDir) {
  return isDir ? [MARKER, ...(entry.bait || [])].map((n) => path.join(original, n)) : [original];
}

function arm(rec) {
  const old = (Date.now() - OLD_MS) / 1000;
  for (const f of rec.decoy.files) { fs.chmodSync(f, 0o444); fs.utimesSync(f, old, old + DAY_S); }
  for (const d of rec.decoy.dirs) fs.chmodSync(d, 0o555);
  rec.decoy.atime = old * 1000;
  rec.decoy.mtime = (old + DAY_S) * 1000;
  // Taken last: creating the files moved the folders' own times.
  rec.decoy.dirMtimes = rec.decoy.dirs.map((d) => fs.statSync(d).mtimeMs);
  rec.armedAt = new Date().toISOString();
}

const opened = (rec) => rec.decoy.files.some((f) => fs.lstatSync(f).atimeMs > rec.decoy.atime + 1000);

/** Arm again until nothing has opened the new decoys for two seconds (scans were seen up to one second late). */
function settle(rec) {
  for (let i = 0; i < 6; i++) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, SETTLE_MS);
    if (!opened(rec)) return;
    arm(rec);
  }
}

function plant(rec, entry) {
  const note = `${JSON.stringify({ quarantined: true, id: rec.id, movedTo: rec.stored, movedAt: rec.movedAt, why: rec.why, hint: 'node scripts/quarantine.mjs status' }, null, 2)}\n`;
  const files = decoyFiles(rec.original, entry, rec.isDir);
  for (const f of files) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, note, { flag: 'wx' }); }
  const dirs = rec.isDir ? [...new Set([...files.map((f) => path.dirname(f)), rec.original])].sort((a, b) => b.length - a.length) : [];
  rec.decoy = { files, dirs };
  arm(rec);
  settle(rec);
}

function uproot(rec) {
  for (const d of [...rec.decoy.dirs].reverse()) if (lstat(d)?.isDirectory()) fs.chmodSync(d, 0o755);
  for (const f of rec.decoy.files) fs.rmSync(f, { force: true });
  // rmdir, never recursive: anything a program put there stays and stops the restore.
  for (const d of rec.decoy.dirs) if (lstat(d)) fs.rmdirSync(d);
}

// ── records ──────────────────────────────────────────────────────────────────

const recordFile = (root, key) => path.join(root, key, 'record.json');
function writeRecord(root, rec) {
  const file = recordFile(root, rec.key);
  fs.writeFileSync(`${file}.tmp`, `${JSON.stringify(rec, null, 2)}\n`);
  fs.renameSync(`${file}.tmp`, file);
}

export function records(opts = {}) {
  const root = quarantineRoot(opts);
  let keys = [];
  try { keys = fs.readdirSync(root); } catch { return []; }
  return keys.sort().filter((k) => fs.existsSync(recordFile(root, k))).map((k) => JSON.parse(fs.readFileSync(recordFile(root, k), 'utf8')));
}

// ── commands ─────────────────────────────────────────────────────────────────

/** What would move, with sizes. */
export function plan(opts = {}) {
  const mine = new Set(records(opts).map((r) => r.original));
  return (opts.catalogue || CATALOGUE).flatMap((e) => originals(e, opts).filter((p) => !mine.has(p)).map((p) => ({ id: e.id, original: p, why: e.why, ...measure(p) })));
}

/** Move one path into quarantine and leave a decoy. Same file system only: a rename, so nothing is copied. */
export function quarantine(entry, original, opts = {}) {
  const root = quarantineRoot(opts);
  const many = originals(entry, opts).length > 1;
  const key = many ? `${entry.id}--${path.basename(original)}` : entry.id;
  const dir = path.join(root, key);
  if (fs.existsSync(dir)) fail(`${dir} exists already`);
  const st = fs.lstatSync(original);
  if (st.isSymbolicLink()) fail(`${original} is a symlink`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const rec = {
    id: entry.id, key, why: entry.why, original, stored: path.join(dir, path.basename(original)), isDir: st.isDirectory(),
    movedAt: new Date().toISOString(), ...measure(original), readsVisible: readsVisible(path.dirname(original)), hits: [],
  };
  // Recorded before the move: a crash in between leaves a record that names both places.
  writeRecord(root, rec);
  // Renaming a folder rewrites its `..`, so a read-only one has to be writable for the move.
  if (rec.isDir && !(st.mode & 0o200)) fs.chmodSync(original, st.mode | 0o200);
  try { fs.renameSync(original, rec.stored); } catch (err) {
    // Another file system, or something holds it: nothing moved, so leave no record.
    fs.rmSync(dir, { recursive: true });
    throw err;
  }
  plant(rec, entry);
  writeRecord(root, rec);
  return rec;
}

/** Put it back exactly where it was. Refuses when something else is in the way. */
export function restore(key, opts = {}) {
  const root = quarantineRoot(opts);
  const rec = records(opts).find((r) => r.key === key) || fail(`${key} is not in quarantine`);
  if (rec.decoy) uproot(rec);
  if (lstat(rec.original)) fail(`${rec.original} is in the way; the data is still at ${rec.stored}`);
  fs.renameSync(rec.stored, rec.original);
  fs.rmSync(path.join(root, key), { recursive: true });
  return rec;
}

/** After a hit is understood: keep it in the record (`note: false` for a scan right after the move), and watch again. */
export function rearm(key, opts = {}) {
  const rec = records(opts).find((r) => r.key === key) || fail(`${key} is not in quarantine`);
  const c = checkRecord(rec);
  if (c.state === 'written') fail(`${c.message}. Put the decoy right first (restore, then move again)`);
  rec.hits = rec.hits.filter((h) => h.state !== 'once');
  if (c.state === 'opened' && opts.note !== false) rec.hits.push({ state: c.state, at: c.at, file: c.file });
  arm(rec);
  settle(rec);
  writeRecord(quarantineRoot(opts), rec);
  return rec;
}

/**
 * Note reads that say nothing about use, and watch again: a pass over the whole folder,
 * and the scan that follows arming. Without this the check stays red after any recursive
 * search, and blind too: a file system shows only the first read after arming.
 * A first lone read is noted too: the machine's scanner also takes files one by one, and a
 * program that needs the data comes back. The second one is reported.
 * The health coordinator calls it before status(); status() itself changes nothing.
 * @returns {string[]} the keys that were armed again
 */
export function absorbScans(opts = {}) {
  const recs = new Map(records(opts).map((r) => [r.key, r]));
  const hits = status(opts).items.filter((i) => i.state === 'opened').map((i) => ({ ...i, ms: Date.parse(i.at) })).sort((a, b) => a.ms - b.ms);
  const passes = [];
  const again = [];
  // A pass can still be running when its first reads are noted: the rest belongs to it.
  const noted = [...recs.values()].flatMap((r) => r.hits).filter((x) => x.state === 'scan').map((x) => Date.parse(x.at));
  for (const h of hits) {
    if (h.ms - Date.parse(recs.get(h.key).armedAt) < ARM_GRACE_MS) again.push([h, null]);
    else if (noted.some((t) => Math.abs(h.ms - t) <= SCAN_GAP_MS)) again.push([h, 'scan']);
    else if (passes.length && h.ms - passes.at(-1).at(-1).ms <= SCAN_GAP_MS) passes.at(-1).push(h);
    else passes.push([h]);
  }
  // Counted by catalogue entry: one program opening a database reads its three files.
  for (const p of passes) {
    const pass = new Set(p.map((h) => h.id)).size >= SCAN_MIN;
    for (const h of p) {
      if (pass) again.push([h, 'scan']);
      else if (!recs.get(h.key).hits.some((x) => x.state === 'once')) again.push([h, 'once']);
    }
  }
  for (const [h, note] of again) {
    const rec = recs.get(h.key);
    if (note) rec.hits = [...rec.hits, { state: note, at: h.at, file: h.file }].slice(-KEEP_HITS);
    arm(rec);
    writeRecord(quarantineRoot(opts), rec);
  }
  return again.map(([h]) => h.key);
}

export function checkRecord(rec) {
  const out = (state, message, extra = {}) => ({ key: rec.key, id: rec.id, original: rec.original, state, message, ...extra });
  if (!rec.decoy) return out('incomplete', `${rec.key}: the move did not finish; look at ${rec.stored} and ${rec.original}`);
  if (!lstat(rec.stored)) return out('incomplete', `${rec.key}: the quarantined data is gone from ${rec.stored}`);
  for (const f of rec.decoy.files) {
    const st = lstat(f);
    if (!st) return out('written', `${f} was removed or replaced`, { file: f });
    if (Math.abs(st.mtimeMs - rec.decoy.mtime) > 1000) return out('written', `${f} was written at ${st.mtime.toISOString()}`, { file: f, at: st.mtime.toISOString() });
  }
  for (const [i, d] of rec.decoy.dirs.entries()) {
    const st = lstat(d);
    if (Math.abs(st.mtimeMs - rec.decoy.dirMtimes[i]) > 1) return out('written', `something was created or removed in ${d} at ${st.mtime.toISOString()}`, { file: d, at: st.mtime.toISOString() });
  }
  for (const f of rec.decoy.files) {
    const st = lstat(f);
    if (st.atimeMs > rec.decoy.atime + 1000) return out('opened', `${f} was opened (a read, or a refused write) at ${st.atime.toISOString()}`, { file: f, at: st.atime.toISOString() });
  }
  return out('quiet', `untouched since ${rec.armedAt}${rec.readsVisible ? '' : ' (this file system does not show reads)'}`);
}

/** What appeared in an emptied folder since; nothing before the folder was emptied. */
function newcomers(opts) {
  const root = opts.repoRoot;
  const known = new Set(records(opts).map((r) => r.original));
  return (root ? opts.emptied || EMPTIED : []).flatMap((rel) => {
    const dir = path.join(root, rel);
    let names = [];
    try { names = fs.readdirSync(dir); } catch { return []; }
    if (!names.some((n) => known.has(path.join(dir, n)))) return [];
    return names.map((n) => path.join(dir, n)).filter((p) => !known.has(p) && path.basename(p) !== '.DS_Store')
      .map((p) => ({ key: `new--${path.basename(p)}`, id: 'new', original: p, state: 'written', message: `${p} is new: something still writes to ${rel}/` }));
  });
}

/** @returns {{status:'passed'|'failed', message:string, items:object[]}} */
export function status(opts = {}) {
  const searched = new Set((opts.catalogue || CATALOGUE).filter((e) => e.searched).map((e) => e.id));
  const items = records(opts).map((rec) => {
    try {
      const c = checkRecord(rec);
      return c.state === 'opened' && searched.has(rec.id) ? { ...c, state: 'quiet', message: `${c.message}; reads do not count here` } : c;
    } catch (err) { return { key: rec.key, id: rec.id, original: rec.original, state: 'incomplete', message: `${rec.key}: could not check: ${err.message}` }; }
  });
  const count = items.length;
  items.push(...newcomers(opts));
  const bad = items.filter((i) => i.state !== 'quiet');
  const once = records(opts).filter((r) => r.hits.some((h) => h.state === 'once')).map((r) => r.key);
  const scan = records(opts).flatMap((r) => r.hits).filter((h) => h.state === 'scan').map((h) => h.at).sort().at(-1);
  return {
    status: bad.length ? 'failed' : 'passed',
    message: bad.length ? `retired data is still used: ${bad.map((b) => b.message).join('; ')}` : count ? `${count} quarantined, none used${scan ? ` (last pass over the whole folder: ${scan})` : ''}${once.length ? `; read once, watching: ${once.join(', ')}` : ''}` : 'nothing in quarantine',
    items,
  };
}
