/**
 * Incremental installs (scripts/lib/install-state.sh + run_step in install.sh).
 *
 * A re-run of install.sh skips a step that finished cleanly before, as long as
 * its inputs (lockfiles, git HEADs, Node major, selected features, the step's
 * own code) did not change and its outputs still exist. --redo and --clean
 * force it; a step that ended in a warning is not recorded.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdtempSync, mkdirSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const LIB = path.join(REPO, 'scripts', 'lib', 'install-state.sh');
const runStep = readFileSync(path.join(REPO, 'install.sh'), 'utf8')
  .match(/^run_step\(\) \{[\s\S]*?^\}$/m)?.[0];

/** A fake code root with the files install_node_dependencies reads and writes. */
function fixture() {
  const dir = mkdtempSync(path.join(tmpdir(), 'install-state-'));
  const repo = path.join(dir, 'repo');
  mkdirSync(path.join(repo, 'node_modules'), { recursive: true });
  writeFileSync(path.join(repo, 'package.json'), '{"name":"x"}');
  writeFileSync(path.join(repo, 'package-lock.json'), '{"lockfileVersion":3}');
  return { dir, repo, state: path.join(dir, 'state.tsv'), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/**
 * Run bash with the library sourced, stub helpers and a stub step. The step
 * appends to $STEP_LOG, so the caller sees whether it ran. Returns stdout.
 */
function bash(fx, body, env = {}) {
  const script = `
set -euo pipefail
info() { echo "INFO $*"; }; success() { :; }; warning() { echo "WARN $*"; }
INSTALLATION_WARNINGS=(); INSTALLATION_FAILURES=()
CODING_REPO="$FX_REPO"; ACTIVE_FEATURES="harness"
source "$FX_LIB"
install_node_dependencies() { echo ran >> "$STEP_LOG"; \${STEP_EXTRA:-:}; }
${runStep}
${body}`;
  return execFileSync('bash', ['-c', script], {
    encoding: 'utf8',
    env: {
      ...process.env, FX_REPO: fx.repo, FX_LIB: LIB,
      CODING_INSTALL_STATE_FILE: fx.state, STEP_LOG: path.join(fx.dir, 'step.log'), ...env,
    },
  });
}

const runs = (fx) => (existsSync(path.join(fx.dir, 'step.log'))
  ? readFileSync(path.join(fx.dir, 'step.log'), 'utf8').trim().split('\n').length : 0);

test('run_step is found in install.sh and consults the step record', () => {
  assert.ok(runStep, 'run_step() not found in install.sh');
  assert.match(runStep, /install_step_is_current/);
});

test('a second run skips a step that finished cleanly with the same inputs', () => {
  const fx = fixture();
  try {
    bash(fx, 'run_step install_node_dependencies');
    const out = bash(fx, 'run_step install_node_dependencies; echo "skipped=${INSTALL_SKIPPED_STEPS[*]-}"');
    assert.equal(runs(fx), 1);
    assert.match(out, /skipped=install_node_dependencies/);
    assert.match(out, /--redo install_node_dependencies/);
  } finally { fx.cleanup(); }
});

test('a changed lockfile makes the step run again', () => {
  const fx = fixture();
  try {
    bash(fx, 'run_step install_node_dependencies');
    writeFileSync(path.join(fx.repo, 'package-lock.json'), '{"lockfileVersion":3,"changed":true}');
    bash(fx, 'run_step install_node_dependencies');
    assert.equal(runs(fx), 2);
  } finally { fx.cleanup(); }
});

test('a deleted output (node_modules) makes the step run again', () => {
  const fx = fixture();
  try {
    bash(fx, 'run_step install_node_dependencies');
    rmSync(path.join(fx.repo, 'node_modules'), { recursive: true });
    bash(fx, 'run_step install_node_dependencies');
    assert.equal(runs(fx), 2);
  } finally { fx.cleanup(); }
});

test('a different selection of features makes the step run again', () => {
  const fx = fixture();
  try {
    bash(fx, 'run_step install_node_dependencies');
    bash(fx, 'ACTIVE_FEATURES="everything"; run_step install_node_dependencies');
    assert.equal(runs(fx), 2);
  } finally { fx.cleanup(); }
});

test('a change to the step itself makes it run again', () => {
  const fx = fixture();
  try {
    bash(fx, 'run_step install_node_dependencies');
    bash(fx, 'install_node_dependencies() { echo ran >> "$STEP_LOG"; echo changed >/dev/null; }; run_step install_node_dependencies');
    assert.equal(runs(fx), 2);
  } finally { fx.cleanup(); }
});

test('--redo and --clean force the step', () => {
  const fx = fixture();
  try {
    bash(fx, 'run_step install_node_dependencies');
    bash(fx, 'INSTALL_REDO=" install_node_dependencies"; run_step install_node_dependencies');
    bash(fx, 'INSTALL_CLEAN=true; run_step install_node_dependencies');
    assert.equal(runs(fx), 3);
  } finally { fx.cleanup(); }
});

test('a step that added a warning is not recorded, so it runs again', () => {
  const fx = fixture();
  try {
    bash(fx, 'run_step install_node_dependencies', { STEP_EXTRA: 'eval INSTALLATION_WARNINGS+=(w)' });
    bash(fx, 'run_step install_node_dependencies');
    assert.equal(runs(fx), 2);
  } finally { fx.cleanup(); }
});

test('a failing step is not recorded and lands in the failures', () => {
  const fx = fixture();
  try {
    const out = bash(fx, 'run_step install_node_dependencies; echo "failures=${#INSTALLATION_FAILURES[@]}"',
      { STEP_EXTRA: 'false' });
    assert.match(out, /failures=1/);
    bash(fx, 'run_step install_node_dependencies');
    assert.equal(runs(fx), 2);
  } finally { fx.cleanup(); }
});

test('a step without a spec is never skipped', () => {
  const fx = fixture();
  try {
    const body = 'other_step() { echo ran >> "$STEP_LOG"; }; run_step other_step; run_step other_step';
    bash(fx, body);
    assert.equal(runs(fx), 2);
  } finally { fx.cleanup(); }
});

test('install_is_rerun is false before the first record and after --clean', () => {
  const fx = fixture();
  try {
    assert.match(bash(fx, 'install_is_rerun && echo yes || echo no'), /no/);
    bash(fx, 'run_step install_node_dependencies');
    assert.match(bash(fx, 'install_is_rerun && echo yes || echo no'), /yes/);
    assert.match(bash(fx, 'INSTALL_CLEAN=true; install_is_rerun && echo yes || echo no'), /no/);
  } finally { fx.cleanup(); }
});

test('--clean removes the record and the node_modules the installer manages, nothing else', () => {
  const fx = fixture();
  try {
    mkdirSync(path.join(fx.repo, 'integrations', 'semantic-analysis', 'node_modules'), { recursive: true });
    mkdirSync(path.join(fx.repo, 'integrations', 'other', 'node_modules'), { recursive: true });
    bash(fx, 'run_step install_node_dependencies');
    bash(fx, 'install_clean_state');
    assert.equal(existsSync(fx.state), false);
    assert.equal(existsSync(path.join(fx.repo, 'node_modules')), false);
    assert.equal(existsSync(path.join(fx.repo, 'integrations', 'semantic-analysis', 'node_modules')), false);
    assert.equal(existsSync(path.join(fx.repo, 'integrations', 'other', 'node_modules')), true);
  } finally { fx.cleanup(); }
});

test('the record is per code root', () => {
  const fx = fixture();
  try {
    const a = bash(fx, 'unset CODING_INSTALL_STATE_FILE; install_state_file').trim();
    const b = bash(fx, 'unset CODING_INSTALL_STATE_FILE; CODING_REPO=/other/root; install_state_file').trim();
    assert.notEqual(a, b);
    assert.match(a, /\.coding\/install-state\/\d+\.tsv$/);
  } finally { fx.cleanup(); }
});
