/**
 * Per-project feature overrides — `projects: { <id>: { observations: off } }`.
 *
 * A project can switch learning off for its own sessions (a staff-records repo,
 * a personal vault) while the machine keeps it on everywhere else. Driven
 * through explicit config paths so the developer's ~/.coding is never read.
 */

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const REPO = process.env.CODING_REPO || new URL('../..', import.meta.url).pathname;
const { loadFeatures, isEnabledFor, projectsWithout, FeatureConfigError } = require(join(REPO, 'lib/features/resolve.cjs'));

let dir;
const opts = () => ({
  repoConfigPath: join(dir, 'repo.yaml'),
  homeConfigPath: join(dir, 'home.yaml'),
  profilesPath: join(REPO, 'config', 'feature-profiles.yaml'),
  env: {},
  force: true,
});
const home = (text) => writeFileSync(join(dir, 'home.yaml'), text);

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'proj-feat-')); writeFileSync(join(dir, 'repo.yaml'), 'profile: full\n'); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test('a project can switch observations off; other projects keep it', () => {
  home('projects:\n  rec:\n    observations: off\n');
  assert.equal(isEnabledFor('observations', 'rec', opts()), false);
  assert.equal(isEnabledFor('observations', 'coding', opts()), true);
  assert.equal(isEnabledFor('observations', null, opts()), true);
  assert.deepEqual(projectsWithout('observations', opts()), ['rec']);
  // The machine-wide feature is untouched.
  assert.equal(loadFeatures(opts()).features.observations.enabled, true);
});

test('a project cannot turn on what the machine has off', () => {
  home('features:\n  observations: off\nprojects:\n  rec:\n    observations: on\n');
  assert.equal(isEnabledFor('observations', 'rec', opts()), false);
});

test('only project-scoped features are accepted', () => {
  home('projects:\n  rec:\n    llm-proxy: off\n');
  assert.throws(() => loadFeatures(opts()), FeatureConfigError);
  // The hot path never throws: a broken config resolves closed.
  assert.equal(isEnabledFor('observations', 'rec', opts()), false);
});

test('a project can switch its session log off, and then learns nothing either', () => {
  home('projects:\n  rec:\n    lsl: off\n');
  assert.equal(isEnabledFor('lsl', 'rec', opts()), false);
  assert.equal(isEnabledFor('observations', 'rec', opts()), false, 'observations need lsl, per project too');
  assert.equal(isEnabledFor('lsl', 'coding', opts()), true);
  assert.deepEqual(projectsWithout('lsl', opts()), ['rec']);
  assert.deepEqual(projectsWithout('observations', opts()), ['rec']);
});
