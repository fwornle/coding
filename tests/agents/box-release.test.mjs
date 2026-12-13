/**
 * The agent box on a release install: no git, so the guard comes from the
 * box-context.tar and release.json the release build wrote. Before, every
 * launch there died in `git rev-parse HEAD:integrations/constraint-monitor`.
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { guardSource, stageContext, releaseGuard, writeReleaseBoxContext, RELEASE_BOX_CONTEXT } from '../../scripts/agent-box.mjs';

let tmp;
let repo;

const git = (cwd, ...args) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'protocol.file.allow=always', ...args], { cwd, encoding: 'utf8' }).trim();
const write = (p, s) => {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, s);
};
const tree = (dir) => execFileSync('find', ['.', '-type', 'f'], { cwd: dir, encoding: 'utf8' }).split('\n').filter(Boolean).sort();

before(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'box-release-')));
  const guard = path.join(tmp, 'guard');
  fs.mkdirSync(guard);
  git(guard, 'init', '-q', '-b', 'main');
  write(path.join(guard, 'src', 'hook.js'), 'module.exports = 1;');
  git(guard, 'add', '.');
  git(guard, 'commit', '-q', '-m', 'guard');

  repo = path.join(tmp, 'repo');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  write(path.join(repo, 'config', 'constraints', 'constraint-monitor.yaml'), 'rules: []\n');
  write(path.join(repo, 'lib', 'guard', 'grants.mjs'), 'export const g = 1;\n');
  write(path.join(repo, 'docker', 'agent-box', 'Dockerfile'), 'FROM scratch\n');
  write(path.join(repo, 'docker', 'agent-box', 'entrypoint.sh'), '#!/bin/sh\n');
  git(repo, 'add', '.');
  git(repo, 'submodule', 'add', '-q', guard, 'integrations/constraint-monitor');
  git(repo, 'commit', '-q', '-m', 'init');
});
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe('agent box on a release install', () => {
  test('the release build writes the context; the release then needs no git', () => {
    const fromGit = guardSource(repo);
    const gitCtx = path.join(tmp, 'ctx-git');
    fs.mkdirSync(gitCtx);
    stageContext(gitCtx, fromGit, repo);

    // What build-tarball does, into a tree with no .git.
    const release = path.join(tmp, 'release');
    fs.mkdirSync(release);
    const guard = writeReleaseBoxContext(repo, path.join(release, RELEASE_BOX_CONTEXT));
    fs.writeFileSync(path.join(release, 'release.json'), JSON.stringify({ version: '9.0.0', guard }));

    assert.deepEqual(releaseGuard(release), guard);
    const fromRelease = guardSource(release);
    assert.equal(fromRelease.digest, fromGit.digest, 'a release and a checkout at the same commit share the digest');
    assert.equal(fromRelease.head, fromGit.head);

    const relCtx = path.join(tmp, 'ctx-release');
    fs.mkdirSync(relCtx);
    stageContext(relCtx, fromRelease, release);
    assert.deepEqual(tree(relCtx), tree(gitCtx), 'the same build context as from git');
    assert.ok(tree(relCtx).includes('./guard/integrations/constraint-monitor/src/hook.js'));
    assert.ok(tree(relCtx).includes('./Dockerfile'));
  });

  test('a context that does not match release.json is refused', () => {
    const release = path.join(tmp, 'tampered');
    fs.mkdirSync(release);
    const guard = writeReleaseBoxContext(repo, path.join(release, RELEASE_BOX_CONTEXT));
    fs.writeFileSync(path.join(release, 'release.json'), JSON.stringify({ guard }));
    fs.appendFileSync(path.join(release, RELEASE_BOX_CONTEXT), 'x');
    const out = path.join(tmp, 'ctx-tampered');
    fs.mkdirSync(out);
    assert.throws(() => stageContext(out, guardSource(release), release), /does not match release\.json/);
  });

  test('a release.json without a guard falls back to git (a checkout)', () => {
    fs.writeFileSync(path.join(repo, 'release.json'), JSON.stringify({ version: '1.0.0' }));
    try {
      assert.equal(releaseGuard(repo), null);
      assert.equal(guardSource(repo).digest.length, 16);
    } finally {
      fs.rmSync(path.join(repo, 'release.json'));
    }
  });
});
