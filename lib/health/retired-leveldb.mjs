// lib/health/retired-leveldb.mjs
//
// Tripwire for the LevelDB directories coding retired at the Dolt cut-over.
//
// Nothing may open them. A static guard (tests/kb/dolt-cutover.test.mjs) keeps
// LevelDB imports and hand-built `leveldb` paths out of the source; this module
// covers what a source scan cannot see — a script run from an old checkout, a
// tool outside the repo, a code path that builds the path at runtime.
//
// ARMING (`scripts/retire-leveldb.mjs arm`) does two things:
//   1. makes each directory and its files read-only, so an open fails at once
//      with EACCES (LevelDB opens LOCK read-write) instead of quietly writing;
//   2. writes `<dir>.retired.json` beside it, recording the newest mtime inside.
//
// CHECKING compares the directory against that record. An open that got through
// (the permissions were put back, or root ran it) rewrites LOG/MANIFEST/CURRENT,
// which moves the newest mtime past the record. Both "touched" and "writable
// again" are failures: either one means the tripwire no longer holds.
//
// The marker sits NEXT TO the directory, not in it: writing into the directory
// would itself be the access the check looks for.
//
// A directory that does not exist passes: deleting a retired store is the end
// state, and a machine installed after the cut-over never had one.

import fs from 'node:fs';
import path from 'node:path';

import { retiredLevelDbDirs } from '../paths/index.mjs';

export const MARKER_SUFFIX = '.retired.json';

/** Where the arming record of `dir` lives (a sibling file). */
export function markerPath(dir) {
  return `${dir.replace(/[/\\]+$/, '')}${MARKER_SUFFIX}`;
}

const WRITE_BITS = 0o222;

/**
 * Newest mtime in `dir` (the directory itself and its direct entries; LevelDB
 * keeps everything flat) and whether anything in it is still writable.
 */
export function scanDir(dir) {
  const st = fs.statSync(dir);
  let newestMtimeMs = st.mtimeMs;
  let newestName = '.';
  let writable = (st.mode & WRITE_BITS) !== 0 ? ['.'] : [];
  let files = 0;
  for (const name of fs.readdirSync(dir)) {
    const est = fs.lstatSync(path.join(dir, name));
    files++;
    if (est.mtimeMs > newestMtimeMs) {
      newestMtimeMs = est.mtimeMs;
      newestName = name;
    }
    if ((est.mode & WRITE_BITS) !== 0) writable.push(name);
  }
  return { newestMtimeMs, newestName, writable, files };
}

function readMarker(dir) {
  try {
    return JSON.parse(fs.readFileSync(markerPath(dir), 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

/**
 * Make `dir` read-only and record its state. Idempotent: re-arming an armed
 * directory refreshes the record (use it only after checking why it changed).
 */
export function armDir(dir, { now = Date.now() } = {}) {
  if (!fs.existsSync(dir)) return { dir, armed: false, reason: 'absent' };
  // Files first, then the directory: once the directory is read-only its
  // entries can still be chmod-ed, but do it in the order a reader expects.
  for (const name of fs.readdirSync(dir)) {
    const f = path.join(dir, name);
    const st = fs.lstatSync(f);
    if (!st.isSymbolicLink()) fs.chmodSync(f, st.mode & ~WRITE_BITS & 0o7777);
  }
  fs.chmodSync(dir, fs.statSync(dir).mode & ~WRITE_BITS & 0o7777);
  // chmod changes ctime, not mtime, so this scan sees the pre-arming mtimes.
  const scan = scanDir(dir);
  const record = {
    dir,
    armedAt: new Date(now).toISOString(),
    newestMtimeMs: scan.newestMtimeMs,
    newestName: scan.newestName,
    files: scan.files,
  };
  fs.writeFileSync(markerPath(dir), `${JSON.stringify(record, null, 2)}\n`);
  return { dir, armed: true, record };
}

/** Undo armDir: owner-writable again, record removed. */
export function disarmDir(dir) {
  if (fs.existsSync(dir)) {
    fs.chmodSync(dir, fs.statSync(dir).mode | 0o200);
    for (const name of fs.readdirSync(dir)) {
      const f = path.join(dir, name);
      const st = fs.lstatSync(f);
      if (!st.isSymbolicLink()) fs.chmodSync(f, st.mode | 0o200);
    }
  }
  fs.rmSync(markerPath(dir), { force: true });
  return { dir, armed: false };
}

/**
 * Check one retired directory.
 *
 * @returns {{ dir: string, status: 'passed'|'warning'|'failed', state: string, message: string }}
 *   state: absent | armed | unarmed | touched | writable
 */
export function checkDir(dir) {
  if (!fs.existsSync(dir)) {
    return { dir, status: 'passed', state: 'absent', message: 'retired LevelDB directory is gone' };
  }
  const marker = readMarker(dir);
  if (!marker) {
    return {
      dir, status: 'warning', state: 'unarmed',
      message: `retired LevelDB directory is not guarded — run: node scripts/retire-leveldb.mjs arm`,
    };
  }
  const scan = scanDir(dir);
  // 1 ms of slack: mtimes round-trip through JSON as floats.
  if (scan.newestMtimeMs > marker.newestMtimeMs + 1) {
    return {
      dir, status: 'failed', state: 'touched',
      message: `something wrote to the retired LevelDB: ${scan.newestName} changed at ` +
        `${new Date(scan.newestMtimeMs).toISOString()} (armed ${marker.armedAt}) — find the opener, it is a Dolt cut-over residue`,
      touchedAt: new Date(scan.newestMtimeMs).toISOString(),
      touchedFile: scan.newestName,
    };
  }
  if (scan.writable.length) {
    return {
      dir, status: 'failed', state: 'writable',
      message: `retired LevelDB is writable again (${scan.writable.slice(0, 3).join(', ')}) — an open would succeed; re-arm after checking who changed it`,
    };
  }
  return { dir, status: 'passed', state: 'armed', message: `untouched since ${marker.armedAt}` };
}

const RANK = { passed: 0, warning: 1, failed: 2 };

/**
 * Check every retired directory of this machine.
 *
 * @param {{ dirs?: {id: string, dir: string}[] }} [opts] plus the usual data-home options
 * @returns {{ status: 'passed'|'warning'|'failed', message: string, dirs: object[] }}
 */
export function checkRetiredLevelDb(opts = {}) {
  const dirs = (opts.dirs || retiredLevelDbDirs(opts)).map(({ id, dir }) => {
    try {
      return { id, ...checkDir(dir) };
    } catch (err) {
      return { id, dir, status: 'warning', state: 'error', message: `could not check: ${err.message}` };
    }
  });
  const worst = dirs.reduce((w, d) => (RANK[d.status] > RANK[w] ? d.status : w), 'passed');
  const bad = dirs.filter((d) => d.status !== 'passed');
  const message = bad.length
    ? bad.map((d) => `${d.id}: ${d.message}`).join('; ')
    : `retired LevelDB untouched (${dirs.map((d) => `${d.id} ${d.state}`).join(', ')})`;
  return { status: worst, message, dirs };
}
