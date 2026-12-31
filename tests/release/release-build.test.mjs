/**
 * Release build (scripts/release/build-tarball.mjs, scripts/release/notes.mjs),
 * against a throwaway fixture repo with one submodule, so the suite needs no
 * network and none of coding's own submodules checked out.
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { buildTarball, pinnedSubmodules, EXCLUDE, KEEP, isExcluded } from '../../scripts/release/build-tarball.mjs';
import { parseCommits, renderNotes, previousRelease, buildNotes } from '../../scripts/release/notes.mjs';

let tmp;
let repo;
let subSha;

const git = (cwd, ...args) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'protocol.file.allow=always', ...args], {
    cwd,
    encoding: 'utf8',
  }).trim();
const write = (p, s) => {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, s);
};

before(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'coding-relbuild-')));
  const sub = path.join(tmp, 'sub');
  fs.mkdirSync(sub);
  git(sub, 'init', '-q', '-b', 'main');
  write(path.join(sub, 'package.json'), '{"name":"sub"}');
  git(sub, 'add', '.');
  git(sub, 'commit', '-q', '-m', 'feat: sub');
  subSha = git(sub, 'rev-parse', 'HEAD');

  repo = path.join(tmp, 'repo');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  write(path.join(repo, 'package.json'), '{"version":"8.0.0"}');
  write(path.join(repo, 'bin', 'coding'), '#!/bin/sh\n');
  write(path.join(repo, '.planning', 'plan.md'), 'dev only');
  write(path.join(repo, 'tests', 'x.test.mjs'), '');
  write(path.join(repo, 'docs', 'images', 'big.png'), 'png');
  write(path.join(repo, 'docs', 'guide.md'), 'kept');
  write(path.join(repo, 'glass', 'overlay', 'used.mjs'), 'export const x = 1;');
  write(path.join(repo, 'glass', 'overlay', 'unused.mjs'), 'export const y = 2;');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'chore: initial');
  git(repo, 'tag', 'v7.6');
  git(repo, 'submodule', 'add', '-q', sub, 'lib/sub');
  git(repo, 'commit', '-q', '-m', 'feat(lib): add sub');
  write(path.join(repo, 'untracked.txt'), 'must not ship');
  // After the submodule's pin: the release must carry the PINNED commit, not this.
  write(path.join(sub, 'later.txt'), 'later');
  git(sub, 'add', '.');
  git(sub, 'commit', '-q', '-m', 'fix: later');
  git(path.join(repo, 'lib', 'sub'), 'pull', '-q', 'origin', 'main');
});
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const FIXTURE_KEEP = [['glass/overlay/used.mjs', 'imported by shipped code']];

describe('build-tarball', () => {
  test('tracked files minus the exclusions, submodule vendored at its pin, release.json last', () => {
    const out = path.join(tmp, 'dist');
    const r = buildTarball({ repo, out, keep: FIXTURE_KEEP });
    assert.equal(path.basename(r.tarball), 'coding-8.0.0.tar.gz');

    const u = path.join(tmp, 'u');
    fs.mkdirSync(u);
    execFileSync('tar', ['-xzf', r.tarball, '-C', u]);
    const root = path.join(u, 'coding-8.0.0');
    const has = (p) => fs.existsSync(path.join(root, p));

    assert.ok(has('bin/coding') && has('docs/guide.md') && has('package.json'));
    for (const p of ['.planning', 'tests', 'docs/images', 'untracked.txt', 'glass/overlay/unused.mjs']) assert.ok(!has(p), `${p} shipped`);
    assert.ok(has('glass/overlay/used.mjs'), 'a KEEP file inside an excluded folder ships');
    assert.ok(has('lib/sub/package.json'), 'submodule vendored');
    assert.ok(!has('lib/sub/later.txt'), 'submodule taken at the pinned commit, not its working tree');
    assert.ok(!has('.gitmodules') || !fs.statSync(path.join(root, '.gitmodules')).isDirectory());
    assert.equal(execFileSync('find', [root, '-name', '.git'], { encoding: 'utf8' }).trim(), '', 'no .git shipped');

    const marker = JSON.parse(fs.readFileSync(path.join(root, 'release.json'), 'utf8'));
    assert.equal(marker.version, '8.0.0');
    assert.deepEqual(marker.submodules, { 'lib/sub': subSha });
    assert.equal(marker.commit, git(repo, 'rev-parse', 'HEAD'));

    const sum = fs.readFileSync(`${r.tarball}.sha256`, 'utf8').split(/\s+/)[0];
    assert.equal(sum, createHash('sha256').update(fs.readFileSync(r.tarball)).digest('hex'));
  });

  test('pins come from the gitlinks at HEAD', () => {
    assert.deepEqual(pinnedSubmodules(repo), [{ path: 'lib/sub', sha: subSha }]);
  });

  test('a KEEP entry that is not tracked fails the build', () => {
    assert.throws(
      () => buildTarball({ repo, out: path.join(tmp, 'stale'), keep: [['glass/overlay/gone.mjs', 'x']] }),
      /KEEP lists files not tracked at HEAD: glass\/overlay\/gone\.mjs/,
    );
  });

  test('refuses a version that is not x.y.z', () => {
    assert.throws(() => buildTarball({ repo, out: path.join(tmp, 'bad'), version: 'next' }), /not a release version/);
  });

  test('every exclusion and every kept file says why', () => {
    for (const [p, why] of [...EXCLUDE, ...KEEP]) assert.ok(p && why, `${p}: no reason`);
  });
});

describe('shipped code only imports what ships', () => {
  // 8.4.1's obs-api died on load: lib/cluster/cluster-routes.mjs imported
  // glass/overlay/lib/glass/cluster.mjs and the tarball left all of glass/ out.
  // Static and literal dynamic imports, and require(), of RELATIVE specifiers,
  // in every tracked JS file a release carries.
  const REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..');
  const tracked = execFileSync('git', ['ls-files'], { cwd: REPO, encoding: 'utf8' }).split('\n').filter(Boolean);
  const trackedSet = new Set(tracked);
  const SPEC = /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|^\s*import\s+)(['"])(\.{1,2}\/[^'"]+)\1/gm;

  test('no shipped file imports an excluded file', () => {
    const broken = [];
    for (const file of tracked) {
      if (!/\.(mjs|cjs|js)$/.test(file) || isExcluded(file) || file.includes('node_modules/')) continue;
      const abs = path.join(REPO, file);
      if (!fs.existsSync(abs)) continue;
      for (const m of fs.readFileSync(abs, 'utf8').matchAll(SPEC)) {
        const target = path.posix.normalize(path.posix.join(path.posix.dirname(file), m[2]));
        if (trackedSet.has(target) && isExcluded(target)) broken.push(`${file} → ${target}`);
      }
    }
    assert.deepEqual(broken, [], 'add each target to KEEP in scripts/release/build-tarball.mjs, with why');
  });

  test('every KEEP file is tracked and inside an excluded folder', () => {
    for (const [p] of KEEP) {
      assert.ok(trackedSet.has(p), `${p} is not tracked`);
      assert.ok(isExcluded(p, []), `${p} is not inside an EXCLUDE folder; it ships anyway`);
    }
  });
});

describe('release notes', () => {
  test('parses conventional commits, scope and breaking marks; drops the rest', () => {
    const c = parseCommits([
      'a1\x1ffeat(install): release layout\x1f',
      'b2\x1ffix!: drop the old flag\x1f',
      'c3\x1fperf: faster\x1fBREAKING CHANGE: config moved',
      'd4\x1fWIP random\x1f',
    ]);
    assert.deepEqual(
      c.map((x) => [x.type, x.scope, x.breaking]),
      [
        ['feat', 'install', false],
        ['fix', null, true],
        ['perf', null, true],
      ],
    );
  });

  test('wip commits are listed with the features; install names the one-liner', () => {
    const md = renderNotes({
      version: '8.0.2',
      since: 'v8.0.1',
      commits: [{ sha: 'b1', type: 'wip', scope: 'bootstrap', subject: 'coding-install.sh', breaking: false }],
    });
    assert.match(md, /### Features\n\n- \*\*bootstrap:\*\* coding-install\.sh \(b1\)/);
    assert.match(md, /releases\/latest\/download\/coding-install\.sh \| bash/);
    assert.match(md, /coding update --rollback/);
  });

  test('render: sections, breaking first, long lists capped', () => {
    const commits = [
      { sha: 'a', type: 'feat', scope: 'x', subject: 'one', breaking: true },
      ...Array.from({ length: 70 }, (_, i) => ({ sha: `f${i}`, type: 'fix', scope: null, subject: `fix ${i}`, breaking: false })),
    ];
    const md = renderNotes({ version: '8.0.0', since: 'v7.6', sinceIsMilestone: true, commits });
    assert.match(md, /First release of the 8\.x line\. Changes since the v7\.6 milestone\./);
    assert.ok(md.indexOf('### Breaking changes') < md.indexOf('### Features'));
    assert.match(md, /…and 10 more/);
    assert.match(md, /ghcr\.io\/fwornle\/coding-services:8\.0\.0/);
  });

  test('other conventional types are listed after the main sections; the version bump is not', () => {
    // 8.2.3 was made only of ci/install/hooks commits, and its notes listed nothing.
    const md = renderNotes({
      version: '8.2.3',
      since: 'v8.2.2',
      commits: [
        { sha: 'c1', type: 'ci', scope: 'release', subject: 're-run starved jobs', breaking: false },
        { sha: 'i1', type: 'install', scope: null, subject: 'offer actionlint', breaking: false },
        { sha: 'x1', type: 'fix', scope: 'hook', subject: 'a fix', breaking: false },
        { sha: 'r1', type: 'chore', scope: 'release', subject: '8.2.3', breaking: false },
      ],
    });
    assert.match(md, /### Other changes\n\n- \*\*ci\(release\):\*\* re-run starved jobs \(c1\)\n- \*\*install:\*\* offer actionlint \(i1\)\n\n/);
    assert.ok(md.indexOf('### Fixes') < md.indexOf('### Other changes'));
    assert.ok(md.indexOf('### Other changes') < md.indexOf('### Install'));
    assert.doesNotMatch(md, /8\.2\.3 \(r1\)/);
  });

  test('a release of only feat/fix/perf has no Other changes section', () => {
    const md = renderNotes({
      version: '8.2.4',
      since: 'v8.2.3',
      commits: [{ sha: 'f1', type: 'feat', scope: null, subject: 'x', breaking: false }],
    });
    assert.doesNotMatch(md, /Other changes/);
  });

  test('previous release ignores milestone tags below the line, and the version itself', () => {
    assert.equal(previousRelease(repo, '8.0.0'), null);
    git(repo, 'tag', 'v8.0.0');
    git(repo, 'tag', 'v8.1.0');
    assert.equal(previousRelease(repo, '8.1.0'), 'v8.0.0');
    assert.equal(previousRelease(repo, '8.2.0'), 'v8.1.0');
    git(repo, 'tag', '-d', 'v8.0.0', 'v8.1.0');
  });

  test('first release counts from the last milestone tag', () => {
    const md = buildNotes({ repo, version: '8.0.0' });
    assert.match(md, /since the v7\.6 milestone/);
    assert.match(md, /\*\*lib:\*\* add sub/);
    assert.doesNotMatch(md, /initial/);
  });

  test('re-run on the own tagged commit of the release still counts from the milestone', () => {
    git(repo, 'tag', 'v8.0.0');
    try {
      assert.match(buildNotes({ repo, version: '8.0.0' }), /since the v7\.6 milestone/);
    } finally {
      git(repo, 'tag', '-d', 'v8.0.0');
    }
  });
});

test('the ontology the Performance tab reads ships', () => {
  // lib/experiments/store.mjs opens it on every /api/experiments request; without
  // it the tab answered HTTP 500 on every release install.
  for (const f of ['upper.json', 'experiment-ontology.json']) {
    assert.equal(isExcluded(`config/ontologies-experiment/${f}`), false, f);
  }
});
