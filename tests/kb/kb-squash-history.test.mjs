// tests/kb/kb-squash-history.test.mjs — scripts/kb-squash-history.mjs on a throwaway Dolt repo.
//
// Embedded (`--data-dir`), so no server is needed; skipped when the dolt CLI is absent.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { main, sqlString } from '../../scripts/kb-squash-history.mjs';

const hasDolt = spawnSync('dolt', ['version'], { encoding: 'utf8' }).status === 0;

describe('kb-squash-history', { skip: !hasDolt && 'dolt CLI not installed' }, () => {
  let tmp;
  let dir;
  let env;
  const sql = (q) => {
    const r = spawnSync('dolt', ['sql', '-r', 'json', '-q', q], { cwd: dir, env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr || r.stdout);
    const out = r.stdout.trim();
    return out ? JSON.parse(out).rows ?? [] : [];
  };
  const commit = (msg, author, date) =>
    sql(`CALL DOLT_COMMIT('-Am', ${sqlString(msg)}, '--author', ${sqlString(author)}, '--date', ${sqlString(date)})`)[0].hash;
  const run = (args) => {
    const lines = [];
    const code = main([`--data-dir=${dir}`, ...args], { env, out: (s) => lines.push(s) });
    return { code, out: lines.join('\n') };
  };
  const hashes = {};

  before(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-squash-'));
    dir = path.join(tmp, 'db');
    fs.mkdirSync(dir);
    env = { ...process.env, DOLT_ROOT_PATH: path.join(tmp, 'root') };
    fs.mkdirSync(env.DOLT_ROOT_PATH);
    for (const [k, v] of [['user.name', 'test'], ['user.email', 'test@test']]) {
      spawnSync('dolt', ['config', '--global', '--add', k, v], { env });
    }
    assert.equal(spawnSync('dolt', ['init'], { cwd: dir, env }).status, 0);
    sql('CREATE TABLE entities (id VARCHAR(64) PRIMARY KEY, v TEXT)');
    sql('CREATE TABLE records (prefix VARCHAR(64), id VARCHAR(64), value JSON, PRIMARY KEY (prefix, id))');
    hashes.schema = commit('schema', 'km-core <km-core@km-core>', '2026-01-01T00:00:00Z');
    sql("INSERT INTO entities VALUES ('a', 'old')");
    hashes.old = commit("add a — it's old", 'consolidation <consolidation@km-core>', '2026-01-02T00:00:00Z');
    sql(`INSERT INTO records VALUES ('changeset', 'cs-old', JSON_OBJECT('commit', ${sqlString(hashes.old)}, 'status', 'applied'))`);
    sql("CALL DOLT_TAG('snapshot/old', 'HEAD', '-m', 'old snapshot')");
    hashes.mid = commit('record cs-old', 'km-core <km-core@km-core>', '2026-01-03T00:00:00Z');
    sql("INSERT INTO entities VALUES ('b', 'new')");
    hashes.newer = commit('add b', 'observation <observation@km-core>', '2026-03-01T00:00:00Z');
    sql(`INSERT INTO records VALUES ('changeset', 'cs-new', JSON_OBJECT('commit', ${sqlString(hashes.newer)}, 'status', 'applied'))`);
    hashes.tip = commit('record cs-new', 'km-core <km-core@km-core>', '2026-03-02T00:00:00Z');
    sql("CALL DOLT_TAG('snapshot/new', HASHOF('HEAD~1'), '-m', 'new snapshot')");
  });

  after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  test('a dry run says what it would do and changes nothing', () => {
    const { code, out } = run(['--before=2026-02-01T00:00:00Z', '--drop-old-tags']);
    assert.equal(code, 0);
    assert.match(out, /squash 3 commits .* replay 2 after it/);
    assert.equal(sql("SELECT HASHOF('main') AS h")[0].h, hashes.tip);
  });

  test('a tag before the cut refuses the run unless --drop-old-tags', () => {
    assert.equal(run(['--before=2026-02-01T00:00:00Z', '--apply']).code, 1);
    assert.equal(sql("SELECT HASHOF('main') AS h")[0].h, hashes.tip);
  });

  test('apply squashes, replays with authors and dates, moves tags, remaps records', () => {
    const before = sql('SELECT id, v FROM entities ORDER BY id');
    const { code, out } = run(['--before=2026-02-01T00:00:00Z', '--drop-old-tags', '--apply']);
    assert.equal(code, 0, out);
    const log = sql('SELECT commit_hash AS h, committer, message, date FROM dolt_log');
    // remap commit + 2 replayed + squash + init
    assert.deepEqual(log.map((c) => c.message.split(' (')[0]),
      ['squash: remap changeset commits', 'record cs-new', 'add b', 'squash: history up to 2026-01-03 00:00:00.000', 'Initialize data repository']);
    assert.equal(log[2].committer, 'observation');
    assert.match(String(log[2].date), /^2026-03-01/);
    assert.deepEqual(sql('SELECT id, v FROM entities ORDER BY id'), before);
    const tags = sql('SELECT tag_name AS name, tag_hash AS h FROM dolt_tags');
    assert.deepEqual(tags.map((t) => t.name), ['snapshot/new']);
    assert.equal(tags[0].h, log[2].h, 'the kept tag follows its replayed commit');
    const recs = Object.fromEntries(sql("SELECT id, JSON_UNQUOTE(JSON_EXTRACT(value, '$.commit')) AS c FROM records").map((r) => [r.id, r.c]));
    assert.equal(recs['cs-new'], log[2].h, 'a replayed commit is remapped');
    assert.ok(recs['cs-old'] == null, 'a commit inside the squash is cleared');
    assert.deepEqual(sql('SELECT name FROM dolt_branches').map((b) => b.name), ['main']);
  });

  test('a second run with the same cut has nothing left to squash', () => {
    const { code, out } = run(['--before=2026-02-01T00:00:00Z', '--drop-old-tags', '--apply']);
    assert.equal(code, 0);
    assert.match(out, /squash 1 commits|nothing to squash/);
  });
});
