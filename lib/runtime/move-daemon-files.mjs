// lib/runtime/move-daemon-files.mjs — carry the host daemons' logs and state from
// `<repo>/.data/` (where they lived until 2026-12-30) to logsDir() / stateDir().
//
// The state matters: without its cursor the opencode daemon replays its whole
// history, and without its last-run mark the sub-agent sweep starts seven days back.
//
// The daemon installers run it twice, before and after they reload the jobs: a daemon
// still running from its old definition writes the old path once more in between.
// Nothing to do on a fresh install.
//
//   node lib/runtime/move-daemon-files.mjs <repo root>

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

import { logsDir, stateDir } from '../paths/index.mjs';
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
  'digest-refs-sweeper.log',
  'live-claude.log',
  'live-copilot.log',
  'live-opencode.log',
  'live-sub-agent-sweep.log',
  'lsl-lock-sweeper.log',
  'measurement-reconciler.log',
  'observations-api.log',
]);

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
    process.stderr.write('usage: move-daemon-files.mjs <repo root>\n');
    process.exit(2);
  }
  const done = moveDaemonFiles({ repoRoot });
  if (done.length) process.stderr.write(`[move-daemon-files] moved out of .data: ${done.join(', ')}\n`);
}
