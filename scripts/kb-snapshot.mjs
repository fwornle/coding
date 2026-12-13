#!/usr/bin/env node
// Git-tag snapshots of the coding KB (KM roadmap P6).
//
// The KB is one JSON export per project, each in that project's learning
// checkout (<repo>/.coding/kb/knowledge-graph, lib/kb/layout.mjs). A snapshot
// tags every linked checkout `snapshot/<label>-<UTC ts>` (km-core
// SnapshotManager: commits the export dir first when it changed, never
// anything else in the index). Then it pushes the snapshot tags origin lacks,
// but only those whose commit origin already has (lib/history/sync.mjs
// pushSnapshotTags): a tag uploads every commit under it, and unpushed
// commits can hold transcripts that only a confirmed `coding sync --push` may
// send. Tags held back here go out with that push.
//
// The health coordinator runs `--if-older-than-days 7` hourly: one weekly
// snapshot, dated in <data home>/var/kb-snapshots/state.json.
//
// Usage: node scripts/kb-snapshot.mjs [--label weekly] [--if-older-than-days N] [--dry-run] [--no-push]

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { SnapshotManager } from '@fwornle/km-core';
import { projectKbDirs, GRAPH_SUBDIR } from '../lib/kb/layout.mjs';
import { isMainModule } from '../lib/utils/esm-cli.js';
import { pushSnapshotTags } from '../lib/history/sync.mjs';

const require = createRequire(import.meta.url);
const dataHome = require('../lib/paths/data-home.cjs');
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function stateFile(env = process.env) {
  return path.join(dataHome.varDir({ env }), 'kb-snapshots', 'state.json');
}

/** The learning checkouts that hold a graph export. */
export function snapshotTargets(opts = {}) {
  const out = [];
  for (const [project, d] of projectKbDirs({ codingRoot: REPO_ROOT, ...opts })) {
    if (d.kind !== 'linked') continue;
    const exportDir = path.join(d.kbDir, GRAPH_SUBDIR);
    if (fs.existsSync(exportDir)) out.push({ project, exportDir });
  }
  return out;
}

export async function snapshotAll({ label = 'weekly', dryRun = false, push = true, run, targets = snapshotTargets() } = {}) {
  const results = [];
  for (const t of targets) {
    if (dryRun) { results.push({ ...t, dryRun: true }); continue; }
    let result;
    try {
      const entry = await new SnapshotManager({ exportDir: t.exportDir }).createSnapshot(label);
      result = { ...t, id: entry.id, commit: entry.commit_sha.slice(0, 9) };
    } catch (err) {
      results.push({ ...t, error: err.message.split('\n')[0] });
      continue;
    }
    // A failed tag push never fails the snapshot: the tag is made, and the
    // next run or `coding sync --push` tries again.
    if (push) Object.assign(result, pushSnapshotTags(t.exportDir, run ? { run } : {}));
    results.push(result);
  }
  return results;
}

function describe(r) {
  if (r.error) return `FAILED ${r.error}`;
  if (r.dryRun) return `would tag ${r.exportDir}`;
  const parts = [`${r.id} @ ${r.commit}`];
  if (r.tagsPushed?.length) parts.push(`pushed ${r.tagsPushed.length} tag(s)`);
  if (r.tagsHeld?.length) parts.push(`${r.tagsHeld.length} tag(s) wait for coding sync --push`);
  if (r.tagsError) parts.push(`tag push failed: ${r.tagsError}`);
  return parts.join(', ');
}

async function main(argv) {
  const flag = (n) => { const i = argv.indexOf(n); return i === -1 ? undefined : argv[i + 1]; };
  const label = flag('--label') ?? 'weekly';
  const dryRun = argv.includes('--dry-run');
  const olderThan = flag('--if-older-than-days');
  const file = stateFile();
  let state = {};
  try { state = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* first run */ }
  if (olderThan !== undefined && state.lastRunAt
      && Date.now() - Date.parse(state.lastRunAt) < Number(olderThan) * 86_400_000) {
    process.stdout.write(`skipped: last snapshot ${state.lastRunAt}\n`);
    return 0;
  }
  const results = await snapshotAll({ label, dryRun, push: !argv.includes('--no-push') });
  for (const r of results) process.stdout.write(`${r.project}: ${describe(r)}\n`);
  if (!results.length) process.stdout.write('no learning checkout with a graph export\n');
  if (!dryRun) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ lastRunAt: new Date().toISOString(), label, results }, null, 2) + '\n');
  }
  return results.some((r) => r.error) ? 1 : 0;
}

if (isMainModule(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (err) => {
    process.stderr.write(`kb-snapshot: ${err.message}\n`);
    process.exit(1);
  });
}
