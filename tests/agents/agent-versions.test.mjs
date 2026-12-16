// tests/agents/agent-versions.test.mjs — agent CLI minimum versions (lib/agents/agent-versions.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { MIN_VERSIONS, parseVersion, compareVersions, belowMinimum, shortfallLine } from '../../lib/agents/agent-versions.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CLI = path.join(ROOT, 'lib/agents/agent-versions.mjs');

test('parseVersion reads the first x.y.z of --version output', () => {
  assert.deepEqual(parseVersion('1.15.13\n'), [1, 15, 13]);
  assert.deepEqual(parseVersion('GitHub Copilot CLI 1.0.81.\nRun copilot --help'), [1, 0, 81]);
  assert.equal(parseVersion('unknown'), null);
  assert.equal(parseVersion(undefined), null);
});

test('compareVersions orders numerically, not as text', () => {
  assert.ok(compareVersions([1, 9, 0], [1, 17, 0]) < 0);
  assert.ok(compareVersions([1, 17, 0], [1, 17, 0]) === 0);
  assert.ok(compareVersions([2, 0, 0], [1, 99, 99]) > 0);
});

test('belowMinimum: opencode before 1.17.0 and copilot before 1.0.93 fall short; newer, unknown or unlisted do not', () => {
  assert.deepEqual(MIN_VERSIONS.opencode.min, [1, 17, 0]);
  const s = belowMinimum('opencode', [1, 16, 2]);
  assert.equal(s.agent, 'opencode');
  assert.match(shortfallLine(s, '/x/opencode'), /^opencode 1\.16\.2 \(\/x\/opencode\) is below 1\.17\.0: `opencode run` exits before printing the answer/);
  assert.equal(belowMinimum('opencode', [1, 17, 0]), null);
  assert.ok(belowMinimum('copilot', [1, 0, 81]));
  assert.equal(belowMinimum('copilot', [1, 0, 93]), null);
  assert.equal(belowMinimum('opencode', null), null);
  assert.equal(belowMinimum('claude', [0, 0, 1]), null);
});

function stubBin(dir, name, version) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, `#!/bin/sh\necho ${version}\n`);
  fs.chmodSync(file, 0o755);
  return file;
}

test('check: one warning line for an old binary, silent for a new or missing one, always exit 0', { skip: process.platform === 'win32' && 'POSIX stub binaries' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-versions-'));
  try {
    const run = (...args) => spawnSync(process.execPath, [CLI, 'check', ...args], { encoding: 'utf8' });
    const old = run('opencode', stubBin(dir, 'old-opencode', '1.15.13'));
    assert.equal(old.status, 0);
    assert.equal(old.stdout, '');
    assert.equal(old.stderr.trim().split('\n').length, 1);
    assert.match(old.stderr, /opencode 1\.15\.13 .* is below 1\.17\.0/);
    const current = run('opencode', stubBin(dir, 'new-opencode', '1.19.6'));
    assert.equal(current.status, 0);
    assert.equal(current.stderr, '');
    const missing = run('opencode', path.join(dir, 'nope'));
    assert.equal(missing.status, 0);
    assert.equal(missing.stderr, '');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
