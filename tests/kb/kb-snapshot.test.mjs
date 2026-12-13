// scripts/kb-snapshot.mjs (KM roadmap P6): one tag per learning checkout.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { snapshotAll } from '../../scripts/kb-snapshot.mjs';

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
