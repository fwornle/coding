/**
 * The host daemons' logs and state live in the data home, not in the checkout:
 * the size limit on the logs (lib/runtime/trim-logs.mjs) and the one-time move of
 * the old files (lib/runtime/move-daemon-files.mjs).
 */
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { trimLogs } from '../../lib/runtime/trim-logs.mjs';
import { moveDaemonFiles } from '../../lib/runtime/move-daemon-files.mjs';
import { logsDir, stateDir } from '../../lib/paths/index.mjs';

let root;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'daemon-files-')); });
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

describe('trimLogs', () => {
  test('keeps the end of a large log, on whole lines, and leaves small ones alone', () => {
    const big = path.join(root, 'big.log');
    const lines = Array.from({ length: 1000 }, (_, i) => `line ${i}`);
    fs.writeFileSync(big, `${lines.join('\n')}\n`);
    fs.writeFileSync(path.join(root, 'small.log'), 'x\n');
    fs.writeFileSync(path.join(root, 'state.json'), 'y'.repeat(5000));

    const { trimmed, failed } = trimLogs({ dir: root, maxBytes: 2000, keepBytes: 500 });
    assert.deepEqual(failed, []);
    assert.deepEqual(trimmed.map((t) => path.basename(t.file)), ['big.log']);
    const left = fs.readFileSync(big, 'utf8').trimEnd().split('\n');
    assert.match(left[0], /^\[trim-logs\]/);
    assert.equal(left.at(-1), 'line 999');
    assert.ok(left.slice(1).every((l) => lines.includes(l)), 'no half line');
    assert.equal(fs.readFileSync(path.join(root, 'small.log'), 'utf8'), 'x\n');
    assert.equal(fs.statSync(path.join(root, 'state.json')).size, 5000);
  });

  test('a daemon that holds the log open keeps writing to it, right after the kept part', () => {
    const file = path.join(root, 'live.log');
    const fd = fs.openSync(file, 'a');
    try {
      fs.writeSync(fd, 'old line\n'.repeat(1000));
      trimLogs({ dir: root, maxBytes: 2000, keepBytes: 500 });
      fs.writeSync(fd, 'new line\n');
    } finally {
      fs.closeSync(fd);
    }
    const text = fs.readFileSync(file, 'utf8');
    assert.ok(text.endsWith('old line\nnew line\n'));
    assert.ok(!text.includes('\0'), 'no hole where the old end was');
  });

  test('a missing folder is nothing to trim', () => {
    assert.deepEqual(trimLogs({ dir: path.join(root, 'none') }), { trimmed: [], failed: [] });
  });
});

describe('moveDaemonFiles', () => {
  const setup = () => {
    const repoRoot = path.join(root, 'repo');
    const opts = { dataHome: path.join(root, 'home'), env: {} };
    fs.mkdirSync(path.join(repoRoot, '.data'), { recursive: true });
    return { repoRoot, opts, old: (n) => path.join(repoRoot, '.data', n) };
  };

  test('moves state and logs, and nothing else', () => {
    const { repoRoot, opts, old } = setup();
    fs.writeFileSync(old('sub-agent-live-state-opencode.json'), '{"cursor":1}');
    fs.writeFileSync(old('live-claude.log'), 'a\n');
    fs.writeFileSync(old('workflow-progress.json'), '{}');
    moveDaemonFiles({ repoRoot, ...opts });
    assert.deepEqual(fs.readdirSync(path.join(repoRoot, '.data')), ['workflow-progress.json']);
    assert.equal(fs.readFileSync(path.join(stateDir(opts), 'sub-agent-live-state-opencode.json'), 'utf8'), '{"cursor":1}');
    assert.equal(fs.readFileSync(path.join(logsDir(opts), 'live-claude.log'), 'utf8'), 'a\n');
  });

  test('second pass: the newer state wins, a log leftover is appended', () => {
    const { repoRoot, opts, old } = setup();
    fs.writeFileSync(old('sub-agent-sweep-state.json'), 'first');
    fs.writeFileSync(old('live-claude.log'), 'a\n');
    moveDaemonFiles({ repoRoot, ...opts });
    const state = path.join(stateDir(opts), 'sub-agent-sweep-state.json');

    fs.writeFileSync(old('sub-agent-sweep-state.json'), 'stale');
    fs.utimesSync(old('sub-agent-sweep-state.json'), 1, 1);
    fs.writeFileSync(old('live-claude.log'), 'b\n');
    moveDaemonFiles({ repoRoot, ...opts });
    assert.equal(fs.readFileSync(state, 'utf8'), 'first');
    assert.equal(fs.readFileSync(path.join(logsDir(opts), 'live-claude.log'), 'utf8'), 'a\nb\n');

    fs.writeFileSync(old('sub-agent-sweep-state.json'), 'newer');
    const later = Date.now() / 1000 + 10;
    fs.utimesSync(old('sub-agent-sweep-state.json'), later, later);
    moveDaemonFiles({ repoRoot, ...opts });
    assert.equal(fs.readFileSync(state, 'utf8'), 'newer');
    assert.deepEqual(fs.readdirSync(path.join(repoRoot, '.data')), []);
  });

  test('a fresh install has nothing to move', () => {
    const { opts } = setup();
    assert.deepEqual(moveDaemonFiles({ repoRoot: path.join(root, 'empty'), ...opts }), []);
  });
});
