// tests/health/retired-leveldb.test.mjs — the retired-LevelDB tripwire (lib/health/retired-leveldb.mjs).
//
// Uses a real LevelDB (classic-level) in a temp dir: the point of arming is that a
// real open fails, and that an open which gets through shows up as "touched".
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ClassicLevel } from 'classic-level';

import {
  armDir, disarmDir, checkDir, checkRetiredLevelDb, markerPath,
} from '../../lib/health/retired-leveldb.mjs';

const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;

async function makeLevelDb(dir) {
  const db = new ClassicLevel(dir);
  await db.open();
  await db.put('k', 'v');
  await db.close();
}

describe('retired LevelDB tripwire', () => {
  let tmp;
  let dir;

  beforeEach(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'retired-leveldb-'));
    dir = path.join(tmp, 'leveldb');
    await makeLevelDb(dir);
  });

  afterEach(() => {
    try { disarmDir(dir); } catch { /* already gone */ }
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  test('an unarmed directory is a warning, an absent one passes', () => {
    assert.equal(checkDir(dir).state, 'unarmed');
    assert.equal(checkDir(dir).status, 'warning');
    const gone = checkDir(path.join(tmp, 'nope'));
    assert.deepEqual([gone.status, gone.state], ['passed', 'absent']);
  });

  test('arming makes it read-only, writes the record beside it, and passes', () => {
    const r = armDir(dir);
    assert.equal(r.armed, true);
    assert.ok(fs.existsSync(markerPath(dir)), 'marker next to the directory');
    assert.ok(!fs.readdirSync(dir).some((n) => n.endsWith('.retired.json')), 'nothing written inside');
    assert.equal(fs.statSync(dir).mode & 0o222, 0, 'directory not writable');
    const c = checkDir(dir);
    assert.deepEqual([c.status, c.state], ['passed', 'armed']);
  });

  test('a LevelDB open of an armed directory fails and leaves it untouched', { skip: isRoot && 'root ignores modes' }, async () => {
    armDir(dir);
    const db = new ClassicLevel(dir);
    await assert.rejects(db.open());
    assert.equal(checkDir(dir).state, 'armed');
  });

  test('an open that gets through (permissions put back) is reported as touched', async () => {
    armDir(dir);
    // Simulate someone restoring write access and opening the store, without
    // removing the arming record — exactly what the tripwire must catch.
    fs.chmodSync(dir, 0o755);
    for (const n of fs.readdirSync(dir)) fs.chmodSync(path.join(dir, n), 0o644);
    await new Promise((r) => setTimeout(r, 20));
    const db = new ClassicLevel(dir);
    await db.open();
    await db.close();
    const c = checkDir(dir);
    assert.deepEqual([c.status, c.state], ['failed', 'touched']);
    assert.match(c.message, /something wrote to the retired LevelDB/);
  });

  test('write access put back without an open is reported as writable', () => {
    armDir(dir);
    fs.chmodSync(dir, 0o755);
    const c = checkDir(dir);
    assert.deepEqual([c.status, c.state], ['failed', 'writable']);
  });

  test('disarm restores write access and removes the record', async () => {
    armDir(dir);
    disarmDir(dir);
    assert.ok(!fs.existsSync(markerPath(dir)));
    assert.equal(checkDir(dir).state, 'unarmed');
    const db = new ClassicLevel(dir);
    await db.open();
    await db.close();
  });

  test('checkRetiredLevelDb reports the worst directory', () => {
    armDir(dir);
    const other = path.join(tmp, 'other');
    fs.mkdirSync(other);
    const res = checkRetiredLevelDb({ dirs: [{ id: 'a', dir }, { id: 'b', dir: other }] });
    assert.equal(res.status, 'warning');
    assert.match(res.message, /^b: /);
    fs.chmodSync(dir, 0o755);
    assert.equal(checkRetiredLevelDb({ dirs: [{ id: 'a', dir }, { id: 'b', dir: other }] }).status, 'failed');
  });
});
