// tests/experiments/run-dirs.test.mjs — where runs live, and the containment check the
// coordinator and both executors share.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';

const HOME = path.resolve('/tmp/run-dirs-home');
process.env.CODING_DATA_HOME = HOME;
const REPO = path.resolve(import.meta.dirname, '..', '..');
const {
  experimentsRoot, isContainedRunDir, resolveRunDir, runRestoresRoot, runsRoot, seamRunDir,
} = await import('../../lib/experiments/run-dirs.mjs');

test('the coding repo keeps its runs in the runtime folder, another root keeps its own', () => {
  assert.equal(experimentsRoot(), path.join(HOME, 'var', 'experiments'));
  assert.equal(experimentsRoot(REPO), path.join(HOME, 'var', 'experiments'));
  assert.equal(experimentsRoot('/tmp/other'), '/tmp/other/.data/experiments');
  assert.equal(runRestoresRoot('/tmp/other'), '/tmp/other/.data/run-restores');
  assert.equal(runsRoot('kgbench'), path.join(HOME, 'var', 'kgbench', 'runs'));
});

test('a seam value names the same run on both sides', () => {
  for (const kind of ['experiments', 'kgbench']) {
    assert.equal(resolveRunDir(kind, seamRunDir(kind, 'r1')), path.join(runsRoot(kind), 'r1'));
    assert.equal(resolveRunDir(kind, path.join(runsRoot(kind), 'r1')), path.join(runsRoot(kind), 'r1'));
  }
});

test('anything outside the runs folder of that kind is refused', () => {
  for (const bad of ['../../tmp/pwn', '/tmp/pwn', 'experiments/runs/../../dolt', 'experiments/runs-evil/x',
    'kgbench/runs/r1', '.data/experiments/runs/r1', '', null, undefined, 7]) {
    assert.equal(isContainedRunDir('experiments', bad), false, String(bad));
  }
  assert.throws(() => resolveRunDir('experiments', '../x'), /escapes/);
});

test('no code builds a run folder inside the repo by hand', () => {
  let hits = '';
  try {
    hits = execFileSync('git', ['grep', '-nE', String.raw`(^|[^<])\.data/(experiments|kgbench|run-restores)/|'\.data', *'(experiments|kgbench|run-restores)'`,
      '--', 'lib', 'scripts', 'src', 'bin'], { cwd: REPO, encoding: 'utf8' });
  } catch (err) {
    if (err.status !== 1) throw err; // 1 = no match
  }
  const left = hits.split('\n').filter((l) => l && !l.startsWith('lib/experiments/run-dirs.mjs:')
    && !/:\s*(\/\/|\*|#)/.test(l));
  assert.deepEqual(left, []);
});
