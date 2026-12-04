/**
 * scripts/release/starved-jobs.mjs: only runner starvation is retried, never a
 * real failure. The fixtures are the shapes of release run 47366297272.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { classify, isStarved } from '../../scripts/release/starved-jobs.mjs';

const ok = (name) => ({ name, conclusion: 'success', runner_name: 'GitHub Actions 1', steps: [{ name: 'x' }] });
const starved = (name) => ({ name, conclusion: 'cancelled', runner_name: '', steps: [] });
const skipped = (name) => ({ name, conclusion: 'skipped', runner_name: null, steps: [] });
const red = (name) => ({ name, conclusion: 'failure', runner_name: 'GitHub Actions 2', steps: [{ name: 'x' }] });

test('a starved macOS job with publish skipped is a rerun', () => {
  const r = classify([ok('plan'), ok('tarball'), starved('lite / portability (macos-latest)'), skipped('publish')]);
  assert.equal(r.verdict, 'rerun');
  assert.deepEqual(r.starved, ['lite / portability (macos-latest)']);
});

test('a real failure is never retried, even next to a starved job', () => {
  const r = classify([starved('lite / portability (macos-latest)'), red('install-test'), skipped('publish')]);
  assert.equal(r.verdict, 'failed');
  assert.deepEqual(r.failed, ['install-test']);
});

test('a job cancelled after it got a runner is a failure, not starvation', () => {
  const timedOut = { name: 'images (amd64)', conclusion: 'cancelled', runner_name: 'GitHub Actions 3', steps: [{ name: 'build' }] };
  assert.equal(isStarved(timedOut), false);
  assert.equal(classify([timedOut]).verdict, 'failed');
});

test('a green run needs nothing', () => {
  assert.equal(classify([ok('plan'), skipped('publish')]).verdict, 'ok');
});

test('the CLI prints the verdict, then the starved jobs', () => {
  const script = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../scripts/release/starved-jobs.mjs');
  const out = execFileSync('node', [script], {
    input: JSON.stringify({ jobs: [ok('plan'), starved('lite / browser-openers (macos-latest)'), skipped('publish')] }),
    encoding: 'utf8',
  });
  assert.equal(out, 'rerun\nlite / browser-openers (macos-latest)\n');
});
