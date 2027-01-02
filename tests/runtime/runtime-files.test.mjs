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

import { dropOldFiles, trimLogs } from '../../lib/runtime/trim-logs.mjs';
import { CACHES, LOG_FILES, moveCaches, moveCheckoutFiles, moveDaemonFiles, moveEvalData, movePiSessions, moveRunData, moveWorkflowData, removeLaunchFiles, STATE_FILES, WORKFLOW_ITEMS } from '../../lib/runtime/move-out-of-repo.mjs';
import { agentSessionsDir, CACHE_DIRS, cacheDir, evalDir, featuresSnapshotFile, kgbenchDir, launchConfigDir, logsDir, piSessionsDir, promptTracesDir, retiredLevelDbDirs, stateDir, stateFile, statusLineDir, transcriptMonitorDir, workflowDir } from '../../lib/paths/index.mjs';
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

test('dropOldFiles deletes by age, files only', () => {
  const day = 24 * 3600;
  const write = (name, ageDays) => {
    const file = path.join(root, name);
    fs.writeFileSync(file, 'x'.repeat(10));
    const t = Date.now() / 1000 - ageDays * day;
    fs.utimesSync(file, t, t);
  };
  write('old.txt', 20);
  write('new.txt', 2);
  fs.mkdirSync(path.join(root, 'sub'));
  assert.deepEqual(dropOldFiles({ dir: root, keepDays: 14 }), { dropped: 1, freed: 10, failed: [] });
  assert.deepEqual(fs.readdirSync(root).sort(), ['new.txt', 'sub']);
  assert.equal(dropOldFiles({ dir: path.join(root, 'none') }).dropped, 0);
});

describe('moveCheckoutFiles', () => {
  const setup = () => {
    const repoRoot = path.join(root, 'repo');
    const opts = { dataHome: path.join(root, 'home'), env: {} };
    const put = (rel, text, ageS = 0) => {
      const file = path.join(repoRoot, rel);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text);
      const t = Date.now() / 1000 - ageS;
      fs.utimesSync(file, t, t);
      return file;
    };
    return { repoRoot, opts, put, read: (file) => fs.readFileSync(file, 'utf8') };
  };

  test('every folder goes to its place, and what is not known stays', () => {
    const { repoRoot, opts, put, read } = setup();
    put('.logs/health-coordinator.log', 'h\n');
    put('.logs/launch/s1.log', 'l\n');
    put('.logs/combined-status-line-cache-coding-w80.txt', 'line');
    put('.logs/model-context-limits.json', '{}');
    put('logs/semantic-analysis-prompt-1798099363249.txt', 'prompt');
    put('logs/live-logging.log', 'e\n');
    put('.health/coding-transcript-monitor-state.json', '{"cursor":1}');
    put('.health/verification-history/QUARANTINED.json', 'decoy');
    put('.observations/observations.db', 'decoy');
    put('.observations/consolidation-heartbeat.json', '{}');
    put('.pids/statusline-health-monitor.pid', '1');
    put('.services-running.json', '{}');

    const r = moveCheckoutFiles({ repoRoot, ...opts });
    assert.deepEqual(r, { moved: ['.logs (4)', 'logs (2)', '.health (1)', '.pids (1)', '.observations (1)', '.services-running.json'], failed: [] });
    assert.deepEqual(fs.readdirSync(repoRoot).sort(), ['.health', '.observations']);
    assert.deepEqual(fs.readdirSync(path.join(repoRoot, '.health')), ['verification-history']);
    assert.deepEqual(fs.readdirSync(path.join(repoRoot, '.observations')), ['observations.db']);
    assert.equal(read(path.join(logsDir(opts), 'launch', 's1.log')), 'l\n');
    assert.deepEqual(fs.readdirSync(statusLineDir(opts)).sort(), ['combined-status-line-cache-coding-w80.txt', 'model-context-limits.json']);
    assert.deepEqual(fs.readdirSync(promptTracesDir(opts)), ['semantic-analysis-prompt-1798099363249.txt']);
    assert.equal(read(path.join(transcriptMonitorDir(opts), 'coding-transcript-monitor-state.json')), '{"cursor":1}');
    assert.ok(fs.existsSync(stateFile('services-running.json', opts)));
    assert.deepEqual(moveCheckoutFiles({ repoRoot, ...opts }), { moved: [], failed: [] });
  });

  test('a service that still wrote the old place: its log is appended, the newer state wins', () => {
    const { repoRoot, opts, put, read } = setup();
    const cursor = path.join(transcriptMonitorDir(opts), 'x-transcript-monitor-state.json');
    put('.logs/etm-x.log', 'a\n');
    put('.health/x-transcript-monitor-state.json', 'first', 100);
    moveCheckoutFiles({ repoRoot, ...opts });
    put('.logs/etm-x.log', 'b\n');
    put('.health/x-transcript-monitor-state.json', 'stale', 200);
    moveCheckoutFiles({ repoRoot, ...opts });
    assert.equal(read(path.join(logsDir(opts), 'etm-x.log')), 'a\nb\n');
    assert.equal(read(cursor), 'first');
    put('.health/x-transcript-monitor-state.json', 'newer');
    moveCheckoutFiles({ repoRoot, ...opts });
    assert.equal(read(cursor), 'newer');
  });

  test('violations of a hook that already writes the new place are added to the history', () => {
    const { repoRoot, opts, put, read } = setup();
    const v = (id, day) => ({ id, timestamp: `2026-12-${day}T00:00:00Z` });
    put('.mcp-sync/violation-history.json', JSON.stringify({ violations: [v('a', '01'), v('b', '02')] }), 100);
    const now = stateFile('violation-history.json', opts);
    fs.mkdirSync(path.dirname(now), { recursive: true });
    fs.writeFileSync(now, JSON.stringify({ violations: [v('c', '03'), v('b', '02')] }));
    moveCheckoutFiles({ repoRoot, ...opts });
    assert.deepEqual(JSON.parse(read(now)).violations.map((x) => x.id), ['a', 'b', 'c']);
    assert.equal(fs.existsSync(path.join(repoRoot, '.mcp-sync')), false);

    put('.mcp-sync/violation-history.json', 'cut off');
    assert.equal(moveCheckoutFiles({ repoRoot, ...opts }).failed.length, 1, 'an unreadable file is reported and kept');
    assert.equal(JSON.parse(read(now)).violations.length, 3);
  });

  test("pi's sessions leave an idle project, and wait in one that was used today", () => {
    const { opts } = setup();
    const session = (project, ageS) => {
      const file = path.join(root, project, '.observations', 'pi-sessions', 's.jsonl');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, '{}\n');
      const t = Date.now() / 1000 - ageS;
      fs.utimesSync(file, t, t);
      return path.join(root, project);
    };
    const idle = session('idle', 3 * 24 * 3600);
    const live = session('live', 60);
    assert.deepEqual(movePiSessions({ projects: [idle, live, path.join(root, 'none')], ...opts }), { moved: [idle], busy: [live] });
    assert.equal(fs.existsSync(path.join(idle, '.observations')), false);
    assert.deepEqual(fs.readdirSync(piSessionsDir(idle, opts)), ['s.jsonl']);
    assert.ok(fs.existsSync(path.join(live, '.observations', 'pi-sessions', 's.jsonl')));
    assert.notEqual(piSessionsDir('/a/b', opts), piSessionsDir('/a/c', opts));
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

test('no code names a runtime folder of the checkout', () => {
  const old = `(['"/]|repo[}a-zA-Z_]*/)\\.(logs|health|mcp-sync|pids|services-running\\.json|live-process-registry\\.json)(['"/\`]|$)`;
  const r = spawnSync('git', ['grep', '-nE', '--recurse-submodules', old, '--', '*.js', '*.mjs', '*.cjs', '*.ts', '*.tsx', '*.sh', '*.plist', '*.service', '*.yml', 'bin', 'docker', 'config',
    ':!tests', ':!*.test.*', ':!scripts/__tests__', ':!.planning', ':!docs', ':!lib/km-core', ':!integrations/graphify', ':!integrations/serena', ':!glass',
    ':!lib/runtime/move-out-of-repo.mjs', ':!lib/quarantine/index.mjs', ':!config/ontologies*', ':!config/kgbench'],
  { cwd: REPO, encoding: 'utf8' });
  assert.ok(r.status === 0 || r.status === 1, r.stderr);
  // Comments may say where something was; the transcript monitor knows the folder in other projects.
  const hits = r.stdout.split('\n').filter((l) => l && !/^[^:]+:\d+:\s*(\/\/|\*|#)/.test(l) && !l.includes("clean.startsWith('.logs/')"));
  assert.deepEqual(hits, []);
});

test('nothing in a runtime folder is committed: what ships is in config/', () => {
  assert.equal(spawnSync('git', ['ls-files', '.data', '.observations', '.health', '.logs', '.lsl'], { cwd: REPO, encoding: 'utf8' }).stdout, '');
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

describe('what a launch generated inside .coding/', () => {
  test('goes, unless a running session still reads it', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'launch-'));
    try {
      const repoRoot = path.join(tmp, 'coding');
      const other = path.join(tmp, 'other');
      for (const d of ['runtime', 'claude-plugin', 'history']) fs.mkdirSync(path.join(repoRoot, '.coding', d), { recursive: true });
      fs.mkdirSync(path.join(other, '.coding'), { recursive: true });
      fs.writeFileSync(path.join(other, '.coding', 'session-state.json'), '{}');
      const session = `claude --settings ${repoRoot}/.coding/runtime/claude-settings.json`;
      const run = (processes) => removeLaunchFiles({ repoRoot, projects: [other], processes });
      assert.deepEqual(run(() => session), { removed: [path.join(other, '.coding', 'session-state.json')], busy: true });
      assert.equal(run(() => null).busy, true, 'where ps cannot tell, nothing goes');
      assert.equal(run(() => 'claude --settings /elsewhere').removed.length, 2);
      assert.deepEqual(fs.readdirSync(path.join(repoRoot, '.coding')), ['history']);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('two checkouts never share a launch folder', () => {
    const opts = { dataHome: '/d', env: {} };
    assert.notEqual(launchConfigDir('/a/coding', opts), launchConfigDir('/b/coding', opts));
    assert.equal(path.dirname(featuresSnapshotFile(opts)), '/d/var/state/features');
  });
});
