// Coding consumers on Dolt (Dolt plan Step 8): the experiment KB opens a Dolt
// database per repoRoot, a read-only open rejects writes, and
// ObservationWriter opens its store from a Dolt connection without creating
// any LevelDB directory. Real dolt sql-server, never a mock.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { dropDoltDatabase } from '@fwornle/km-core';
import { ensureDoltForTests, testDatabaseName } from '../helpers/dolt-test-server.mjs';
import { doltConnection } from '../../lib/paths/index.mjs';
import { openExperimentStore, experimentDatabaseName } from '../../lib/experiments/store.mjs';
import { readRuns } from '../../lib/experiments/query.mjs';
import { writeRun } from '../../lib/experiments/run-write.mjs';
import { ObservationWriter } from '../../src/live-logging/ObservationWriter.js';

await ensureDoltForTests();

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SRC_ONTOLOGY_DIR = path.join(REPO, 'config', 'ontologies-experiment');
const tmpDirs = [];
const databases = [];

after(async () => {
  for (const db of databases) {
    try { await dropDoltDatabase(doltConnection(db)); } catch { /* best effort */ }
  }
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
});

/** A throwaway repoRoot holding the real experiment ontology. */
function repoRoot() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dolt-consumers-'));
  tmpDirs.push(tmp);
  const dir = path.join(tmp, 'config', 'ontologies-experiment');
  fs.mkdirSync(dir, { recursive: true });
  for (const f of fs.readdirSync(SRC_ONTOLOGY_DIR)) fs.copyFileSync(path.join(SRC_ONTOLOGY_DIR, f), path.join(dir, f));
  databases.push(experimentDatabaseName(tmp));
  return tmp;
}

function run(taskId) {
  return {
    span: { task_id: taskId, started_at: '2026-12-15T10:00:00.000Z', ended_at: '2026-12-15T10:01:00.000Z', goal_sentence: `goal ${taskId}` },
    taskClass: 'new-feature',
    pending: false,
    tags: { task_hash: 'h', agent: 'claude-code', model: 'm', framework: 'gsd', trace_id: taskId },
    totals: { input_tokens: 1, output_tokens: 2, total_tokens: 3, reasoning_tokens: 0, calls: 1 },
  };
}

test('openExperimentStore names a database per repoRoot and keeps them apart', async () => {
  assert.equal(experimentDatabaseName(REPO), 'experiments');
  const a = repoRoot();
  const b = repoRoot();
  assert.match(experimentDatabaseName(a), /^experiments_[0-9a-f]{12}$/);
  assert.notEqual(experimentDatabaseName(a), experimentDatabaseName(b));

  const sa = await openExperimentStore({ repoRoot: a });
  try {
    assert.equal(sa.versioned, true, 'the experiment store is Dolt-backed');
    await writeRun(sa, run('only-in-a'));
  } finally { await sa.close(); }

  const ra = await openExperimentStore({ repoRoot: a, readOnly: true });
  try {
    assert.deepEqual((await readRuns(ra)).map((r) => r.task_id), ['only-in-a']);
  } finally { await ra.close(); }

  // b was never written: the read-only open initialises it and reads nothing.
  const rb = await openExperimentStore({ repoRoot: b, readOnly: true });
  try {
    assert.deepEqual(await readRuns(rb), []);
  } finally { await rb.close(); }
  assert.ok(!fs.existsSync(path.join(a, '.data', 'experiments', 'leveldb')), 'no LevelDB directory is created');
});

test('a read-only experiment store rejects writes', async () => {
  const root = repoRoot();
  await (await openExperimentStore({ repoRoot: root })).close();
  const ro = await openExperimentStore({ repoRoot: root, readOnly: true });
  try {
    assert.equal(ro.readOnly, true);
    await assert.rejects(() => writeRun(ro, run('nope')), /read-only/);
  } finally { await ro.close(); }
});

test('ObservationWriter opens its store from kmStoreDolt and creates no leveldb directory', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dolt-consumers-writer-'));
  tmpDirs.push(tmp);
  const configPath = path.join(tmp, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({ version: 1, defaults: { observation: { retentionDays: 7 } } }));
  const database = testDatabaseName('obsw');
  databases.push(database);
  const kmStoreDolt = { ...doltConnection(database), createDatabase: true, commitDebounceMs: 0 };
  const kmStoreExportDir = path.join(tmp, 'exports');

  const writer = new ObservationWriter({ configPath, dbPath: path.join(tmp, 'obs.db'), kmStoreDolt, kmStoreExportDir });
  assert.equal(writer._kmStore, null, 'nothing is opened at construction');
  await writer.init();
  try {
    const store = writer._kmStore.raw ?? writer._kmStore;
    assert.equal(store.versioned, true, 'the writer opened a Dolt-backed store');
    assert.equal(writer._ownsKmStore, true);
  } finally {
    await writer.close();
  }
  const leveldbDirs = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (!e.isDirectory()) continue;
      if (e.name === 'leveldb') leveldbDirs.push(path.join(d, e.name));
      walk(path.join(d, e.name));
    }
  };
  walk(tmp);
  assert.deepEqual(leveldbDirs, []);
});
