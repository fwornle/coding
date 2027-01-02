// lib/runtime/move-out-of-repo.mjs — carry this machine's files out of the checkout into
// the data home. Out of `<repo>/.data/`, where they lived until 2026-12-30: the host daemons' logs and
// state (logsDir(), stateDir()), the evaluation folders (evalDir()), the experiment
// and benchmark runs (experimentsDir(), kgbenchDir()), and the files of the
// knowledge-base workflow (workflowDir()). The caches
// (cacheDir()) are mounted into the container, so lib/docker/mounts.mjs moves them,
// right before a container is created; only the embedding model is moved here too,
// for an installation without Docker. Out of the other runtime folders, until
// 2027-01-01 (moveCheckoutFiles): `.logs`, `logs`, `.health`, `.mcp-sync`, `.pids`,
// `.observations` and two files in the root; and pi's sessions out of every project.
// What a launch used to generate inside `.coding/` is removed (removeLaunchFiles).
//
// The state matters: without its cursor the opencode daemon replays its whole
// history, and without its last-run mark the sub-agent sweep starts seven days back.
//
// The daemon installers run it twice, before and after they reload the jobs: a daemon
// still running from its old definition writes the old path once more in between.
// Nothing to do on a fresh install.
//
//   node lib/runtime/move-out-of-repo.mjs <repo root>

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

import {
  agentSessionsDir, cacheDir, EVAL_DIRS, evalDir, experimentsDir, kgbenchDir, logsDir, piSessionsDir, promptTracesDir,
  stateDir, stateFile, statusLineDir, transcriptMonitorDir, workflowDir,
} from '../paths/index.mjs';
import { readCache } from '../teams/discover.mjs';
import { isMainModule } from '../utils/esm-cli.js';

export const STATE_FILES = Object.freeze([
  'sub-agent-live-state.json',
  'sub-agent-live-state-claude.json',
  'sub-agent-live-state-copilot.json',
  'sub-agent-live-state-opencode.json',
  'sub-agent-slot-state.json',
  'sub-agent-sweep-state.json',
  'session-shutdowns.json',
  'llm-usage-costs.json',
]);

/** When a weekly pass over a project's insights last ran, one file per project. */
const PASS_MARK = /^last-(compaction|verification)-.+\.iso$/;

export const LOG_FILES = Object.freeze([
  'context-turns-sweeper.log',
  'etm.log',
  'live-claude.log',
  'live-copilot.log',
  'live-opencode.log',
  'live-sub-agent-sweep.log',
  'lsl-lock-sweeper.log',
  'measurement-reconciler.log',
  'observations-api.log',
  'ontology-debug.log',
  'semantic-analyzer-debug.log',
]);

/** What the knowledge-base workflow shares between obs-api and the container. */
export const WORKFLOW_ITEMS = Object.freeze([
  'workflow-progress.json',
  'workflow-abort.json',
  'workflow-checkpoints.json',
  'step-timing-statistics.json',
  'entity-embeddings.json',
  'ukb-processes.json',
  'workflow-reports',
  'trace-history',
  'ukb-logs',
]);

/** Shipped files inside an evaluation folder of an older version: git or the update removes them. */
export const SHIPPED = Object.freeze({
  'kb-ab-sampler': ['specs', 'mine-specs'],
  'kb-eval': ['baselines'],
});

const statOrNull = (file) => fs.statSync(file, { throwIfNoEntry: false }) ?? null;

function move(from, to) {
  try {
    fs.renameSync(from, to);
  } catch (err) {
    if (err.code !== 'EXDEV') throw err;
    fs.copyFileSync(from, to);
    fs.rmSync(from);
  }
}

/**
 * Rename a file or folder. A folder that is not writable (the retired LevelDB, armed
 * read-only) cannot get a new parent, so it is writable for the length of the rename.
 */
function rename(from, to) {
  const st = fs.lstatSync(from);
  const locked = st.isDirectory() && (st.mode & 0o200) === 0;
  if (locked) fs.chmodSync(from, st.mode | 0o200);
  try {
    fs.renameSync(from, to);
  } catch (err) {
    if (locked) fs.chmodSync(from, st.mode);
    throw err;
  }
  if (locked) fs.chmodSync(to, st.mode);
}

/**
 * Move what is in `src` into `dst`, folder by folder; of two files the newer stays.
 * `keep` stays in `src`; with `only`, everything else does.
 */
function mergeDir(src, dst, { keep = [], only = null } = {}) {
  let moved = 0;
  fs.mkdirSync(dst, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    if (keep.includes(e.name) || (only && !only.includes(e.name))) continue;
    const from = path.join(src, e.name);
    const to = path.join(dst, e.name);
    const d = statOrNull(to);
    if (e.isDirectory() && d?.isDirectory()) {
      moved += mergeDir(from, to);
      continue;
    }
    if (d && d.isDirectory() !== e.isDirectory()) throw new Error(`${from} and ${to}: one is a folder, one a file`);
    if (!d || fs.statSync(from).mtimeMs > d.mtimeMs) rename(from, to);
    else fs.rmSync(from);
    moved += 1;
  }
  if (!fs.readdirSync(src).length) fs.rmdirSync(src);
  return moved;
}

/** @returns {string[]} the evaluation folders something was moved from */
export function moveEvalData({ repoRoot, ...opts }) {
  return EVAL_DIRS.filter((name) => {
    const src = path.join(repoRoot, '.data', name);
    return statOrNull(src)?.isDirectory() && mergeDir(src, evalDir(name, opts), { keep: SHIPPED[name] }) > 0;
  });
}

const isAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
};

/** The runs under `dir`/runs whose process (supervise.pid, or run.json's pid) is alive. */
function liveRuns(dir) {
  const runs = path.join(dir, 'runs');
  if (!statOrNull(runs)?.isDirectory()) return [];
  return fs.readdirSync(runs).filter((id) => {
    const read = (name) => {
      try { return fs.readFileSync(path.join(runs, id, name), 'utf8'); } catch { return null; }
    };
    let pid = Number(read('supervise.pid'));
    if (!pid) {
      // run.json keeps its pid after the run ended; progress.json says whether it did.
      try {
        if (JSON.parse(read('progress.json')).overall === 'running') pid = Number(JSON.parse(read('run.json')).pid);
      } catch { /* no such record: not a live run */ }
    }
    return Number.isInteger(pid) && pid > 1 && isAlive(pid);
  });
}

/**
 * Experiment and kgbench output. A folder with a live run stays: the run would lose
 * its results file. The next install or update moves it.
 * @returns {{ moved: string[], busy: string[] }}
 */
export function moveRunData({ repoRoot, ...opts }) {
  const moved = [];
  const busy = [];
  for (const [name, to] of [['experiments', experimentsDir(opts)], ['kgbench', kgbenchDir(opts)]]) {
    const src = path.join(repoRoot, '.data', name);
    if (!statOrNull(src)?.isDirectory()) continue;
    if (liveRuns(src).length) busy.push(name);
    else if (mergeDir(src, to) > 0) moved.push(name);
  }
  return { moved, busy };
}

/** The name each cache had under `.data/`. */
export const CACHES = Object.freeze({ graphify: 'graphify', codegraph: 'codegraph', fastembed: 'fastembed-cache' });

/** Is there a file anywhere below? A container that found no cache leaves empty folders. */
const holdsFiles = (dir) => fs.readdirSync(dir, { withFileTypes: true })
  .some((e) => (e.isDirectory() ? holdsFiles(path.join(dir, e.name)) : true));

/**
 * Move the caches, each as a whole: files of two different indexes do not mix. One
 * that already has files at the new place stays where it is and is reported.
 * Never throws: a cache can be rebuilt, a container that does not start cannot help.
 * @param {string} dataDir  the `.data` folder
 * @returns {{ moved: string[], left: string[], failed: string[] }} old paths
 */
export function moveCaches({ dataDir, names = Object.keys(CACHES), ...opts }) {
  const out = { moved: [], left: [], failed: [] };
  for (const name of names) {
    const src = path.join(dataDir, CACHES[name]);
    const dst = cacheDir(name, opts);
    try {
      if (!statOrNull(src)?.isDirectory() || !holdsFiles(src)) continue;
      if (statOrNull(dst)) {
        if (holdsFiles(dst)) {
          out.left.push(src);
          continue;
        }
        fs.rmSync(dst, { recursive: true });
      }
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      try {
        fs.renameSync(src, dst);
      } catch (err) {
        if (err.code !== 'EXDEV') throw err;
        fs.cpSync(src, dst, { recursive: true, preserveTimestamps: true });
        fs.rmSync(src, { recursive: true });
      }
      out.moved.push(src);
    } catch (err) {
      out.failed.push(`${src}: ${err.code ?? err.message}`);
    }
  }
  return out;
}

/**
 * The workflow's files. lib/docker/mounts.mjs calls it too, before a container is
 * created: until then an old container goes on writing the old place, and what it
 * wrote last wins here.
 * @param {string} dataDir  the `.data` folder
 * @returns {string[]} the names something was moved from
 */
export function moveWorkflowData({ dataDir, ...opts }) {
  const found = WORKFLOW_ITEMS.filter((name) => statOrNull(path.join(dataDir, name)));
  if (found.length) mergeDir(dataDir, workflowDir(opts), { only: found });
  return found;
}

const list = (dir) => (statOrNull(dir)?.isDirectory() ? fs.readdirSync(dir) : []);

/**
 * State: the newer copy wins. Logs: a leftover is appended to the log that is
 * already there.
 * @returns {string[]} the names that were moved or merged
 */
export function moveDaemonFiles({ repoRoot, ...opts }) {
  const from = path.join(repoRoot, '.data');
  const oldLogs = path.join(from, 'logs');
  const marks = list(from).filter((name) => PASS_MARK.test(name));
  const done = [];
  for (const [src0, names, dir, isLog] of [
    [from, [...STATE_FILES, ...marks], stateDir(opts), false],
    [from, LOG_FILES, logsDir(opts), true],
    [oldLogs, list(oldLogs), logsDir(opts), true],
  ]) {
    fs.mkdirSync(dir, { recursive: true });
    for (const name of names) {
      const src = path.join(src0, name);
      const dst = path.join(dir, name);
      const s = statOrNull(src);
      if (!s?.isFile()) continue;
      const d = statOrNull(dst);
      if (!d || (!isLog && s.mtimeMs > d.mtimeMs)) {
        move(src, dst);
      } else {
        if (isLog) fs.appendFileSync(dst, fs.readFileSync(src));
        fs.rmSync(src);
      }
      done.push(name);
    }
  }
  if (statOrNull(oldLogs) && !list(oldLogs).length) fs.rmdirSync(oldLogs);
  const sessions = path.join(from, 'agent-sessions');
  if (statOrNull(sessions)?.isDirectory() && mergeDir(sessions, agentSessionsDir(opts)) > 0) done.push('agent-sessions');
  return done;
}

/** What the status line renders from and into; the rest of `.logs/` is logs. */
const STATUS_LINE_FILE = /^(combined-status-line-.+|statusline-health-status\.txt|statusline-invalidate|model-context-limits\.json)$/;
/** One file per LLM call of the knowledge-base workflow, in the plain `logs/`. */
const PROMPT_TRACE = /^(semantic-analysis-(trace|prompt|response|parsed)|pattern-extraction-(prompt|result)|insight-generation-input|persist-trace)-\d+\.(json|txt)$/;
const MONITOR_STATE = /-transcript-monitor-state\.json$/;
const APPENDED = /\.(log|jsonl)$/;

/** Move one file or folder. Of two files the newer stays; a log's leftover is appended, as in moveDaemonFiles. */
function moveOne(src, dst) {
  const s = statOrNull(src);
  const d = statOrNull(dst);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  if (s.isDirectory()) {
    mergeDir(src, dst);
  } else if (!d) {
    rename(src, dst);
  } else if (APPENDED.test(dst)) {
    fs.appendFileSync(dst, fs.readFileSync(src));
    fs.rmSync(src);
  } else if (s.mtimeMs > d.mtimeMs) {
    rename(src, dst);
  } else {
    fs.rmSync(src);
  }
}

/** The violations of both files, by id. A hook that already writes the new place must not hide the history. */
function mergeViolations(src, dst) {
  if (statOrNull(dst)) {
    const read = (file) => {
      const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
      return Array.isArray(doc) ? doc : doc.violations ?? [];
    };
    const byId = new Map([...read(src), ...read(dst)].map((v) => [v.id ?? JSON.stringify(v), v]));
    const violations = [...byId.values()].sort((a, b) => String(a.timestamp).localeCompare(String(b.timestamp)));
    const tmp = `${dst}.merge-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify({ violations }, null, 2));
    fs.renameSync(tmp, dst);
    fs.rmSync(src);
  } else {
    moveOne(src, dst);
  }
}

/**
 * The runtime folders a checkout had besides `.data/`. What is not known here stays:
 * the quarantine's decoys, and anything that is not ours.
 * @returns {{ moved: string[], failed: string[] }}  the old folders, with the number of entries
 */
export function moveCheckoutFiles({ repoRoot, ...opts }) {
  const logs = (name) => path.join(logsDir(opts), name);
  const state = (name) => stateFile(name, opts);
  const statusLine = (name) => path.join(statusLineDir(opts), name);
  const plan = [
    ['.logs', (name) => (STATUS_LINE_FILE.test(name) ? statusLine(name) : logs(name))],
    ['logs', (name) => (PROMPT_TRACE.test(name) ? path.join(promptTracesDir(opts), name) : logs(name))],
    ['.health', (name) => (MONITOR_STATE.test(name) ? path.join(transcriptMonitorDir(opts), name) : null)],
    ['.mcp-sync', (name) => (['violation-history.json', 'current-session.json'].includes(name) ? state(name) : null)],
    ['.pids', (name) => (name.endsWith('.pid') ? state(name) : null)],
    ['.observations', (name) => (['consolidation-heartbeat.json', 'conversion-manifest.json'].includes(name) ? state(name) : null)],
  ];
  const moved = [];
  const failed = [];
  const attempt = (src, dst) => {
    try {
      (path.basename(src) === 'violation-history.json' ? mergeViolations : moveOne)(src, dst);
      return 1;
    } catch (err) {
      failed.push(`${src}: ${err.code ?? err.message}`);
      return 0;
    }
  };
  for (const [folder, target] of plan) {
    const dir = path.join(repoRoot, folder);
    let n = 0;
    for (const name of list(dir)) {
      if (name === '.DS_Store') {
        fs.rmSync(path.join(dir, name));
        continue;
      }
      const dst = target(name);
      if (dst) n += attempt(path.join(dir, name), dst);
    }
    if (statOrNull(dir)?.isDirectory() && !list(dir).length) fs.rmdirSync(dir);
    if (n) moved.push(`${folder} (${n})`);
  }
  for (const [old, name] of [['.services-running.json', 'services-running.json'], ['.live-process-registry.json', 'live-process-registry.json']]) {
    const src = path.join(repoRoot, old);
    if (statOrNull(src)?.isFile() && attempt(src, state(name))) moved.push(old);
  }
  return { moved, failed };
}

/**
 * What coding generated inside `.coding/` at every launch, until 2027-01-02. It is
 * written to the data home now, so the old copies only go. A Claude session started
 * from them still reads them; they then wait for the next install or update.
 * @returns {{ removed: string[], busy: boolean }}
 */
export function removeLaunchFiles({ repoRoot, projects = [], processes = processArgs }) {
  const removed = [];
  const drop = (p) => { if (statOrNull(p)) { fs.rmSync(p, { recursive: true }); removed.push(p); } };
  for (const project of new Set([repoRoot, ...projects])) drop(path.join(project, '.coding', 'session-state.json'));
  const old = ['runtime', 'claude-plugin'].map((d) => path.join(repoRoot, '.coding', d)).filter(statOrNull);
  if (!old.length) return { removed, busy: false };
  const running = processes();
  if (running === null || old.some((d) => running.includes(d))) return { removed, busy: true };
  old.forEach(drop);
  return { removed, busy: false };
}

/** Every process's command line, or null where `ps` cannot tell. */
function processArgs() {
  const r = spawnSync('ps', ['-axww', '-o', 'args='], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return r.status === 0 ? r.stdout : null;
}

const PI_IDLE_MS = 24 * 3600 * 1000;

/**
 * pi's transcripts out of `<project>/.observations/pi-sessions`. A running pi appends to
 * its file by name, and its folder is fixed at launch: a project whose newest session was
 * written in the last day waits for the next install or update.
 * @returns {{ moved: string[], busy: string[] }} project paths
 */
export function movePiSessions({ projects, now = Date.now(), ...opts }) {
  const out = { moved: [], busy: [] };
  for (const project of new Set(projects.map((p) => path.resolve(p)))) {
    const src = path.join(project, '.observations', 'pi-sessions');
    if (!statOrNull(src)?.isDirectory()) continue;
    const names = list(src);
    if (names.some((n) => now - fs.statSync(path.join(src, n)).mtimeMs < PI_IDLE_MS)) {
      out.busy.push(project);
      continue;
    }
    if (names.length) {
      mergeDir(src, piSessionsDir(project, opts));
      out.moved.push(project);
    } else {
      fs.rmdirSync(src);
    }
    const parent = path.dirname(src);
    if (!list(parent).length) fs.rmdirSync(parent);
  }
  return out;
}

if (isMainModule(import.meta.url)) {
  const repoRoot = process.argv[2];
  if (!repoRoot) {
    process.stderr.write('usage: move-out-of-repo.mjs <repo root>\n');
    process.exit(2);
  }
  const runs = moveRunData({ repoRoot });
  const model = moveCaches({ dataDir: path.join(repoRoot, '.data'), names: ['fastembed'] });
  const workflow = moveWorkflowData({ dataDir: path.join(repoRoot, '.data') });
  const done = [...moveDaemonFiles({ repoRoot }), ...workflow, ...moveEvalData({ repoRoot }), ...runs.moved, ...model.moved.map((p) => path.basename(p))];
  if (runs.busy.length) process.stderr.write(`[move-out-of-repo] a run is live, left in .data: ${runs.busy.join(', ')}\n`);
  if (done.length) process.stderr.write(`[move-out-of-repo] moved out of .data: ${done.join(', ')}\n`);
  const files = moveCheckoutFiles({ repoRoot });
  if (files.moved.length) process.stderr.write(`[move-out-of-repo] moved to the data home: ${files.moved.join(', ')}\n`);
  for (const f of files.failed) process.stderr.write(`[move-out-of-repo] could not move ${f}\n`);
  const projects = [repoRoot, ...(readCache()?.repos ?? []).map((r) => r.path)];
  const launch = removeLaunchFiles({ repoRoot, projects });
  if (launch.removed.length) process.stderr.write(`[move-out-of-repo] removed ${launch.removed.length} old per-launch file(s) from .coding/\n`);
  if (launch.busy) process.stderr.write('[move-out-of-repo] a running session still uses .coding/runtime and .coding/claude-plugin; the next update removes them\n');
  const pi = movePiSessions({ projects });
  if (pi.moved.length) process.stderr.write(`[move-out-of-repo] moved pi's sessions out of: ${pi.moved.join(', ')}\n`);
  if (pi.busy.length) process.stderr.write(`[move-out-of-repo] pi was used in the last day, its sessions stay for now: ${pi.busy.join(', ')}\n`);
}
