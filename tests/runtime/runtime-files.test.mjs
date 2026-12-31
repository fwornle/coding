/**
 * The host daemons' logs and state live in the data home, not in the checkout:
 * the size limit on the logs (lib/runtime/trim-logs.mjs) and the one-time move of
 * this machine's old files (lib/runtime/move-out-of-repo.mjs).
 */
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { trimLogs } from '../../lib/runtime/trim-logs.mjs';
import { CACHES, LOG_FILES, moveCaches, moveDaemonFiles, moveEvalData, moveRunData, moveWorkflowData, STATE_FILES, WORKFLOW_ITEMS } from '../../lib/runtime/move-out-of-repo.mjs';
import { agentSessionsDir, CACHE_DIRS, cacheDir, evalDir, kgbenchDir, logsDir, retiredLevelDbDirs, stateDir, workflowDir } from '../../lib/paths/index.mjs';
import { armDir, checkDir, disarmDir } from '../../lib/health/retired-leveldb.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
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

  test('the log folder, the weekly marks and the session records move too', () => {
    const { repoRoot, opts, old } = setup();
    fs.mkdirSync(old('logs'));
    fs.mkdirSync(old('agent-sessions'));
    fs.writeFileSync(old('logs/semantic-analysis-2026-12-30.log'), 'a\n');
    fs.writeFileSync(old('last-verification-coding.iso'), '2026-12-31');
    fs.writeFileSync(old('agent-sessions/s1.json'), '{}');
    moveDaemonFiles({ repoRoot, ...opts });
    assert.deepEqual(fs.readdirSync(path.join(repoRoot, '.data')), []);
    assert.equal(fs.readFileSync(path.join(stateDir(opts), 'last-verification-coding.iso'), 'utf8'), '2026-12-31');
    assert.deepEqual(fs.readdirSync(agentSessionsDir(opts)), ['s1.json']);

    // An old container that still ran wrote the old place once more.
    fs.mkdirSync(old('logs'));
    fs.writeFileSync(old('logs/semantic-analysis-2026-12-30.log'), 'b\n');
    moveDaemonFiles({ repoRoot, ...opts });
    assert.equal(fs.readFileSync(path.join(logsDir(opts), 'semantic-analysis-2026-12-30.log'), 'utf8'), 'a\nb\n');
    assert.equal(fs.existsSync(old('logs')), false);
  });

  test('a fresh install has nothing to move', () => {
    const { opts } = setup();
    assert.deepEqual(moveDaemonFiles({ repoRoot: path.join(root, 'empty'), ...opts }), []);
  });
});

test('no code names the old place of a moved file', () => {
  const names = [...STATE_FILES, ...LOG_FILES, ...WORKFLOW_ITEMS, 'agent-sessions', 'logs'].map((n) => n.replaceAll('.', '\\.'));
  const old = `\\.data(/|['"], *['"])(${names.join('|')})(['"/\`]|$)`;
  const r = spawnSync('git', ['grep', '-nE', '--recurse-submodules', old, '--', '*.js', '*.mjs', '*.cjs', '*.ts', '*.tsx', '*.sh', 'bin', 'docker',
    ':!tests', ':!*.test.*', ':!.planning', ':!lib/km-core', ':!integrations/constraint-monitor/src/stdio-proxy.js', ':!integrations/semantic-analysis/src/data-paths.ts'],
  { cwd: REPO, encoding: 'utf8' });
  assert.ok(r.status === 0 || r.status === 1, r.stderr);
  assert.equal(r.stdout, '');
});

test('nothing under .data/ is committed: what ships is in config/', () => {
  assert.equal(spawnSync('git', ['ls-files', '.data'], { cwd: REPO, encoding: 'utf8' }).stdout, '');
});

describe('moveWorkflowData', () => {
  test('moves the workflow files, leaves the rest, and the last write wins', () => {
    const dataDir = path.join(root, 'repo', '.data');
    const opts = { dataHome: path.join(root, 'home'), env: {} };
    const write = (rel, text, ageS = 0) => {
      const file = path.join(dataDir, rel);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text);
      const t = Date.now() / 1000 - ageS;
      fs.utimesSync(file, t, t);
    };
    const now = (rel) => fs.readFileSync(path.join(workflowDir(opts), rel), 'utf8');
    write('workflow-progress.json', 'running', 100);
    write('workflow-reports/a.md', 'a');
    write('ontologies/upper.json', 'shipped');
    assert.deepEqual(moveWorkflowData({ dataDir, ...opts }), ['workflow-progress.json', 'workflow-reports']);
    assert.deepEqual(fs.readdirSync(dataDir), ['ontologies']);

    write('workflow-progress.json', 'completed');
    write('workflow-reports/b.md', 'b');
    moveWorkflowData({ dataDir, ...opts });
    assert.equal(now('workflow-progress.json'), 'completed');
    assert.equal(now('workflow-reports/a.md') + now('workflow-reports/b.md'), 'ab');
    assert.deepEqual(moveWorkflowData({ dataDir, ...opts }), []);
    assert.deepEqual(moveWorkflowData({ dataDir: path.join(root, 'none'), ...opts }), []);
  });
});

describe('moveEvalData', () => {
  const write = (file, text, ageS = 0) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    const t = Date.now() / 1000 - ageS;
    fs.utimesSync(file, t, t);
  };

  test('moves the output, leaves the shipped files, and merges on a second pass', () => {
    const repoRoot = path.join(root, 'repo');
    const opts = { dataHome: path.join(root, 'home'), env: {} };
    const old = (...p) => path.join(repoRoot, '.data', ...p);
    const now = (name, ...p) => path.join(evalDir(name, opts), ...p);
    write(old('kb-eval', 'baselines', 'coding.json'), 'shipped');
    write(old('kb-eval', 'runs', 'a.json'), 'a');
    write(old('retrieval-captures', 's.jsonl'), '1\n');
    write(old('experiments', 'runs', 'x'), 'not in this step');

    assert.deepEqual(moveEvalData({ repoRoot, ...opts }), ['kb-eval', 'retrieval-captures']);
    assert.equal(fs.readFileSync(now('kb-eval', 'runs', 'a.json'), 'utf8'), 'a');
    assert.deepEqual(fs.readdirSync(old()).sort(), ['experiments', 'kb-eval']);
    assert.deepEqual(fs.readdirSync(old('kb-eval')), ['baselines']);

    write(old('kb-eval', 'runs', 'a.json'), 'older', 100);
    write(old('kb-eval', 'runs', 'b.json'), 'b');
    assert.deepEqual(moveEvalData({ repoRoot, ...opts }), ['kb-eval']);
    assert.equal(fs.readFileSync(now('kb-eval', 'runs', 'a.json'), 'utf8'), 'a', 'the newer file stays');
    assert.equal(fs.readFileSync(now('kb-eval', 'runs', 'b.json'), 'utf8'), 'b');
    assert.deepEqual(moveEvalData({ repoRoot, ...opts }), []);
  });

  test('an unknown folder name throws', () => {
    assert.throws(() => evalDir('kb-evals'), /unknown folder/);
  });
});

describe('moveRunData', () => {
  const setup = () => {
    const repoRoot = path.join(root, 'repo');
    const opts = { dataHome: path.join(root, 'home'), env: {} };
    const put = (rel, text) => {
      const file = path.join(repoRoot, '.data', rel);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text);
    };
    return { repoRoot, opts, put };
  };

  test('moves runs, and the retired LevelDB without unlocking or touching it', () => {
    const { repoRoot, opts, put } = setup();
    put('experiments/runs/r1/progress.json', '{"overall":"complete"}');
    put('experiments/leveldb/CURRENT', 'x');
    put('kgbench/runs/k1/results.jsonl', '{}\n');
    armDir(path.join(repoRoot, '.data', 'experiments', 'leveldb'));

    assert.deepEqual(moveRunData({ repoRoot, ...opts }), { moved: ['experiments', 'kgbench'], busy: [] });
    assert.deepEqual(fs.readdirSync(path.join(repoRoot, '.data')), []);
    assert.equal(fs.readFileSync(path.join(kgbenchDir(opts), 'runs', 'k1', 'results.jsonl'), 'utf8'), '{}\n');
    const retired = retiredLevelDbDirs(opts).find((d) => d.id === 'experiments').dir;
    assert.equal(checkDir(retired).state, 'armed');
    disarmDir(retired);
    assert.deepEqual(moveRunData({ repoRoot, ...opts }), { moved: [], busy: [] });
  });

  test('leaves a folder with a live run, by either way a run records its process', () => {
    const { repoRoot, opts, put } = setup();
    put('kgbench/runs/k1/supervise.pid', `${process.pid}\n`);
    put('experiments/runs/r1/progress.json', '{"overall":"running"}');
    put('experiments/runs/r1/run.json', JSON.stringify({ pid: process.pid }));
    assert.deepEqual(moveRunData({ repoRoot, ...opts }), { moved: [], busy: ['experiments', 'kgbench'] });

    put('kgbench/runs/k1/supervise.pid', '');
    put('experiments/runs/r1/progress.json', '{"overall":"complete"}');
    assert.deepEqual(moveRunData({ repoRoot, ...opts }).moved, ['experiments', 'kgbench']);
  });
});

describe('caches', () => {
  test('every cache has an old name, and an unknown one throws', () => {
    assert.deepEqual(Object.keys(CACHES).sort(), [...CACHE_DIRS].sort());
    assert.throws(() => cacheDir('fastembed-cache'), /unknown folder/);
  });

  test('only the named ones move, and an empty or absent folder is no move', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'caches-'));
    try {
      const dataDir = path.join(tmp, '.data');
      const opts = { dataDir, dataHome: path.join(tmp, 'home'), env: {} };
      fs.mkdirSync(path.join(dataDir, 'graphify'), { recursive: true });
      fs.mkdirSync(path.join(dataDir, 'fastembed-cache'));
      fs.writeFileSync(path.join(dataDir, 'fastembed-cache', 'model.onnx'), 'm');
      fs.writeFileSync(path.join(dataDir, 'graphify', 'metadata.json'), '{}');
      assert.deepEqual(moveCaches({ ...opts, names: ['fastembed', 'codegraph'] }), {
        moved: [path.join(dataDir, 'fastembed-cache')], left: [], failed: [],
      });
      assert.ok(fs.existsSync(path.join(cacheDir('fastembed', opts), 'model.onnx')));
      assert.ok(fs.existsSync(path.join(dataDir, 'graphify', 'metadata.json')));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
