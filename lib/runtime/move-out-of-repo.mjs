// lib/runtime/move-out-of-repo.mjs — carry this machine's files out of `<repo>/.data/`,
// where they lived until 2026-12-30, into the data home: the host daemons' logs and
// state (logsDir(), stateDir()), the evaluation folders (evalDir()), the experiment
// and benchmark runs (experimentsDir(), kgbenchDir()), and the files of the
// knowledge-base workflow (workflowDir()). The caches
// (cacheDir()) are mounted into the container, so lib/docker/mounts.mjs moves them,
// right before a container is created; only the embedding model is moved here too,
// for an installation without Docker.
//
// The state matters: without its cursor the opencode daemon replays its whole
// history, and without its last-run mark the sub-agent sweep starts seven days back.
//
// The daemon installers run it twice, before and after they reload the jobs: a daemon
// still running from its old definition writes the old path once more in between.
// Nothing to do on a fresh install.
//
//   node lib/runtime/move-out-of-repo.mjs <repo root>

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

import { agentSessionsDir, cacheDir, EVAL_DIRS, evalDir, experimentsDir, kgbenchDir, logsDir, stateDir, workflowDir } from '../paths/index.mjs';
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
}
