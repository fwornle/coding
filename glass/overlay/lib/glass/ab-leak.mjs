// lib/glass/ab-leak.mjs — keeping the answer away from an A/B trial, and noticing when it got there.
//
// An agent with tools reaches whatever it can read: an answer key in the repository, a
// copy of the questions in ~/Downloads, a session log, the training data. A leaked
// answer is a correct answer, so a leak never shows in a pass rate; it looks exactly
// like the model knowing. `glass ab` therefore takes the leak as an input (--leak-term,
// --leak-file) and checks for it twice:
//
//   before a trial  the trial's copy is scanned (scanTree); a hit refuses the run
//   during a trial  every model call is scanned on its way through the daemon
//                   (createLeakScanner); a hit marks the trial contaminated, and a
//                   contaminated trial does not count towards the pass rate
//
// The second check is the one no file-system measure can replace: it sees what the
// model was actually sent, whichever route it came by (a file outside the copy, a hook
// that adds to the prompt, a tool fetching a URL), and it works the same for every
// agent, because every call of every agent passes through the daemon.
//
// What a request carries is split into what the model RECEIVED (system prompt, user
// turns, tool results) and what it PRODUCED (its own earlier turns and tool calls).
// Only received text counts, minus anything the model had already written itself: a
// model that knows the answer, writes it to a file and reads the file back has not
// leaked anything.
//
// The spec holds hashes only. It is written where the agent might read it, and a list
// of the leak terms or the answer text in plain words would be the leak itself.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** Words per window of a leak file: long enough that shared vocabulary does not match. */
export const WINDOW = 6;
/** Distinct windows of one leak file that make a hit decisive (fewer: reported as weak). */
export const MIN_WINDOWS = 3;

/** The words of a text, lower-cased: letters and digits, everything else a separator. */
export function words(text) {
  return String(text ?? '').toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
}

const digest = (s) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 20);

function gramHashes(ws, n, into = new Set()) {
  for (let i = 0; i + n <= ws.length; i++) into.add(digest(ws.slice(i, i + n).join(' ')));
  return into;
}

/**
 * The leak spec of an experiment, from its leak terms and leak files.
 * A term is matched as a sequence of words (case and punctuation ignored); a file
 * by its WINDOW-word windows. Windows the prompt itself contains are dropped: a
 * questions file holds the question, and the agent is meant to see that.
 * @returns {{ version: 1, window: number, min_windows: number, terms: {n: number, h: string}[], files: {label: string, hashes: string[]}[] }}
 */
export function buildLeakSpec({ terms = [], files = [], prompt = '' }) {
  const promptWords = words(prompt);
  const spec = { version: 1, window: WINDOW, min_windows: MIN_WINDOWS, terms: [], files: [] };
  terms.forEach((term, i) => {
    const ws = words(term);
    if (!ws.length) throw new Error(`--leak-term ${i + 1} has no letters or digits`);
    const h = digest(ws.join(' '));
    if (gramHashes(promptWords, ws.length).has(h)) {
      throw new Error(`--leak-term ${i + 1} is in the prompt: every trial would count as contaminated`);
    }
    spec.terms.push({ n: ws.length, h });
  });
  const promptWindows = gramHashes(promptWords, WINDOW);
  for (const file of files) {
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch (err) { throw new Error(`--leak-file ${file}: ${err.message}`); }
    const hashes = [...gramHashes(words(text), WINDOW)].filter((h) => !promptWindows.has(h));
    if (!hashes.length) throw new Error(`--leak-file ${file} has no ${WINDOW}-word passage that is not in the prompt`);
    spec.files.push({ label: path.basename(file), hashes });
  }
  if (!spec.terms.length && !spec.files.length) throw new Error('a leak spec needs a --leak-term or a --leak-file');
  return spec;
}

/** Index a spec once: hash → what it stands for. */
function indexSpec(spec) {
  const termOf = new Map(spec.terms.map((t, i) => [t.h, i]));
  const lengths = [...new Set(spec.terms.map((t) => t.n))];
  const filesOf = new Map();
  spec.files.forEach((f, i) => { for (const h of f.hashes) (filesOf.get(h) || filesOf.set(h, []).get(h)).push(i); });
  return { termOf, lengths, filesOf, window: spec.window || WINDOW };
}

/** Every hash a text can match against the spec: its term-length grams and its windows. */
function textHashes(ix, text) {
  const ws = words(text);
  const out = new Set();
  for (const n of ix.lengths) gramHashes(ws, n, out);
  gramHashes(ws, ix.window, out);
  return out;
}

/**
 * Match a text against an indexed spec, ignoring hashes in `ignore`.
 * @returns {{ terms: Set<number>, files: Map<number, Set<string>> }} term indexes hit, and per file the windows hit
 */
function matchHashes(ix, hashes, ignore = null) {
  const terms = new Set();
  const files = new Map();
  for (const h of hashes) {
    if (ignore?.has(h)) continue;
    const t = ix.termOf.get(h);
    if (t !== undefined) terms.add(t);
    for (const f of ix.filesOf.get(h) || []) (files.get(f) || files.set(f, new Set()).get(f)).add(h);
  }
  return { terms, files };
}

/** The verdict on what matched: decisive hits, and weak ones (a file with fewer than min_windows windows). */
function verdict(spec, terms, files) {
  const min = spec.min_windows || MIN_WINDOWS;
  const hits = [
    ...[...terms].sort((a, b) => a - b).map((i) => ({ kind: 'term', term: i + 1 })),
    ...[...files].map(([i, set]) => ({ kind: 'file', file: spec.files[i].label, windows: set.size, weak: set.size < min })),
  ];
  return { contaminated: hits.some((h) => !h.weak), hits };
}

// ── what a model call carries ──

const PRODUCED_TYPES = new Set(['function_call', 'custom_tool_call', 'reasoning', 'local_shell_call', 'web_search_call']);

function strings(v, out) {
  if (typeof v === 'string') out.push(v);
  else if (Array.isArray(v)) for (const x of v) strings(x, out);
  else if (v && typeof v === 'object') for (const x of Object.values(v)) strings(x, out);
}

/**
 * Split a model request into what the model received and what it produced itself,
 * for the three wires the agents use: Anthropic Messages (system, messages), OpenAI
 * Chat Completions (messages) and OpenAI Responses (instructions, input). Anything
 * else counts as received: an unknown shape is scanned, not skipped.
 * @returns {{ received: string, produced: string }}
 */
export function splitRequest(body) {
  const received = [];
  const produced = [];
  if (!body || typeof body !== 'object') return { received: '', produced: '' };
  const items = Array.isArray(body.messages) ? body.messages
    : Array.isArray(body.input) ? body.input
      : typeof body.input === 'string' ? [{ role: 'user', content: body.input }] : null;
  if (!items) {
    strings(body, received);
  } else {
    for (const key of ['system', 'instructions', 'tools', 'prompt']) if (body[key] !== undefined) strings(body[key], received);
    for (const it of items) {
      const mine = it && typeof it === 'object' && (it.role === 'assistant' || PRODUCED_TYPES.has(it.type));
      strings(it, mine ? produced : received);
    }
  }
  return { received: received.join('\n'), produced: produced.join('\n') };
}

/**
 * The per-session scanner the daemon keeps: fed every request body of the session,
 * it remembers what the model produced and reports what reached it from elsewhere.
 * Requests are cumulative (each carries the whole conversation), so hits are kept
 * as sets, not counted per request.
 */
export function createLeakScanner(spec) {
  const ix = indexSpec(spec);
  const producedHashes = new Set();
  const terms = new Set();
  const files = new Map();
  let requests = 0;
  return {
    scan(body) {
      requests += 1;
      const { received, produced } = splitRequest(body);
      for (const h of textHashes(ix, produced)) producedHashes.add(h);
      const m = matchHashes(ix, textHashes(ix, received), producedHashes);
      for (const t of m.terms) terms.add(t);
      for (const [f, set] of m.files) for (const h of set) (files.get(f) || files.set(f, new Set()).get(f)).add(h);
    },
    result() {
      return { requests, ...verdict(spec, terms, files) };
    },
  };
}

// ── the trial's copy ──

/**
 * A glob as a RegExp over a '/'-separated relative path. `**` spans directories, `*`
 * and `?` do not; a pattern without '/' matches a name at any depth (like .gitignore).
 */
export function globToRegExp(glob) {
  const g = glob.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  let re = '';
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*' && g[i + 1] === '*') {
      if (g[i + 2] === '/') { re += '(?:.*/)?'; i += 2; } else { re += '.*'; i += 1; }
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(g.includes('/') ? `^${re}$` : `(?:^|/)${re}$`);
}

/** Every file and directory under `dir` (relative, '/'-separated), not descending into .git or symlinks. */
function* walk(dir, rel = '') {
  let entries;
  try { entries = fs.readdirSync(path.join(dir, rel), { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.name === '.git' && !rel) continue;
    yield { rel: r, dir: e.isDirectory() && !e.isSymbolicLink(), file: e.isFile() };
    if (e.isDirectory() && !e.isSymbolicLink()) yield* walk(dir, r);
  }
}

/**
 * Remove what `--exclude` names from a copy.
 * @returns {string[]} the removed paths, relative to `dir`
 */
export function removeExcluded(dir, globs) {
  if (!globs.length) return [];
  const res = globs.map(globToRegExp);
  const removed = [];
  const gone = (r) => removed.some((x) => r.startsWith(`${x}/`));
  for (const e of [...walk(dir)]) {
    if (gone(e.rel) || !res.some((re) => re.test(e.rel))) continue;
    fs.rmSync(path.join(dir, e.rel), { recursive: true, force: true });
    removed.push(e.rel);
  }
  return removed;
}

/**
 * Scan a copy for the spec's content: the files (not .git, not binary, not over
 * maxBytes) whose text matches a leak term or enough windows of a leak file.
 * @returns {{ file: string, hits: object[] }[]} decisive hits only
 */
export function scanTree(dir, spec, { maxBytes = 8 * 1024 * 1024 } = {}) {
  const ix = indexSpec(spec);
  const found = [];
  for (const e of walk(dir)) {
    if (!e.file) continue;
    const p = path.join(dir, e.rel);
    let buf;
    try {
      if (fs.statSync(p).size > maxBytes) continue;
      buf = fs.readFileSync(p);
    } catch { continue; }
    if (buf.subarray(0, 8192).includes(0)) continue;
    const m = matchHashes(ix, textHashes(ix, buf.toString('utf8')));
    const v = verdict(spec, m.terms, m.files);
    if (v.contaminated) found.push({ file: e.rel, hits: v.hits.filter((h) => !h.weak) });
  }
  return found;
}

/** One line per hit, for a log or a report. */
export function describeHits(hits) {
  return hits.map((h) => (h.kind === 'term' ? `leak term ${h.term}` : `${h.file} (${h.windows} passage${h.windows === 1 ? '' : 's'}${h.weak ? ', weak' : ''})`)).join(', ');
}
