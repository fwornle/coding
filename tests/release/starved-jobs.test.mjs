/**
 * scripts/release/starved-jobs.mjs: a macOS job GitHub never gave a runner does
 * not block a release; everything else that did not pass does. The fixtures are
 * the shapes of release run 52490355641 (2026-12-29).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { classify, isStarved } from '../../scripts/release/starved-jobs.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const MAC = 'lite / platform (macos-latest)';
const WIN = 'lite / platform (windows-latest)';
const at = { created_at: '2026-12-29T09:23:15Z', completed_at: '2026-12-29T09:38:16Z' };
const ok = (name) => ({ name, conclusion: 'success', runner_name: 'GitHub Actions 1', steps: [{ name: 'x' }], ...at });
const starved = (name) => ({ name, conclusion: 'cancelled', runner_name: '', steps: [], ...at });
const red = (name) => ({ name, conclusion: 'failure', runner_name: 'GitHub Actions 2', steps: [{ name: 'x' }], ...at });

test('a starved macOS job does not block, and is named', () => {
  assert.deepEqual(classify([ok(WIN), starved(MAC)]), { verdict: 'ok-without-macos', starved: [MAC], failed: [] });
});

test('a macOS job that ran and failed blocks', () => {
  assert.equal(classify([ok(WIN), red(MAC)]).verdict, 'failed');
});

test('a real failure next to a starved macOS job blocks', () => {
  assert.deepEqual(classify([red(WIN), starved(MAC)]).failed, [WIN]);
});

test('only macOS is excused: a starved Windows job blocks', () => {
  assert.equal(classify([starved(WIN), ok(MAC)]).verdict, 'failed');
});

test('a job cancelled on a runner, or by a person while queued, is not starvation', () => {
  assert.equal(isStarved({ ...starved(MAC), runner_name: 'GitHub Actions 3', steps: [{ name: 'x' }] }), false);
  assert.equal(isStarved({ ...starved(MAC), completed_at: '2026-12-29T09:25:00Z' }), false);
});

test('no jobs, a skipped job and an unfinished job are not a pass', () => {
  assert.equal(classify([]).verdict, 'failed');
  assert.equal(classify([{ ...ok(MAC), conclusion: 'skipped' }]).verdict, 'failed');
  assert.equal(classify([{ ...ok(MAC), conclusion: null }]).verdict, 'failed');
});

test('all green is ok', () => {
  assert.equal(classify([ok(WIN), ok(MAC)]).verdict, 'ok');
});

test('the CLI judges the lite jobs only and exits 1 on a failure', () => {
  const run = (jobs) => spawnSync('node', [path.join(repo, 'scripts/release/starved-jobs.mjs')],
    { input: JSON.stringify({ jobs }), encoding: 'utf8' });
  const gates = { name: 'gates', conclusion: null, runner_name: 'GitHub Actions 4', steps: [] };
  const pass = run([gates, ok(WIN), starved(MAC)]);
  assert.equal(pass.status, 0, pass.stderr);
  assert.match(pass.stdout, /ok-without-macos/);
  assert.match(pass.stdout, /NOT CHECKED.*macos-latest/);
  assert.equal(run([gates, red(WIN)]).status, 1);
  assert.equal(run([gates]).status, 1);
});

test('a release needs one macOS runner, and nothing re-runs releases', () => {
  const lite = readFileSync(path.join(repo, '.github/workflows/cross-platform-lite.yml'), 'utf8');
  assert.equal(lite.match(/fromJSON\(needs\.changes\.outputs\.os\)/g).length, 1, 'one OS-matrix job');
  assert.equal(existsSync(path.join(repo, '.github/workflows/release-retry.yml')), false);
});
