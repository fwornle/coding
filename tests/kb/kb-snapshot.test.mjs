// scripts/kb-snapshot.mjs (KM roadmap P6): one tag per learning checkout.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { snapshotAll } from '../../scripts/kb-snapshot.mjs';
import { pushSnapshotTags } from '../../lib/history/sync.mjs';

const git = (cwd, ...a) => execFileSync('git', ['-C', cwd, ...a], { encoding: 'utf8' }).trim();

test('snapshotAll tags each checkout and reports a failing one without stopping', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-snapshot-'));
  try {
    const repo = path.join(root, 'learning');
    const exportDir = path.join(repo, 'kb', 'knowledge-graph');
    fs.mkdirSync(exportDir, { recursive: true });
    fs.writeFileSync(path.join(exportDir, 'p.json'), '{"entities":[]}\n');
    git(repo, 'init', '-q');
    git(repo, '-c', 'user.name=t', '-c', 'user.email=t@example.test', 'commit', '-q', '--allow-empty', '-m', 'init');
    const notGit = path.join(root, 'plain', 'kb', 'knowledge-graph');
    fs.mkdirSync(notGit, { recursive: true });
    const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.test', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.test' };
    const saved = { ...process.env };
    Object.assign(process.env, env, { GIT_CEILING_DIRECTORIES: root });
    let results;
    try {
      results = await snapshotAll({ label: 'weekly', targets: [{ project: 'a', exportDir }, { project: 'b', exportDir: notGit }] });
    } finally {
      process.env = saved;
    }
    assert.match(results[0].id, /^snapshot\/weekly-/);
    assert.equal(git(repo, 'tag', '-l', 'snapshot/*'), results[0].id);
    assert.match(git(repo, 'log', '-1', '--format=%s'), /chore\(snapshot\): weekly/);
    assert.ok(results[1].error, 'the checkout without git reports an error');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('pushSnapshotTags pushes only tags whose commit origin already has', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-snapshot-push-'));
  const id = ['-c', 'user.name=t', '-c', 'user.email=t@example.test'];
  try {
    const origin = path.join(root, 'origin.git');
    const repo = path.join(root, 'learning');
    execFileSync('git', ['init', '-q', '--bare', origin]);
    fs.mkdirSync(repo);
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'remote', 'add', 'origin', origin);
    git(repo, ...id, 'commit', '-q', '--allow-empty', '-m', 'pushed');
    git(repo, 'push', '-q', '-u', 'origin', 'main');
    git(repo, 'tag', 'snapshot/weekly-a');
    git(repo, ...id, 'commit', '-q', '--allow-empty', '-m', 'transcript, not pushed');
    git(repo, 'tag', 'snapshot/weekly-b');
    git(repo, 'tag', 'other-tag');

    const first = pushSnapshotTags(repo);
    assert.deepEqual(first.tagsPushed, ['snapshot/weekly-a']);
    assert.deepEqual(first.tagsHeld, ['snapshot/weekly-b'], 'a tag over an unpushed commit waits');
    const remoteTags = () => execFileSync('git', ['-C', origin, 'tag', '-l'], { encoding: 'utf8' }).trim().split('\n').filter(Boolean);
    assert.deepEqual(remoteTags(), ['snapshot/weekly-a']);
    assert.equal(execFileSync('git', ['-C', origin, 'rev-list', '--all', '--count'], { encoding: 'utf8' }).trim(), '1', 'no unpushed commit went out');

    git(repo, 'push', '-q'); // what a confirmed `coding sync --push` does first
    const second = pushSnapshotTags(repo);
    assert.deepEqual(second.tagsPushed, ['snapshot/weekly-b']);
    assert.deepEqual(second.tagsHeld, []);
    assert.deepEqual(remoteTags(), ['snapshot/weekly-a', 'snapshot/weekly-b']);
    assert.deepEqual(pushSnapshotTags(repo).tagsPushed, [], 'nothing left to push');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('pushSnapshotTags does nothing without an origin', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-snapshot-noorigin-'));
  try {
    git(repo, 'init', '-q');
    git(repo, '-c', 'user.name=t', '-c', 'user.email=t@example.test', 'commit', '-q', '--allow-empty', '-m', 'x');
    git(repo, 'tag', 'snapshot/weekly-a');
    assert.deepEqual(pushSnapshotTags(repo), { tagsPushed: [], tagsHeld: [] });
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('snapshotDolt tags the Dolt database through a read-only store, and reports a failure instead of throwing', async () => {
  const { ensureDoltForTests, testDatabaseName } = await import('../helpers/dolt-test-server.mjs');
  await ensureDoltForTests();
  const { snapshotDolt } = await import('../../scripts/kb-snapshot.mjs');
  const { GraphKMStore, defaultOntologyDir, dropDoltDatabase } = await import('@fwornle/km-core');
  const { doltConnection } = await import('../../lib/paths/index.mjs');
  const database = testDatabaseName('snap');
  const conn = doltConnection(database);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-snapshot-dolt-'));
  try {
    const dolt = { ...conn, createDatabase: true, commitDebounceMs: 0 };
    const exportDir = path.join(tmp, 'exports');
    const ontologyDir = defaultOntologyDir();
    const writer = new GraphKMStore({ dolt, exportDir, ontologyDir });
    await writer.open();
    await writer.close();

    const r = await snapshotDolt({ label: 'weekly', database });
    assert.equal(r.error, undefined, r.error);
    assert.match(r.id, /^snapshot\/weekly-/);
    assert.match(r.database, new RegExp(`/${database}$`));

    const bad = await snapshotDolt({ label: 'weekly', database: 'not a name' });
    assert.match(bad.error, /invalid database name/);
  } finally {
    await dropDoltDatabase(conn).catch(() => {});
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
