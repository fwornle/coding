// lib/runtime/trim-logs.mjs — keep the host daemons' logs from growing without end.
//
// Trims in place, never by rename: launchd and systemd open a daemon's log once and
// the process keeps that descriptor, so a renamed file would go on growing under its
// new name. All writers append, so after the cut the next line lands at the new end.
// Lines written during the cut itself can be lost; a log can afford that.
//
// The health coordinator runs this hourly over logsDir(), and dropOldFiles() over
// promptTracesDir().

import fs from 'node:fs';
import path from 'node:path';

export const MAX_BYTES = 20 * 1024 * 1024;
export const KEEP_BYTES = 5 * 1024 * 1024;
/** Prompt traces are for looking into the last runs; they hold source and session text. */
export const TRACE_KEEP_DAYS = 14;

/** Cut `file` to its last `keepBytes`, starting at a line. Returns the bytes freed. */
function trimFile(file, keepBytes) {
  const fd = fs.openSync(file, 'r+');
  try {
    const { size } = fs.fstatSync(fd);
    if (size <= keepBytes) return 0;
    const buf = Buffer.alloc(keepBytes);
    const read = fs.readSync(fd, buf, 0, keepBytes, size - keepBytes);
    const newline = buf.subarray(0, read).indexOf(0x0a);
    const tail = buf.subarray(newline + 1, read);
    const head = Buffer.from(`[trim-logs] ${new Date().toISOString()} dropped the first ${size - tail.length} bytes\n`);
    fs.writeSync(fd, Buffer.concat([head, tail]), 0, head.length + tail.length, 0);
    fs.ftruncateSync(fd, head.length + tail.length);
    return size - head.length - tail.length;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Trim every `*.log` directly in `dir` that is over `maxBytes`. A file that cannot
 * be trimmed is reported and skipped.
 * @returns {{ trimmed: { file: string, freed: number }[], failed: { file: string, error: string }[] }}
 */
export function trimLogs({ dir, maxBytes = MAX_BYTES, keepBytes = KEEP_BYTES }) {
  const out = { trimmed: [], failed: [] };
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    if (err.code === 'ENOENT') return out;
    throw err;
  }
  for (const e of entries) {
    if (!e.isFile() || !e.name.endsWith('.log')) continue;
    const file = path.join(dir, e.name);
    try {
      if (fs.statSync(file).size <= maxBytes) continue;
      out.trimmed.push({ file, freed: trimFile(file, keepBytes) });
    } catch (err) {
      out.failed.push({ file, error: err.message });
    }
  }
  return out;
}

/**
 * Delete the files directly in `dir` last written more than `keepDays` ago.
 * @returns {{ dropped: number, freed: number, failed: { file: string, error: string }[] }}
 */
export function dropOldFiles({ dir, keepDays = TRACE_KEEP_DAYS, now = Date.now() }) {
  const out = { dropped: 0, freed: 0, failed: [] };
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    if (err.code === 'ENOENT') return out;
    throw err;
  }
  for (const e of entries) {
    if (!e.isFile()) continue;
    const file = path.join(dir, e.name);
    try {
      const st = fs.statSync(file);
      if (now - st.mtimeMs <= keepDays * 24 * 3600 * 1000) continue;
      fs.rmSync(file);
      out.dropped += 1;
      out.freed += st.size;
    } catch (err) {
      out.failed.push({ file, error: err.message });
    }
  }
  return out;
}
