// lib/runtime/move-out-of-repo.mjs — carry this machine's files out of `<repo>/.data/`,
// where they lived until 2026-12-30, into the data home: the host daemons' logs and
// state (logsDir(), stateDir()) and the evaluation folders (evalDir()).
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

import { EVAL_DIRS, evalDir, logsDir, stateDir } from '../paths/index.mjs';
import { isMainModule } from '../utils/esm-cli.js';

export const STATE_FILES = Object.freeze([
  'sub-agent-live-state.json',
  'sub-agent-live-state-claude.json',
  'sub-agent-live-state-copilot.json',
  'sub-agent-live-state-opencode.json',
  'sub-agent-slot-state.json',
  'sub-agent-sweep-state.json',
  'session-shutdowns.json',
]);

export const LOG_FILES = Object.freeze([
  'context-turns-sweeper.log',
  'live-claude.log',
  'live-copilot.log',
  'live-opencode.log',
  'live-sub-agent-sweep.log',
  'lsl-lock-sweeper.log',
  'measurement-reconciler.log',
  'observations-api.log',
]);

/** Shipped files inside an evaluation folder: tracked in git, so they stay. */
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

/** Move what is in `src` into `dst`, folder by folder; of two files the newer stays. */
function mergeDir(src, dst, keep = []) {
  let moved = 0;
  fs.mkdirSync(dst, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    if (keep.includes(e.name)) continue;
    const from = path.join(src, e.name);
    const to = path.join(dst, e.name);
    const d = statOrNull(to);
    if (e.isDirectory() && d?.isDirectory()) {
      moved += mergeDir(from, to);
      continue;
    }
    if (d && d.isDirectory() !== e.isDirectory()) throw new Error(`${from} and ${to}: one is a folder, one a file`);
    if (!d || fs.statSync(from).mtimeMs > d.mtimeMs) fs.renameSync(from, to);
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
    return statOrNull(src)?.isDirectory() && mergeDir(src, evalDir(name, opts), SHIPPED[name]) > 0;
  });
}

/**
 * State: the newer copy wins. Logs: a leftover is appended to the log that is
 * already there.
 * @returns {string[]} the names that were moved or merged
 */
export function moveDaemonFiles({ repoRoot, ...opts }) {
  const from = path.join(repoRoot, '.data');
  const done = [];
  for (const [names, dir, isLog] of [[STATE_FILES, stateDir(opts), false], [LOG_FILES, logsDir(opts), true]]) {
    fs.mkdirSync(dir, { recursive: true });
    for (const name of names) {
      const src = path.join(from, name);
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
  return done;
}

if (isMainModule(import.meta.url)) {
  const repoRoot = process.argv[2];
  if (!repoRoot) {
    process.stderr.write('usage: move-out-of-repo.mjs <repo root>\n');
    process.exit(2);
  }
  const done = [...moveDaemonFiles({ repoRoot }), ...moveEvalData({ repoRoot })];
  if (done.length) process.stderr.write(`[move-out-of-repo] moved out of .data: ${done.join(', ')}\n`);
}
