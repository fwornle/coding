// lib/glass/context-tail.mjs — the status line's view of a live session's
// context-turns log, read incrementally.
//
// The status line needs three facts of a session's context turns: how many there
// are, when the last one was, and the latest turn of the agent's main loop (its
// model and usage, for the gauge). The log they come from
// (<data>/measurements/<task>/context-turns.jsonl) holds one line per call with the
// whole context breakdown — about 240 KB a line — so a session running for days
// reaches hundreds of MB (301 MB after 1256 turns). Reading and parsing all of it on
// every refresh made /api/statusline take 0.5-2.3 s and the daemon hold 2 GB; past
// the status line's 1.5 s timeout every session showed "glass ✗ down".
//
// So each session's position is remembered: a refresh parses only the lines
// appended since the last one. The first read of an existing log goes in chunks,
// never one buffer of the whole file. A log that was replaced or truncated is read
// again from its start.
import fs from 'node:fs';
import path from 'node:path';

const CHUNK = 8 * 1024 * 1024;
const NL = 0x0a;

/** The main-loop turn: it always sends its tool definitions (statusline.mjs conversationTurn). */
const isConversation = (t) => (t.categories || []).some((c) => c.key === 'tools' && c.bytes > 0);

/**
 * @param {{ root: string, chunk?: number }} o  the measurements directory (<data>/measurements);
 *   `chunk` is the read size (tests use a small one to split lines across reads)
 * @returns {(taskId: string) => ({ count: number, lastTs: string|null, turn: object|null }|null)}
 *   null when the session has no plaintext log (none yet, or closed and gzipped):
 *   the caller then reads it the slow way.
 */
export function createContextTail({ root, chunk = CHUNK }) {
  const seen = new Map();
  return function contextTail(taskId) {
    if (typeof taskId !== 'string' || !/^[\w.-]+$/.test(taskId) || taskId.startsWith('.')) return null;
    const file = path.join(root, taskId, 'context-turns.jsonl');
    let st;
    try { st = fs.statSync(file); } catch { seen.delete(taskId); return null; }
    let s = seen.get(taskId);
    if (!s || s.ino !== st.ino || st.size < s.offset) s = { ino: st.ino, offset: 0, count: 0, lastTs: null, last: null, conv: null };
    if (st.size > s.offset) {
      let fd;
      try {
        fd = fs.openSync(file, 'r');
        // `carry` is a line still being written or split across chunks; it starts
        // at file offset s.offset, which only ever moves past complete lines.
        let carry = Buffer.alloc(0);
        let pos = s.offset;
        while (pos < st.size) {
          const buf = Buffer.alloc(Math.min(chunk, st.size - pos));
          const n = fs.readSync(fd, buf, 0, buf.length, pos);
          if (!n) break;
          pos += n;
          const data = carry.length ? Buffer.concat([carry, buf.subarray(0, n)]) : buf.subarray(0, n);
          const end = data.lastIndexOf(NL);
          if (end < 0) { carry = data; continue; }
          for (const line of data.subarray(0, end).toString('utf8').split('\n')) {
            if (!line.trim()) continue;
            let t;
            try { t = JSON.parse(line); } catch { continue; }
            if (!t) continue;
            const lite = { ts: t.ts ?? null, model: t.model, usage: t.usage };
            s.count++;
            s.lastTs = lite.ts ?? s.lastTs;
            s.last = lite;
            if (isConversation(t)) s.conv = lite;
          }
          s.offset += end + 1;
          carry = data.subarray(end + 1);
        }
      } catch {
        return null;
      } finally {
        if (fd !== undefined) fs.closeSync(fd);
      }
    }
    seen.set(taskId, s);
    return { count: s.count, lastTs: s.lastTs, turn: s.conv || s.last };
  };
}
