/**
 * LSL v3 transcripts (`<repo>/.coding/history/YYYY/MM/*.jsonl`) → prompt sets,
 * the unit every gap detector reasons about: one user prompt and everything
 * the agent did for it.
 *
 *   { session, file, repo, cwd, index, id, time, user, tools[], answer, cites[] }
 *
 * `tools` = [{ name, input, isError, output }] (output clipped), `answer` = the
 * agent's last text, `cites` = kb:// ids the agent saw through `kb` or the
 * knowledge MCP in this prompt set (what it USED, as opposed to what was
 * injected).
 *
 * Pure reads; never throws on a malformed line (skips it).
 */

import fs from 'node:fs';
import path from 'node:path';

const CITE = /kb:\/\/(?:coding|okb)\/[A-Za-z0-9_-]+\/[0-9a-f-]{8,}/g;
const OUTPUT_CLIP = 4000;

/** The history files of `root` (a `.coding/history` dir) dated within [since, until]. */
export function historyFiles(root, { since, until = new Date() } = {}) {
  const out = [];
  const from = since ? new Date(since) : new Date(0);
  const day = (d) => d.toISOString().slice(0, 10);
  for (let y = from.getUTCFullYear(); y <= until.getUTCFullYear(); y++) {
    const ydir = path.join(root, String(y));
    let months = [];
    try { months = fs.readdirSync(ydir); } catch { continue; }
    for (const m of months) {
      let files = [];
      try { files = fs.readdirSync(path.join(ydir, m)); } catch { continue; }
      for (const f of files) {
        const date = /^(\d{4}-\d{2}-\d{2})_/.exec(f)?.[1];
        if (!date || !f.endsWith('.jsonl')) continue;
        // `_from-<repo>` copies duplicate another repo's own transcript
        if (/_from-[^_]+\.jsonl$/.test(f)) continue;
        if (date < day(from) || date > day(until)) continue;
        out.push(path.join(ydir, m, f));
      }
    }
  }
  return out.sort();
}

const textOf = (content) => (Array.isArray(content) ? content : [])
  .filter((c) => c?.type === 'text' && typeof c.text === 'string').map((c) => c.text).join('\n');

/**
 * Parse one transcript into prompt sets.
 * @param {string} file
 * @param {{repo?: string}} [o]
 */
export function readPromptSets(file, { repo = null } = {}) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return []; }
  let session = path.basename(file, '.jsonl');
  let cwd = null;
  const sets = [];
  let cur = null;
  const byCall = new Map();
  const close = () => { if (cur && (cur.user || cur.tools.length)) sets.push(cur); cur = null; };
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    if (o.type === 'session') {
      session = o.id || session;
      cwd = o.cwd || cwd;
      continue;
    }
    if (o.type === 'custom' && o.customType === 'lsl.promptSet') {
      close();
      cur = {
        session, file, repo, cwd, index: sets.length, id: o.data?.promptSetId ?? o.id,
        time: o.data?.time ?? o.timestamp, agent: o.data?.agent ?? null,
        user: '', tools: [], answer: '', cites: [],
      };
      continue;
    }
    if (o.type !== 'message' || !o.message) continue;
    if (!cur) {
      cur = { session, file, repo, cwd, index: sets.length, id: o.id, time: o.timestamp, agent: null, user: '', tools: [], answer: '', cites: [] };
    }
    const m = o.message;
    if (m.role === 'user') {
      const t = textOf(m.content);
      // a second user message without a new promptSet marker starts a new set
      if (cur.user && (cur.tools.length || cur.answer)) {
        close();
        cur = { session, file, repo, cwd, index: sets.length, id: o.id, time: o.timestamp, agent: null, user: '', tools: [], answer: '', cites: [] };
      }
      cur.user = cur.user ? `${cur.user}\n${t}` : t;
    } else if (m.role === 'assistant') {
      for (const c of m.content ?? []) {
        if (c?.type === 'toolCall') {
          const call = { name: c.name, input: c.arguments ?? {}, isError: false, output: '' };
          cur.tools.push(call);
          if (c.id) byCall.set(c.id, call);
        } else if (c?.type === 'text' && c.text?.trim()) {
          cur.answer = c.text;
        }
      }
    } else if (m.role === 'toolResult') {
      const call = byCall.get(m.toolCallId);
      const out = textOf(m.content);
      if (call) {
        call.isError = Boolean(m.isError);
        call.output = out.slice(0, OUTPUT_CLIP);
      }
      if (/kb|knowledge/i.test(m.toolName ?? '') || /kb:\/\//.test(out)) {
        for (const c of out.match(CITE) ?? []) if (!cur.cites.includes(c)) cur.cites.push(c);
      }
    }
  }
  close();
  return sets;
}

/** Was this tool call a repo search (what an agent does when the KB had nothing)? */
export function isSearchCall(call) {
  const n = String(call?.name ?? '');
  if (['Grep', 'Glob', 'Read', 'grep', 'glob', 'read', 'find', 'search'].includes(n)) return true;
  if (/^mcp__(graphify|codegraph)__/.test(n)) return true;
  if (/^(Bash|bash|shell)$/.test(n)) {
    const cmd = String(call.input?.command ?? call.input?.cmd ?? '');
    return /(^|[\s|;&(])(grep|rg|ag|find|git grep|ls|cat|head|sed -n)\b/.test(cmd);
  }
  return false;
}

/** Did the agent consult the KB in this prompt set (kb CLI or the knowledge MCP)? */
export function usedKb(set) {
  return set.cites.length > 0 || set.tools.some((t) => /^mcp__knowledge__/.test(t.name)
    || (/^(Bash|bash)$/.test(t.name) && /(^|[\s;&|/])kb\s+(search|get|retrieve|traverse|rca)\b/.test(String(t.input?.command ?? ''))));
}

/** "go on", "continue", "go with your recommendation": the request is in an EARLIER turn. */
const CONTINUATION = /^\s*(ok(ay)?|yes|yep|sure|go( on| ahead| for it| with)|continue|proceed|carry on|do it|do that|fine|sounds good|great|perfect|thanks|please (do|continue|go)|weiter|mach( weiter)?|ja)\b/i;

/** A prompt worth reasoning about: not a slash command, an approval, a continuation or a pasted wall. */
export function isQuestionLike(text, minChars = 25) {
  const t = String(text ?? '').trim();
  if (t.length < minChars) return false;
  if (t.startsWith('/') || t.startsWith('<command-') || t.startsWith('<local-command')) return false;
  if (/^\[?(SYSTEM NOTIFICATION|task-notification)/i.test(t)) return false;
  if (CONTINUATION.test(t) && t.length < 200) return false;
  if (/\b(continue|go on|proceed)\s*[.!]?\s*$/i.test(t) && t.length < 120) return false;
  return true;
}

/** Files the agent changed in a prompt set (Edit/Write/NotebookEdit targets). */
export function filesTouched(set) {
  const out = new Set();
  for (const t of set.tools) {
    if (/^(Edit|Write|MultiEdit|NotebookEdit|edit|write)$/.test(t.name)) {
      const f = t.input?.file_path ?? t.input?.path;
      if (f) out.add(f);
    }
  }
  return [...out];
}
