#!/usr/bin/env node

/**
 * Enhanced Claude Code Transcript Monitor
 * Supports multiple parallel sessions with prompt-triggered exchange updates
 */

// Load environment variables from coding/.env
import { config } from 'dotenv';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
import { dirname, join } from 'path';
import { hardenProcessGit } from '../lib/history/host-git-env.mjs';
// This daemon runs git in projects a boxed agent can write to: never a hook or command they name.
hardenProcessGit();
const require = createRequire(import.meta.url);
// Where a repo's transcripts live (T9): <repo>/.coding/history, not the legacy symlink.
const { repoHistoryDir, CODING_DIR } = require('../lib/history/paths.cjs');
const { logsDir, piSessionsDir, transcriptMonitorDir } = require('../lib/paths/data-home.cjs');

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const codingRoot = join(__dirname, '..');
config({ path: join(codingRoot, '.env') });

// ETM runs on the host, but the `claude-mcp` launcher exports
// CODING_TOOLS_PATH=/coding (the in-container bind-mount path) for tools that
// run inside docker. ETM inheriting that env then tries to read
// '/coding/config/redaction/redaction-patterns.json' on the host —
// neither exists, every poll fails, the pipeline stalls silently. Resolve a
// host-safe coding path for ETM's own filesystem ops, keeping the env var as
// a last-resort fallback for legitimately host-side overrides (like a
// CODING_REPO pointing at a different checkout).
function resolveHostCodingPath() {
  const fromEnv = process.env.CODING_REPO || process.env.CODING_TOOLS_PATH;
  if (fromEnv && (fromEnv.startsWith('/Users/') || fromEnv.startsWith('/home/'))) {
    return fromEnv;
  }
  return codingRoot;
}
const HOST_CODING_PATH = resolveHostCodingPath();

// Tenancy and feature state. Both resolvers are CommonJS (the status line is CJS
// and renders on every prompt, so they cannot be ESM-only); `require` above is
// the createRequire bridge this file already uses.
//
// The ETM did not read the feature system at all before this. It had to start:
// the LSL redirect — taking a prompt set written in project X, deciding it is
// really about the tooling, and filing it under the tools repo — is a
// tools-DEVELOPER feature. For anyone else it is data loss from their own
// project's point of view, so `lsl-redirect` gates it and this is the consumer.
const { isToolsRepo, samePath } = require('../lib/scope/resolve.cjs');
const { isEnabled: featureEnabled, isEnabledFor: featureEnabledFor } = require('../lib/features/resolve.cjs');
const { projectIdFor } = require('../lib/teams/config.cjs');
const { opencodeDbs, hostOpencodeDb, boxOpencodeDbs } = require('../lib/lsl/opencode-dbs.cjs');
const { runtimeOf, transcriptStartMs } = require('../lib/agents/box-sessions.cjs');

/** The transcript identity a fire belongs to (see _fireContext). */
function fireContextOf(monitor) {
  return { agent: monitor.agentType, transcriptPath: monitor.transcriptPath, openCodeDb: monitor._openCodeDb };
}

/**
 * "Not applicable here", as distinct from "it broke". The classification logger
 * is built inside a try/catch that reports any failure to stderr; a deliberate
 * skip must not be reported as one, or switching the feature off would print a
 * startup error on every ETM generation.
 */
class SkipClassificationLogger extends Error {}

import fs from 'fs';
import path from 'path';
import os from 'os';
import readline from 'readline';
import { parseTimestamp, formatTimestamp, getTimeWindow, getTimezone, utcToLocalTime, generateLSLFilename, LSL_EXTENSION, isLslFile } from './timezone-utils.js';
import {
  sessionHeader as piSessionHeader,
  buildTrancheEntries,
  buildPromptSetEntries,
  exchangesToBlocks,
  removePromptSet,
  serialize as piSerialize,
  entryId as piEntryId,
  makeIdGen,
  uuidFrom,
} from '../src/live-logging/PiSessionWriter.js';
import { lslWritePath, resolveLslPath, lslListAll } from './lsl-paths.js';
import AdaptiveExchangeExtractor from '../src/live-logging/AdaptiveExchangeExtractor.js';
import { userEntryKind, opensTurn, turnHasEnded } from '../src/live-logging/user-turn-boundary.js';
// SemanticAnalyzer removed — called APIs directly without proxy support, hanging on VPN
import ReliableCodingClassifier from '../src/live-logging/ReliableCodingClassifier.js';
import StreamingTranscriptReader from '../src/live-logging/StreamingTranscriptReader.js';
import PiSessionReader from '../src/live-logging/PiSessionReader.js';
import ConfigurableRedactor from '../src/live-logging/ConfigurableRedactor.js';
import UserHashGenerator from '../src/live-logging/user-hash-generator.js';
import LSLFileManager from '../src/live-logging/LSLFileManager.js';
import ClassificationLogger from './classification-logger.js';
import ProcessStateManager from './process-state-manager.js';
import lockfile from 'proper-lockfile';
import { enableAutoRestart } from './auto-restart-watcher.js';
import { execSync as _execSync } from 'child_process';
import { ObservationWriter } from '../src/live-logging/ObservationWriter.js';
import { ObservationApiClient } from '../src/live-logging/ObservationApiClient.js';
// Phase 75 (OBS-02): the pure mid-prompt-set re-capture fire-boundary helpers.
// computeRecaptureFires drives the per-decision / per-tool-batch fire logic on
// raw transcript messages; we reuse its thresholds for the exchange-based path.
import {
  DEFAULT_TOOL_BATCH_THRESHOLD,
  DEFAULT_TIME_THRESHOLD_MS,
} from '../lib/live-logging/etm-recapture.mjs';
// Singleton-lock reclaim policy (pure, unit-tested). Lets a fresh ETM reclaim a
// holder that is heartbeating-but-not-writing (STALL-DETECT), not just one whose
// poll loop has gone heartbeat-stale.
import {
  STALL_DETECT_INTERVAL_MS,
  computeObservationStalled,
  evaluateHolderLiveness,
  decideReclaim,
} from '../lib/live-logging/singleton-reclaim.mjs';
// Periodic in-progress observations for long turns: fire an extra observation
// each time a turn accumulates another token-delta of model output, so a 40-min
// turn isn't collapsed into a single prompt-time row.
import {
  DEFAULT_PROGRESS_TOKEN_DELTA,
  sumOutputTokens,
  progressFireDecision,
} from '../lib/live-logging/progress-fire.mjs';
// Phase 75 (OBS-01): resolve the active task_id at fire time via the SAME
// single-span reader the token path uses (D-09) — no proxy coupling.
import { resolveLiveTaskIdSafe } from '../lib/lsl/token/task-id.mjs';

import { runIfMain } from '../lib/utils/esm-cli.js';

// Agent-agnostic tool-name sets for artifact/activity extraction. Tool names are
// NOT normalized to a single casing across agents: Claude emits capitalized
// names (Edit/Write/Read/MultiEdit), opencode maps `part.tool` verbatim →
// lowercase (edit/write/read), and copilot/pi vary. All comparisons against
// these sets MUST lowercase the incoming name first. This is why opencode
// sessions reported "Artifacts: none" — the old code matched only 'Edit'/'Write'.
const MODIFY_TOOL_NAMES = new Set([
  'edit', 'write', 'multiedit', 'notebookedit', 'patch', 'applypatch',
  'apply_patch', 'str_replace_editor', 'str_replace_based_edit_tool',
  'create_file', 'insert_edit_into_file', 'createfile',
  // Copilot CLI: `create` writes a new file, `str_replace` edits one (`path`).
  'create', 'str_replace',
]);
const READ_TOOL_NAMES = new Set(['read', 'readfile', 'read_file']);
const SHELL_TOOL_NAMES = new Set(['bash', 'shell', 'run_command', 'runcommand', 'run_in_terminal']);

/**
 * Every key an agent has been observed to hand a file path under.
 *
 * `notebook_path` is NOT decoration: `notebookedit` sits in MODIFY_TOOL_NAMES
 * above, but its path rides on `notebook_path`, so the old three-key lookup
 * (file_path / filePath / path) matched the tool and then dropped every notebook
 * edit on the floor — a tool that could never contribute an artifact.
 */
const PATH_ARG_KEYS = ['file_path', 'filePath', 'path', 'notebook_path', 'notebookPath'];

/**
 * Tool-call arguments, whichever shape the reader for this agent produced.
 *
 * The three readers disagree and always have:
 *   StreamingTranscriptReader / AdaptiveExchangeExtractor (claude, opencode)
 *       → `input`, already an object.
 *   PiSessionReader (pi)
 *       → `{ name, type, content }` where `content` is JSON.stringify(arguments)
 *         and there is NO `input` key at all.
 *
 * Reading only `input` therefore made pi structurally incapable of reporting an
 * artifact — measured: 0 of 21 pi observations since 2026-09-01 carry one, and
 * no pi session in the corpus could have produced one whatever it edited. This
 * returns {} rather than null so callers can index it unconditionally.
 */
function toolCallArgs(tc) {
  if (tc?.input && typeof tc.input === 'object') return tc.input;
  for (const raw of [tc?.arguments, tc?.content]) {
    if (raw && typeof raw === 'object') return raw;
    if (typeof raw === 'string' && raw.startsWith('{')) {
      try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') return parsed;
      } catch { /* a tool result's prose, not arguments — keep looking */ }
    }
  }
  return {};
}

/**
 * Throwaway locations: real writes, but never artifacts of the work — temp and
 * scratchpad dirs, and an agent's own session state (copilot keeps its plan and
 * checkpoints under ~/.copilot/session-state/<id>/).
 */
// Claude stop_reasons that end a turn ('tool_use' / 'pause_turn' do not).
const CLAUDE_TERMINAL_STOPS = new Set(['end_turn', 'stop_sequence', 'max_tokens', 'stop', 'refusal']);
// A Claude turn with no terminal stop and no newer turn is still running —
// unless nothing has been written to it for this long (the session was left).
const CLAUDE_RUNNING_IDLE_MS = 30 * 60 * 1000;

const SCRATCH_PATH_RE = /^(?:\/private)?\/tmp\/|^(?:\/private)?\/var\/folders\/|\/scratchpad\/|\/\.copilot\/session-state\//;

/**
 * Does a string look like a file an agent authored (rather than prose, a flag or
 * a system path)? Shared by every extractor below so a path is judged the same
 * way whichever tool produced it.
 */
function plausibleArtifactPath(p) {
  const clean = String(p || '').trim().replace(/^['"]|['"]$/g, '');
  if (!clean || clean.length > 300 || /[\s$`*{}<>|]/.test(clean)) return null;
  if (clean.startsWith('/dev/') || clean.startsWith('&') || clean.startsWith('-')) return null;
  if (/^\/(?:bin|sbin|usr|etc|opt|System|Library|Applications|Volumes)\//.test(clean)) return null;
  if (clean.endsWith('/')) return null;
  if (/(^|\/)\.git(\/|$)/.test(clean)) return null;
  if (/\.log$/.test(clean) || clean.startsWith('.logs/')) return null;
  // An extension, a directory part (`bin/status`), or a well-known bare name.
  // Callers only pass strings that ARE write targets, so a slash is enough.
  if (!/\.[A-Za-z0-9]+$/.test(clean) && !clean.includes('/') && !/^(Makefile|Dockerfile|LICENSE|README)$/.test(clean)) return null;
  if (SCRATCH_PATH_RE.test(clean)) return null;
  return clean;
}

/** Interpreters whose heredoc / -c scripts are read for file writes. */
const SCRIPT_INTERPRETER_RE = /\b(?:python3?|node|bun|deno|ruby|perl)\b/;

/**
 * Files a Python / JavaScript script writes, from its source text.
 *
 * WHY. Measured 2026-10-14 on this repo's transcripts: an agent in auto mode
 * edits mostly through `python3 - <<'PY' … open(p,'w').write(s)` (one session:
 * 247 Bash calls, 0 Edit, 25 such heredocs writing 37 files), and 110 of 126
 * observation fires reported "0 modified". The shell scan strips heredoc bodies
 * on purpose — prose there parses as shell — so the body is read here as what it
 * is: a program.
 *
 * Only WRITE SINKS count, and only when their target resolves to a literal:
 *   open(X, 'w'|'a'|'x')  Path(X).write_text/_bytes  X.write_text(…)
 *   shutil.copy/copy2/copyfile/move(_, X)   os.remove/unlink(X)
 *   fs.writeFileSync / writeFile / appendFile(Sync) / copyFileSync / renameSync(…X)
 * X is a string literal, `Path('…')`, or a name bound to literals by
 * `name = '…'`, `for name in [...]`, or `for name[, …] in DICT[.items()|.keys()]`
 * / `Object.entries(DICT)` over a literal dict or list. Anything computed — an
 * f-string, os.path.join, sys.argv — is skipped: a missed artifact is a gap, an
 * invented one is a lie.
 *
 * @param {string} source script text
 * @returns {string[]} written paths, in order, de-duplicated
 */
/**
 * Split a script into code and string literals.
 *
 * Every string literal is replaced by a numbered placeholder `"§n§"`; `lits[n]`
 * holds its value, or null when it cannot be a path (multi-line, triple-quoted,
 * a template literal, an f-string with fields). Comments are dropped. The write
 * patterns then run on code that contains NO string content at all.
 *
 * WHY A LEXER. Regexes over raw source cannot pair quotes: an edit script whose
 * data holds `"""` inside a `"""` string (a script editing this very parser),
 * or a backtick in Python prose, threw the pairing out of step and turned test
 * fixtures inside the data into "the script's own" writes. Walking the text
 * once, with escapes honoured, cannot get out of step.
 *
 * Python: ' " ''' """ with r/b/f/u prefixes, # comments. JS: ' " ` (a template
 * literal is data as a whole), // and /* comments. A JS regex literal is not
 * recognised — a quote inside one can desync the rest of THAT script, which at
 * worst loses its writes (a gap), never invents one from a fixture.
 */
function lexScript(source, lang = 'python') {
  const src = String(source || '');
  const lits = [];
  let code = '';
  let i = 0;
  const n = src.length;
  const push = (value) => { lits.push(value); code += `"§${lits.length - 1}§"`; };
  while (i < n) {
    const c = src[i];
    if (lang === 'python' && c === '#') {
      while (i < n && src[i] !== '\n') i++;
      continue;
    }
    if (lang === 'js' && c === '/' && src[i + 1] === '/') {
      while (i < n && src[i] !== '\n') i++;
      continue;
    }
    if (lang === 'js' && c === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      i = end < 0 ? n : end + 2;
      continue;
    }
    const isQuote = c === '"' || c === "'" || (lang === 'js' && c === '`');
    if (!isQuote) { code += c; i++; continue; }
    // A Python string prefix (r, b, f, u, rb, …) is already in `code`; an
    // f-string's fields make its value unknowable.
    const prefix = lang === 'python' ? (code.match(/([rbfuRBFU]{1,2})$/) || [])[1] || '' : '';
    if (prefix) code = code.slice(0, -prefix.length);
    const triple = lang === 'python' && src.startsWith(c.repeat(3), i);
    const quote = triple ? c.repeat(3) : c;
    let j = i + quote.length;
    let value = '';
    let closed = false;
    while (j < n) {
      if (src[j] === '\\') { value += src.slice(j, j + 2); j += 2; continue; }
      if (src.startsWith(quote, j)) { closed = true; break; }
      if (!triple && c !== '`' && src[j] === '\n') break; // an unterminated line string
      value += src[j];
      j++;
    }
    i = closed ? j + quote.length : j;
    const usable = !triple && c !== '`' && !value.includes('\n') && !(/f/i.test(prefix) && value.includes('{'));
    push(usable ? value : null);
  }
  return { code, lits };
}

/**
 * @param {string[]} [argv] literal arguments after the script on the command
 *   line (`python3 - lib/x.mjs <<'PY'` → ['lib/x.mjs']), so `p = sys.argv[1]`
 *   and `process.argv[2]` resolve to the file they name.
 */
function scriptWriteTargets(source, lang = 'python', argv = []) {
  const { code, lits } = lexScript(source, lang);
  if (!code) return [];
  // sys.argv[1] is the first argument after the script ('-'); process.argv[2] is.
  const argvAt = (k) => argv[Number(k) - (lang === 'js' ? 2 : 1)];
  const LIT = '"§(\\d+)§"';
  const litAt = (k) => lits[Number(k)];
  const litsIn = (text) => [...String(text).matchAll(/"§(\d+)§"/g)].map((m) => litAt(m[1])).filter((v) => v != null);

  // name -> candidate literal values
  const bound = new Map();
  const bind = (name, values) => {
    const vs = values.filter((v) => v != null);
    if (!vs.length) return;
    bound.set(name, [...(bound.get(name) || []), ...vs]);
  };
  // Literal collections: NAME = { ... } / [ ... ] — keys of a dict, items of a list.
  const collections = new Map();
  for (const m of code.matchAll(/^[ \t]*(?:const |let |var )?([A-Za-z_]\w*)\s*=\s*([[{])/gm)) {
    const open = m[2];
    const close = open === '{' ? '}' : ']';
    let depth = 0;
    let i = m.index + m[0].length - 1;
    for (; i < code.length; i++) {
      if (code[i] === open) depth++;
      else if (code[i] === close && --depth === 0) break;
    }
    const body = code.slice(m.index + m[0].length, i);
    const values = open === '{'
      // dict keys: a literal followed by ':' at the start of an entry
      ? [...body.matchAll(new RegExp(`(?:^|[,{\\n])\\s*${LIT}\\s*:`, 'g'))].map((k) => litAt(k[1]))
      : litsIn(body);
    // A list of tuples — [('path', old, new), …] — unpacks its FIRST element
    // into the first loop variable; the rest are replacement text, not paths.
    const firsts = open === '[' && /^\s*[([]/.test(body)
      ? [...body.matchAll(new RegExp(`[([]\\s*${LIT}`, 'g'))].map((k) => litAt(k[1]))
      : values;
    collections.set(m[1], { values, firsts });
  }
  // `p='x'` as its own line or as one `;`-separated statement (`p='x'; s=open(p).read()`).
  for (const m of code.matchAll(new RegExp(`(?:^|;)[ \\t]*(?:const |let |var )?([A-Za-z_]\\w*)[ \\t]*=[ \\t]*${LIT}[ \\t]*(?=;|$)`, 'gm'))) {
    bind(m[1], [litAt(m[2])]);
  }
  // `p = sys.argv[1]` / `const f = process.argv[2]`
  for (const m of code.matchAll(/(?:^|;)[ \t]*(?:const |let |var )?([A-Za-z_]\w*)[ \t]*=[ \t]*(?:sys|process)\.argv\[(\d+)\]/gm)) {
    bind(m[1], [argvAt(m[2])]);
  }
  for (const m of code.matchAll(/\bfor\s+\(?\s*([A-Za-z_]\w*)((?:\s*,\s*[A-Za-z_]\w*)*)\s*\)?\s+in\s+([A-Za-z_]\w*)(?:\.(?:items|keys)\(\))?/g)) {
    const c = collections.get(m[3]);
    if (c) bind(m[1], m[2] ? c.firsts : c.values);
  }
  for (const m of code.matchAll(/\bfor\s+([A-Za-z_]\w*)(?:\s*,\s*[A-Za-z_]\w*)*\s+in\s+\[([^\]]*)\]/g)) bind(m[1], litsIn(m[2]));
  for (const m of code.matchAll(/\bfor\s*\(\s*(?:const|let|var)\s+(?:\[\s*([A-Za-z_]\w*)[^\]]*\]|([A-Za-z_]\w*))\s+of\s+(?:Object\.(?:entries|keys)\(\s*([A-Za-z_]\w*)\s*\)|([A-Za-z_]\w*))/g)) {
    bind(m[1] || m[2], collections.get(m[3] || m[4])?.values || []);
  }
  // Helpers: `def rep(f, pairs): … open(f,'w')` called as `rep('path', …)`, and
  // the JS `function w(f, …)` / `const w = (f, …) =>` equivalents. The first
  // parameter takes every literal first argument of a call to the helper.
  for (const m of code.matchAll(/\b(?:def|function)\s+([A-Za-z_]\w*)\s*\(\s*([A-Za-z_]\w*)|\b(?:const|let|var)\s+([A-Za-z_]\w*)\s*=\s*(?:async\s*)?\(\s*([A-Za-z_]\w*)/g)) {
    const fn = m[1] || m[3];
    const param = m[2] || m[4];
    bind(param, [...code.matchAll(new RegExp(`(?<![\\w.])${fn}\\(\\s*${LIT}`, 'g'))].map((c) => litAt(c[1])));
  }

  const resolve = (expr) => {
    const e = String(expr || '').trim();
    const lit = e.match(new RegExp(`^(?:Path\\(\\s*)?${LIT}\\s*\\)?$`));
    if (lit) return [litAt(lit[1])];
    const av = e.match(/^(?:Path\(\s*)?(?:sys|process)\.argv\[(\d+)\]\s*\)?$/);
    if (av) return [argvAt(av[1])].filter((v) => v != null);
    const name = e.match(/^(?:Path\(\s*)?([A-Za-z_]\w*)\s*\)?$/);
    if (name) return bound.get(name[1]) || [];
    return [];
  };
  const ARG = `((?:Path\\(\\s*)?(?:${LIT}|(?:sys|process)\\.argv\\[\\d+\\]|[A-Za-z_]\\w*)\\s*\\)?)`;
  const MODE = `${LIT}`;
  const sinks = [
    // open(X, 'w'|'a'|'x'…): the mode is itself a placeholder now; checked below
    new RegExp(`\\bopen\\(\\s*${ARG}\\s*,\\s*(?:mode\\s*=\\s*)?${MODE}`, 'g'),
    new RegExp(`${ARG}\\.write_(?:text|bytes)\\(`, 'g'),
    new RegExp(`\\bshutil\\.(?:copy2?|copyfile|move)\\(\\s*[^,]+,\\s*${ARG}`, 'g'),
    new RegExp(`\\bos\\.(?:remove|unlink)\\(\\s*${ARG}`, 'g'),
    new RegExp(`\\b(?:writeFileSync|writeFile|appendFileSync|appendFile)\\(\\s*${ARG}`, 'g'),
    new RegExp(`\\b(?:copyFileSync|renameSync)\\(\\s*[^,]+,\\s*${ARG}`, 'g'),
  ];
  const out = [];
  sinks.forEach((re, k) => {
    for (const m of code.matchAll(re)) {
      if (k === 0) {
        // the mode literal is the last capture group: only a write mode counts
        const mode = litAt(m[m.length - 1]);
        if (typeof mode !== 'string' || !/^[wax]/.test(mode)) continue;
      }
      for (const v of resolve(m[1])) {
        const p = plausibleArtifactPath(v);
        if (p && !out.includes(p)) out.push(p);
      }
    }
  });
  return out;
}

/**
 * Files named by an apply_patch envelope or a unified diff.
 *
 * opencode stores apply_patch as `{ patchText: "*** Begin Patch\n*** Update
 * File: /abs/path …" }`, Copilot as a raw patch string — neither has a path
 * argument, so the path lookup saw nothing and every opencode / copilot patch
 * reported "Artifacts: none".
 */
function patchTargets(text) {
  const t = String(text || '');
  if (!t.includes('*** ') && !t.includes('+++ ')) return [];
  const out = [];
  for (const m of t.matchAll(/^\*\*\* (?:Update|Add|Delete) File:\s*(.+?)\s*$/gm)) out.push(m[1]);
  for (const m of t.matchAll(/^\*\*\* Move to:\s*(.+?)\s*$/gm)) out.push(m[1]);
  for (const m of t.matchAll(/^\+\+\+ (?:b\/)?(\S+)/gm)) if (m[1] !== '/dev/null') out.push(m[1]);
  return [...new Set(out)];
}

/**
 * Is this Claude exchange a turn that is still running? No terminal
 * stop_reason, no newer turn after it, and written to within
 * CLAUDE_RUNNING_IDLE_MS. Exchanges built before these fields existed (no
 * lastMessageAt) count as not running, which is the old behaviour.
 */
function isRunningClaudeExchange(ex, now = Date.now()) {
  if (!ex || ex.closedByNextTurn) return false;
  if (CLAUDE_TERMINAL_STOPS.has(ex.stopReason)) return false;
  if (ex.stopReason === 'continuation') return false;
  const at = ex.lastMessageAt ? Date.parse(ex.lastMessageAt) : NaN;
  if (!Number.isFinite(at)) return false;
  return now - at < CLAUDE_RUNNING_IDLE_MS;
}

// Tools whose -o / --output names a file they create.
const DOC_GENERATORS = new Set(['pandoc', 'mmdc', 'gsd-browser', 'weasyprint', 'markdown-pdf', 'md-to-pdf', 'asciidoctor']);

/**
 * The simple commands of a shell text (heredoc bodies already removed), each
 * as its words with quotes stripped. Splits on newlines, `;`, `&&`, `||` and
 * `|` outside quotes. Words that hold a `$` or a backtick keep them, so callers
 * can tell a computed word from a literal one.
 */
function simpleCommands(text) {
  const cmds = [];
  let words = [];
  let word = '';
  let quote = null;
  let inWord = false;
  const endWord = () => { if (inWord) words.push(word); word = ''; inWord = false; };
  const endCmd = () => { endWord(); if (words.length) cmds.push(words); words = []; };
  const t = String(text || '');
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (quote) {
      if (c === quote) quote = null; else word += c;
      continue;
    }
    if (c === "'" || c === '"') { quote = c; inWord = true; continue; }
    if (c === '\\' && i + 1 < t.length) { word += t[++i]; inWord = true; continue; }
    if (c === '\n' || c === ';' || c === '|' || (c === '&' && t[i + 1] === '&')) {
      if (c === '&' || (c === '|' && t[i + 1] === '|')) i++;
      endCmd();
      continue;
    }
    if (c === ' ' || c === '\t') { endWord(); continue; }
    word += c; inWord = true;
  }
  endCmd();
  return cmds;
}

/**
 * Literal arguments after the script of an interpreter reading it from stdin:
 * `python3 -I - lib/x.mjs <<'PY'` → ['lib/x.mjs']. A computed argument keeps
 * its slot as null, so sys.argv indexes stay aligned.
 */
function scriptArgv(head) {
  const words = simpleCommands(head).at(-1) || [];
  const at = words.findIndex((w) => SCRIPT_INTERPRETER_RE.test(path.basename(w)));
  if (at < 0) return [];
  const rest = words.slice(at + 1);
  const dash = rest.indexOf('-');
  if (dash < 0) return [];
  return rest.slice(dash + 1).map((w) => (/[$`*]/.test(w) ? null : w));
}

/**
 * Shell redirection targets that are worth calling artifacts.
 *
 * WHY THIS IS DELIBERATELY NARROW. Bash dominates the tool mix (1667 of the
 * sampled calls in this repo's transcripts), so it is tempting to treat it as
 * the big missing artifact source. Measured against that corpus, it is not: only
 * 136 commands carry any write signal at all, and the unfiltered matches are
 * dominated by two kinds of junk —
 *
 *   - scratchpad and /tmp throwaways (`/tmp/sl-fail.txt`, `…/scratchpad/probe.py`),
 *     which are writes but not artifacts; and
 *   - heredoc bodies and shell keywords parsed as filenames (`EOF`, `for`, `idx`,
 *     `0x1100`, `-rf`) — a commit message written through `git commit -F - <<'EOF'`
 *     contains arbitrary prose, including redirection characters.
 *
 * An Artifacts line full of `/tmp` paths and the word `EOF` is strictly worse
 * than "none", so every rule here is high-confidence or absent. Heredoc bodies
 * are removed BEFORE scanning, which is what makes the rest safe.
 *
 * Covered: `> f`, `>> f`, `tee [-a] f`, `sed -i … f`. Not covered, on purpose:
 * `cp`/`mv` destinations (indistinguishable from their many flag forms without a
 * real parser) and anything reached through a variable.
 */
function bashWriteTargets(command) {
  const cmd = String(command || '');
  if (!cmd) return [];

  // Drop heredoc bodies: everything from `<<WORD` / `<<'WORD'` to the line that
  // is exactly WORD. Without this the body's prose is scanned as shell.
  let text = cmd;
  const heredoc = /<<-?\s*(['"]?)([A-Za-z_][\w-]*)\1/g;
  let m;
  const cuts = [];
  const scripted = [];
  while ((m = heredoc.exec(cmd)) !== null) {
    const bodyStart = cmd.indexOf('\n', m.index);
    if (bodyStart < 0) { cuts.push([m.index, cmd.length]); continue; }
    const end = cmd.indexOf(`\n${m[2]}`, bodyStart);
    cuts.push([bodyStart, end < 0 ? cmd.length : end + m[2].length + 1]);
    // Resume AFTER the body: a `<<'EOF'` inside it (a test fixture, a quoted
    // command) is the body's data, not another heredoc of this command.
    heredoc.lastIndex = Math.max(heredoc.lastIndex, end < 0 ? cmd.length : end + m[2].length + 1);
    // A heredoc fed to an interpreter is a program, not prose: read its writes.
    const head = cmd.slice(cmd.lastIndexOf('\n', m.index) + 1, m.index);
    if (SCRIPT_INTERPRETER_RE.test(head)) {
      const lang = /\b(?:node|bun|deno)\b/.test(head) ? 'js' : 'python';
      for (const p of scriptWriteTargets(cmd.slice(bodyStart + 1, end < 0 ? cmd.length : end), lang, scriptArgv(head))) {
        scripted.push({ p, before: cmd.slice(0, m.index) });
      }
    }
  }
  for (const [s, e] of cuts.reverse()) text = text.slice(0, s) + '\n' + text.slice(e);

  const out = [];
  const add = (p) => {
    if (!p) return;
    const clean = p.replace(/^['"]|['"]$/g, '');
    // A target must look like a path and must not be computed at run time.
    if (!clean || clean.includes('$') || clean.includes('`') || clean.includes('*')) return;
    if (clean.startsWith('/dev/') || clean.startsWith('&')) return;
    // Nothing a turn does writes an artifact into a system directory, and these
    // paths DO turn up as bare words next to a redirect — `/bin/bash -n script`
    // in a command that also redirects elsewhere. Treating an interpreter path
    // as a file the turn edited is the most misleading artifact of all.
    if (/^\/(?:bin|sbin|usr|etc|opt|System|Library|Applications|Volumes)\//.test(clean)) return;
    // A sed script that reached here as a bare word: `s/old/new/g`. It is an
    // argument, not a destination.
    if (/^[a-z]\/.*\/.*\/[a-z]*$/.test(clean)) return;
    // …or the head of one cut at a `|` alternation: 's/GITHUB_TOKEN|GITLAB_TOKEN/…/'.
    if (/^[sy]\/[^/]*$/.test(clean)) return;
    if (clean.endsWith('/')) return;                  // a directory, not a file
    if (/(^|\/)\.git(\/|$)/.test(clean)) return;      // git internals
    // Build/test output captured for reading back. A real write, but a
    // transcript of a command — not a thing the turn authored.
    if (/\.log$/.test(clean) || clean.startsWith('.logs/')) return;
    if (!clean.includes('/') && !/\.[A-Za-z0-9]+$/.test(clean)) return; // EOF, idx, for
    if (SCRATCH_PATH_RE.test(clean)) return;
    if (!out.includes(clean)) out.push(clean);
  };

  // Redirections are scanned with quoted spans blanked out, because a `>` inside
  // a quoted argument is somebody else's operator, not a shell redirect:
  // `awk 'length>80'`, `grep -n "fetcherRef.current("`, and every `x => x.id` in
  // a `node -e '…'` or `gsd-browser eval '…'` script. Measured on the transcript
  // corpus, those were the whole remaining false-positive population — blanking
  // quotes took 175 targets down to 15, with no true positive lost.
  //
  // The cost is a redirect whose target is itself quoted (`cat > 'my file.md'`),
  // which is dropped. That is the right side to err on: a missed artifact is a
  // gap, an invented one is a lie. `sed` is matched on the UNBLANKED text below
  // precisely because its script argument is always quoted.
  // Command substitutions are blanked FIRST. `"$(wc -l < "$F" | tr -d ' ')"`
  // nests a quote inside a quote, which slides the naive pair-matching below out
  // of phase for the rest of the line and lets operators leak out of the region
  // that was supposed to hide them.
  let flat = text;
  for (let i = 0; i < 4; i++) {
    const next = flat.replace(/\$\([^()]*\)/g, (s) => ' '.repeat(s.length));
    if (next === flat) break;
    flat = next;
  }
  const unquoted = flat.replace(/'[^']*'|"[^"]*"/g, (q) => ' '.repeat(q.length));
  for (const r of unquoted.matchAll(/(?<![0-9&=])>>?\s*(?![&|])([\w./~@+-]+)/g)) add(r[1]);
  for (const r of unquoted.matchAll(/\btee\b\s+(?:-a\s+)?([\w./~@+-]+)/g)) add(r[1]);
  // `sed -i` (GNU) and `sed -i ''` (BSD/macOS): the file is the last bare word.
  for (const r of text.matchAll(/\bsed\b\s+(?:-[^\s]+\s+|''\s+|""\s+)*-i[^\s]*\s+(?:''\s+|""\s+)?(?:-[^\s]+\s+)*(?:'[^']*'|"[^"]*"|[^\s;|&]+)\s+(['"]?[\w./~@+-]+['"]?)/g)) add(r[1]);
  // Document generators write the file named by -o / --output:
  // `pandoc a.md -o a.html`, `gsd-browser save-pdf --output r.pdf`, `mmdc -o d.svg`.
  // cp / mv / install / git mv: the destination of the plain two-operand form,
  // when it names a file (has an extension). A destination directory, more
  // operands, or anything computed stays out: a missed artifact is a gap, an
  // invented one is a lie (see the header).
  for (const words of simpleCommands(text)) {
    let w = words;
    while (w.length && (/^(?:sudo|env|command|exec|time|nohup|npx|bunx|[A-Za-z_]\w*=\S*)$/.test(w[0])
      || (/^(?:npx|bunx)$/.test(words[0]) && /^-/.test(w[0])))) w = w.slice(1);
    const tool = path.basename(w[0] || '');
    if (DOC_GENERATORS.has(tool)) {
      for (let i = 1; i < w.length; i++) {
        const o = w[i].match(/^--output=(.+)$/);
        if (o) add(o[1]);
        else if ((w[i] === '-o' || w[i] === '--output') && w[i + 1]) add(w[i + 1]);
      }
    }
    const mover = tool === 'git' && w[1] === 'mv' ? w.slice(2) : (['cp', 'mv', 'install'].includes(tool) ? w.slice(1) : null);
    if (mover) {
      const ops = [];
      for (let i = 0; i < mover.length; i++) {
        if (tool === 'install' && /^-[mogt]$/.test(mover[i])) { i++; continue; }
        if (!mover[i].startsWith('-')) ops.push(mover[i]);
      }
      const dest = ops[1];
      if (ops.length === 2 && /\.[A-Za-z0-9]+$/.test(path.basename(dest))) add(dest);
    }
  }
  // Inline programs: `python3 -c "…"`, `node -e '…'`.
  for (const r of text.matchAll(/\b(python3?|node|bun|ruby|perl)\s+-[ce]\s+(['"])([\s\S]*?)\2(?=\s|$)/g)) {
    for (const p of scriptWriteTargets(r[3], /^(?:node|bun)$/.test(r[1]) ? 'js' : 'python')) {
      scripted.push({ p, before: text.slice(0, r.index) });
    }
  }

  // A leading `cd DIR &&` / `cd DIR;` is the command's working directory
  // (Claude Code starts every Bash call in the project root), so a relative
  // target is relative to DIR: `cd glass/overlay/docs/puml && plantuml …` wrote
  // glass/overlay/docs/puml/x.png, not x.png in the root.
  //
  // One literal `cd` anywhere sets that directory. A `cd` into a variable
  // (`cd $Q/sandbox`), into a scratch area, or more than one `cd`, leaves a
  // relative target's location unknown — it is dropped rather than reported as
  // a root-level file: `cd $Q/sandbox && printf … > harvest.csv` put a bare
  // "harvest.csv" (a throwaway sandbox) on rows as if it were repo work.
  //
  // A script's writes resolve against the `cd`s BEFORE its heredoc: in
  // `cd glass-ui && python3 - <<'PY' … PY\ncd .. && npx tsc`, the second cd
  // runs after the write and does not make it ambiguous. A redirect's position
  // is not tracked, so it takes the whole command's cds.
  const cdsIn = (s) => [...s.matchAll(/(?:^|&&|;|\|\||\n)\s*cd\s+(['"]?)([^\s;&|'"]+)\1/g)].map((c) => c[2]);
  // undefined: no cd (the project root) · string: that directory · null: unknown
  const dirOf = (cds) => (cds.length === 0 ? undefined
    : cds.length === 1 && !/[$`]/.test(cds[0]) ? cds[0].replace(/^~(?=\/|$)/, os.homedir()) : null);
  const place = (p, dir) => (path.isAbsolute(p) || p.startsWith('~') || dir === undefined ? p
    : dir ? path.join(dir, p) : null);

  const shellDir = dirOf(cdsIn(text));
  const resolved = [
    ...out.map((p) => place(p, shellDir)),
    ...scripted.map(({ p, before }) => place(p, dirOf(cdsIn(before)))),
  ];
  return [...new Set(resolved.filter((p) => p && !SCRATCH_PATH_RE.test(p)))];
}

/**
 * Files an exchange touched: Edit/Write-family → modified, Read → read, and a
 * shell call's redirection targets → modified.
 *
 * A FREE FUNCTION, not just a method, because the backfill tools must derive
 * artifacts with EXACTLY the rules the live tap uses. They each used to inline a
 * weaker copy (Edit/Write only, `file_path`/`filePath` only), so re-deriving a
 * row's artifacts could disagree with the daemon that originally wrote it.
 * `_extractFileChanges` delegates here and stays the monitor's entry point.
 *
 * Order preserved, de-duplicated.
 *
 * @param {object[]} exchanges
 * @returns {{ modifiedFiles: string[], readFiles: string[] }}
 */
function extractFileChanges(exchanges) {
  const modifiedFiles = [];
  const readFiles = [];
  for (const exchange of exchanges || []) {
    if (!exchange?.toolCalls) continue;
    for (const tc of exchange.toolCalls) {
      const args = toolCallArgs(tc);
      const toolName = String(tc.name || '').toLowerCase();

      // A shell call carries its work in a command string, not a path argument,
      // so it is resolved before the path lookup below — which would otherwise
      // see no `file_path` and skip the call entirely.
      if (SHELL_TOOL_NAMES.has(toolName)) {
        for (const p of bashWriteTargets(args.command || args.cmd || args.script)) {
          if (!modifiedFiles.includes(p)) modifiedFiles.push(p);
        }
        continue;
      }

      // apply_patch / patch: the paths ride inside the patch text, not in an
      // argument (opencode `patchText`, copilot a raw string).
      if (MODIFY_TOOL_NAMES.has(toolName) || toolName.includes('patch')) {
        const texts = [args.patchText, args.patch, args.input, args.diff, tc?.input, tc?.arguments]
          .filter((t) => typeof t === 'string');
        for (const t of texts) {
          for (const raw of patchTargets(t)) {
            const p = plausibleArtifactPath(raw);
            if (p && !modifiedFiles.includes(p)) modifiedFiles.push(p);
          }
        }
      }

      const filePath = PATH_ARG_KEYS.map((k) => args[k]).find(Boolean);
      if (!filePath) continue;
      // Agent-agnostic tool-name matching. Claude emits capitalized names
      // (Edit/Write/Read); opencode maps `part.tool` verbatim → lowercase
      // (edit/write/read); other agents (copilot/pi) vary too. Match
      // case-insensitively across the known file-mutation / read tool variants
      // so artifacts are captured regardless of which agent produced the turn.
      if (MODIFY_TOOL_NAMES.has(toolName)) {
        // A scratchpad / tmp write is real but is not an artifact of the work —
        // the same rule the shell scan applies (14 rows listed one checklist.py).
        if (SCRATCH_PATH_RE.test(filePath)) continue;
        if (!modifiedFiles.includes(filePath)) modifiedFiles.push(filePath);
      } else if (READ_TOOL_NAMES.has(toolName)) {
        if (!readFiles.includes(filePath)) readFiles.push(filePath);
      }
    }
  }
  return { modifiedFiles, readFiles };
}

const AGENT_TOOL_NAMES = new Set(['agent', 'task']);

/** Sub-agent ids an exchange launched (Agent result) or was notified about (<task-id>). */
function subagentIdsOf(exchange) {
  const ids = [];
  const text = (c) => (typeof c === 'string' ? c
    : Array.isArray(c) ? c.map((b) => (typeof b?.text === 'string' ? b.text : '')).join('\n') : '');
  const agentCalls = new Set((exchange?.toolCalls || [])
    .filter((tc) => AGENT_TOOL_NAMES.has(String(tc?.name || '').toLowerCase()))
    .map((tc) => tc.id));
  for (const r of exchange?.toolResults || []) {
    if (!agentCalls.has(r?.tool_use_id)) continue;
    for (const m of text(r.content).matchAll(/agentId:\s*([a-z0-9]{8,})/gi)) ids.push(m[1]);
  }
  for (const m of String(exchange?.userMessage || '').matchAll(/<task-id>\s*([a-z0-9]{8,})\s*<\/task-id>/gi)) ids.push(m[1]);
  return [...new Set(ids)];
}

/**
 * Files changed by the sub-agents a turn ran (Claude's Agent tool).
 *
 * A sub-agent's edits live in its own transcript,
 * `<session>.jsonl` → `<session>/subagents/agent-<id>.jsonl`; the parent turn
 * shows only the `Agent` call, so a turn that delegated all of its editing
 * reported "Artifacts: none". The id comes from the Agent result (`agentId: …`,
 * 30 of 31 calls measured; the other was refused before it ran) or, for a
 * background agent, from the `<task-id>` of its completion notification — the
 * turn that receives it is the one that sees the finished work.
 *
 * @param {object[]} exchanges
 * @param {string} transcriptPath the parent session's .jsonl
 * @param {{readFile?: (f: string) => string}} [o]
 * @returns {{ modifiedFiles: string[], readFiles: string[] }}
 */
function subagentFileChanges(exchanges, transcriptPath, { readFile = (f) => fs.readFileSync(f, 'utf8') } = {}) {
  const none = { modifiedFiles: [], readFiles: [] };
  if (typeof transcriptPath !== 'string' || !transcriptPath.endsWith('.jsonl')) return none;
  const dir = path.join(transcriptPath.slice(0, -'.jsonl'.length), 'subagents');
  const toolCalls = [];
  for (const id of new Set((exchanges || []).flatMap(subagentIdsOf))) {
    let raw;
    try { raw = readFile(path.join(dir, `agent-${id}.jsonl`)); } catch { continue; }
    for (const line of String(raw).split('\n')) {
      if (!line.includes('"tool_use"')) continue;
      let entry;
      try { entry = JSON.parse(line); } catch { continue; }
      const content = entry?.message?.content;
      if (!Array.isArray(content)) continue;
      for (const b of content) if (b?.type === 'tool_use') toolCalls.push({ name: b.name, input: b.input, id: b.id });
    }
  }
  return toolCalls.length ? extractFileChanges([{ toolCalls }]) : none;
}

/**
 * An absolute path inside the project → repo-relative, so one file is listed
 * one way whether it came from Write (absolute) or a heredoc (relative).
 */
function relativizeArtifact(p, projectPath) {
  if (!projectPath || typeof p !== 'string' || !path.isAbsolute(p)) return p;
  const rel = path.relative(projectPath, p);
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : p;
}

// CR-02: stamp a message timestamp WITHOUT ever throwing. An absent/unparseable
// exchange.timestamp makes new Date(...).toISOString() throw
// RangeError: Invalid time value — and this runs from a .then() in a long-lived
// daemon, so the throw would become an unhandled rejection. Fall back to
// wall-clock instead of crashing the observation pipeline.
function safeIso(ts) {
  const ms = Date.parse(ts ?? '');
  return Number.isFinite(ms) ? new Date(ms).toISOString() : new Date().toISOString();
}

// ConfigurableRedactor instance for consistent redaction
let redactor = null;

// Initialize redactor with configuration
async function initializeRedactor() {
  if (!redactor) {
    const candidate = new ConfigurableRedactor({
      configPath: path.join(HOST_CODING_PATH, 'config', 'redaction', 'redaction-patterns.json'),
      debug: false
    });
    // Initialize BEFORE assigning the singleton — otherwise a thrown init()
    // leaves a half-baked instance behind and every subsequent redact() call
    // throws "not initialized", silently stalling the whole pipeline.
    await candidate.initialize();
    redactor = candidate;
  }
  return redactor;
}

// Function to redact API keys and secrets from text using ConfigurableRedactor
async function redactSecrets(text) {
  if (!text) return text;
  
  // NO FALLBACKS - fail properly if redactor can't initialize
  const redactorInstance = await initializeRedactor();
  return redactorInstance.redact(text);
}

// Exit-code contract (paired with the launchd plist `KeepAlive:{SuccessfulExit:false}`):
//   exit 0                 → "intentional, do NOT relaunch" — a clean defer to a
//                            healthy holder (duplicate) or a signal-driven stop.
//   exit ETM_EXIT_RELAUNCH → "relaunch me" — idle-cycle auto-exit; launchd brings
//                            it back to catch a session resumed after the idle window.
//   exit 1                 → error/crash — launchd relaunches (non-zero).
// This is what fixes the duplicate-spawn churn: under KeepAlive:true a clean defer
// (formerly exit 1) was treated as a crash and respawned every ThrottleInterval (15s),
// storming forever while a healthy holder existed. A defer now exits 0 → no relaunch.
const ETM_EXIT_RELAUNCH = 70; // non-zero sentinel: "stopped on purpose, please relaunch"

class EnhancedTranscriptMonitor {
  constructor(config = {}) {
    // Initialize debug early so it can be used in getProjectPath
    this.debug_enabled = config.debug || process.env.TRANSCRIPT_DEBUG === 'true';

    // Detect agent type: 'claude' (default) or 'copilot'
    this.agentType = config.agent || process.env.CODING_AGENT || 'claude';
    
    this.config = {
      checkInterval: config.checkInterval || 2000, // More frequent for prompt detection
      projectPath: config.projectPath || this.getProjectPath(config),
      debug: this.debug_enabled,
      sessionDuration: config.sessionDuration || 7200000, // 2 hours (generous for debugging)
      timezone: config.timezone || getTimezone(), // Use central timezone config
      // Phase 33: healthFile path retired — coordinator owns the SoT now.
      // The field is left undefined; legacy callers that referenced it are
      // replaced by _postSignal calls in updateHealthFile/cleanupHealthFile.
      healthFile: undefined,
      mode: config.mode || 'all', // Processing mode: 'all' or 'foreign'
      ...config
    };
    
    // Store options for methods to access
    this.options = config;

    // Initialize Process State Manager for preventing multiple instances
    this.processStateManager = new ProcessStateManager();
    this.serviceRegistered = false;

    this.transcriptPath = this.findCurrentTranscript();

    // State file for persisting lastProcessedUuid across restarts
    this.stateFile = this.getStateFilePath();
    this.lastProcessedUuid = this.loadLastProcessedUuid();
    this.exchangeCount = 0;
    this.lastFileSize = 0;

    // Multi-transcript tracking: process ALL active transcripts simultaneously
    // Each entry: { lastFileSize, lastProcessedUuid, agentType }
    this.trackedTranscripts = new Map();
    this._initMultiTranscriptTracking();

    // Idle timeout: auto-exit if no transcript activity for this duration
    // This prevents orphaned monitors when Claude sessions are force-quit
    this.idleTimeout = config.idleTimeout || 1800000; // 30 minutes default
    this.lastActivityTime = Date.now(); // Track when we last saw transcript activity
    // Phase 36: real-content-activity timestamp. Unlike lastActivityTime (seeded
    // at construction), this stays null until we OBSERVE genuine transcript growth
    // (OpenCode message-count increase or file-size growth). The status line uses
    // it as the authoritative "session is actively working" signal so a long agent
    // turn stays 🟢 even when the sparse, hourly-bucketed specstory .md mtime lags
    // past the 45-min promotion cap — while a woke-but-idle session (no growth) is
    // NOT falsely promoted. See combined-status-line.js promotion logic.
    this.lastContentActivityTs = null;
    this._contentBaselined = false;

    // In-progress observations: fire an extra observation each time the live
    // prompt-set accumulates this many model output tokens. 0 disables. Tuned to
    // 30k (see progress-fire.mjs); override via config or ETM_PROGRESS_TOKEN_DELTA.
    this.progressTokenDelta = config.progressTokenDelta ??
      (process.env.ETM_PROGRESS_TOKEN_DELTA != null
        ? Number(process.env.ETM_PROGRESS_TOKEN_DELTA)
        : DEFAULT_PROGRESS_TOKEN_DELTA);
    // Wall-clock companion to progressTokenDelta: fire an in-progress observation
    // when a live turn has been in flight this many ms since the last fire (or
    // turn start), REGARDLESS of output tokens. This is the ONLY long-turn
    // coverage that works for opencode/copilot/pi — their normalized
    // transcripts carry no usage.output_tokens (see readOpenCodeMessages), so
    // sumOutputTokens is always 0 and the token-delta trigger is inert. Without
    // it, a long autonomous non-Claude turn writes zero observations until the
    // next user prompt (root cause of the orange [📚] badge during active
    // opencode work). 0 disables; override via ETM_PROGRESS_ELAPSED_MS.
    this.progressElapsedMs = config.progressElapsedMs ??
      (process.env.ETM_PROGRESS_ELAPSED_MS != null
        ? Number(process.env.ETM_PROGRESS_ELAPSED_MS)
        : 5 * 60 * 1000);
    // Fire cursors — persisted across restarts so a mid-turn restart never
    // re-fires already-fired exchanges (which produced near-duplicate
    // observations the obs-api dedup couldn't merge). Loaded from the state file:
    //   _lastFiredExchangeUuid — last fired batch uuid per cursorKey (dedup boundary)
    //   _progressFiredTokens   — output-token mark per cursorKey (in-progress fires)
    //   _progressFiredAt       — wall-clock ms of the last progress fire per cursorKey
    const _persisted = this._loadPersistedState();
    this._lastFiredExchangeUuid = new Map(Object.entries(_persisted.firedExchangeCursors || {}));
    this._progressFiredTokens = new Map(Object.entries(_persisted.progressFiredTokens || {}));
    this._progressFiredAt = new Map(Object.entries(_persisted.progressFiredAt || {}));
    //   _lastFiredExchangeTs   — start time (ms) of that last fired exchange. The
    //                            uuid cursor only relocates inside the set that
    //                            holds it; a REPLAY of older prompt sets (a stale
    //                            read cursor, see _cursorFor) passes sets without
    //                            it, and every one used to re-fire. Anything that
    //                            started at or before this time has been fired.
    this._lastFiredExchangeTs = new Map(Object.entries(_persisted.firedExchangeTs || {}).map(([k, v]) => [k, Number(v)]));
    // Read cursor (lastProcessedUuid) of every transcript this monitor has
    // handled but is not reading right now — a dropped tracker, or the previous
    // primary after a switch. lastProcessedUuid itself belongs to ONE transcript
    // (this.transcriptPath); carrying it across a switch made the new transcript
    // replay its last 10 exchanges (cursor not found) or everything after an old
    // position (found far back). See _cursorFor.
    this._knownCursors = new Map();
    for (const [tPath, st] of Object.entries(_persisted.perTranscript || {})) {
      if (st && st.lastProcessedUuid) this._knownCursors.set(tPath, st.lastProcessedUuid);
    }
    // Last-seen turn START id per cursorKey — detects turn boundaries so the
    // wall-clock reference and token mark reset when a new turn begins (not
    // persisted: on restart the first poll re-seeds from the live set's start).
    this._progressTurnKey = new Map();
    // Monotonic per-process counter making every progress snapshot uuid unique —
    // token-based fires embed the (growing) token mark, but time-based fires can
    // recur with an unchanged mark (0 for opencode), so a seq guarantees distinct
    // dedup identities across successive snapshots of the same turn.
    this._progressSnapshotSeq = 0;

    // Initialize adaptive exchange extractor for streaming processing
    this.adaptiveExtractor = new AdaptiveExchangeExtractor();
    
    // Initialize LSL File Manager for size monitoring and rotation
    this.fileManager = new LSLFileManager({
      maxFileSize: config.maxFileSize || (50 * 1024 * 1024), // 50MB default
      rotationThreshold: config.rotationThreshold || (40 * 1024 * 1024), // 40MB rotation trigger
      enableCompression: false, // Disabled - keep files uncompressed
      compressionLevel: config.compressionLevel || 6,
      maxArchivedFiles: config.maxArchivedFiles || 50,
      monitoringInterval: config.fileMonitoringInterval || (5 * 60 * 1000), // 5 minutes
      enableRealTimeMonitoring: config.enableFileMonitoring !== false,
      debug: this.debug_enabled
    });
    this.isProcessing = false;
    this.isProcessingSince = 0;
    this.lastObservationWriteAt = Date.now();
    this._lastStallDetectAt = 0;
    this.currentUserPromptSet = [];
    this.lastUserPromptTime = null;
    this.sessionFiles = new Map(); // Track multiple session files
    
    // Is the LSL redirect on for this installation?
    //
    // Resolved ONCE, here, rather than per prompt set. `applyTier: 'apply'` for
    // this feature means exactly that: a flip lands on the next ETM generation.
    // The health coordinator respawns a dead ETM within 30s, so "next
    // generation" is seconds away — and resolving per prompt set would put a
    // config stat() on the hot path and let one long session route half its
    // turns one way and half the other.
    //
    // isEnabled() fails CLOSED (a broken features.yaml resolves to false), which
    // for this feature is the safe direction: no redirect means every turn stays
    // in the project that produced it. The failure mode of the other direction
    // is a colleague's turns silently leaving their repo.
    this.lslRedirectEnabled = featureEnabled('lsl-redirect');

    // Initialize reliable coding classifier for local classification.
    // Only built when the redirect is on AND we are not the tools repo — it
    // exists solely to answer "should this turn be redirected?", and in the
    // tools repo the answer is already no (determineTargetProject returns early).
    // Same shape as scripts/batch-lsl-processor.js, which has always skipped it.
    this.reliableCodingClassifier = null;
    this.reliableCodingClassifierReady = false;
    if (this.lslRedirectEnabled && !isToolsRepo(this.config.projectPath)) {
      this.initializeReliableCodingClassifier().catch(err => {
        console.error('Reliable coding classifier initialization failed:', err.message);
      });
    } else {
      this.reliableCodingClassifierReady = true; // nothing to wait for
      if (!this.lslRedirectEnabled) {
        process.stderr.write('[LSL] lsl-redirect is off — every prompt set stays in its own project\n');
      }
    }

    // Semantic analyzer removed — all LLM calls route through the LLM proxy (port 12435)
    // SemanticAnalyzer called APIs directly (no proxy support), hanging on VPN
    this.semanticAnalyzer = null;

    // Observation tap - fire-and-forget per D-04 (Phase 23)
    this.observationWriter = null;
    this._lastObservationId = null; // Track last written observation for cross-prompt-set artifact updates
    // Fix (b): rolling buffer of recent artifact patches, keyed by
    // `${agent}::${sorted-files}`, value `{ agent, files, atMs }`. The periodic
    // sweep re-applies these for a bounded window so an observation that lands
    // AFTER its edit batch's immediate patch ran (async LLM enrichment / offline
    // retry race) still gets its "Artifacts: none" backfilled on a later tick.
    this._recentArtifactPatches = new Map();
    this._initObservationWriter();

    // Initialize classification logger for tracking 4-layer classification
    // decisions. It exists to trace the redirect decision, so it follows the
    // same gate as the classifier that produces those decisions: with
    // lsl-redirect off there is no decision to trace, and building it would
    // create an empty logs/classification/ tree in every project it monitors.
    this.classificationLogger = null;
    try {
      if (!this.lslRedirectEnabled || isToolsRepo(this.config.projectPath)) {
        throw new SkipClassificationLogger();
      }
      const projectName = path.basename(this.config.projectPath);
      const userHash = UserHashGenerator.generateHash({ debug: false });
      const codingRepo = process.env.CODING_TOOLS_PATH || process.env.CODING_REPO || codingRoot;

      this.classificationLogger = new ClassificationLogger({
        projectPath: this.config.projectPath, // CRITICAL: Pass projectPath for correct log directory
        projectName: projectName,
        sessionId: `live-${Date.now()}`,
        userHash: userHash,
        codingRepo: codingRepo // CRITICAL: Pass coding repo for redirected logs
      });
      this.classificationLogger.initializeLogFile();
      this.debug('Classification logger initialized');
    } catch (error) {
      if (!(error instanceof SkipClassificationLogger)) {
        console.error('Failed to initialize classification logger:', error.message);
      }
      this.classificationLogger = null;
    }

    // Track LSL line numbers for each exchange
    this.exchangeLineNumbers = new Map(); // Map exchange ID to {start, end} line numbers

    // Phase 33 D-09: read session id from env vars set by bin/coding via
    // scripts/launch-agent-common.sh:67-76. Fall back to a process-derived id only
    // for diagnostic display — the env-var path is authoritative.
    this.sessionId =
      process.env.CLAUDE_SESSION_ID ||
      process.env.SESSION_ID ||
      `etm-${process.pid}-${Date.now()}`;
  }

  /**
   * Phase 33: POST a signal to the coordinator instead of writing to disk.
   * Failure is logged at debug level only — coordinator marks this session
   * 'stopped' after >15s with no signal (D-10), which is the correct
   * R6 surface (NEVER 'healthy' on exception).
   */
  async _postSignal(signal, { timeoutMs } = {}) {
    const url = process.env.HEALTH_COORDINATOR_URL || 'http://localhost:3034';
    try {
      const r = await fetch(`${url}/signals`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(signal),
        // Opt-in only: the shutdown goodbye is awaited on the exit path and must
        // never hang there. Per-poll heartbeats pass nothing and keep their
        // existing unbounded behaviour.
        ...(timeoutMs ? { signal: AbortSignal.timeout(timeoutMs) } : {})
      });
      if (!r.ok) {
        this.debug(`signal POST returned ${r.status}`);
      }
    } catch (err) {
      this.debug(`signal POST failed: ${err.message}`);
    }
  }

  /**
   * Liveness probe for the singleton lock holder. The PSM singleton check only
   * knows "is the PID alive" — but a wedged ETM stays alive and held the lock for
   * days while writing nothing (orphan PID 28215), because every restart saw
   * "already running" and exited. This reuses the INDEPENDENT liveness signals
   * the holder publishes in its `lsl_heartbeat` to the coordinator and returns
   * BOTH reclaim signals (policy lives in singleton-reclaim.mjs):
   *
   *   • staleMs — now − holder.lastBeat. The holder beats on every poll, so a
   *     WEDGED POLL LOOP goes stale here even though its PID is alive (25→28 June
   *     outage fix). null when unprovable (coordinator unreachable / no entry for
   *     pid) → caller MUST defer (never kill a holder we can't prove is wedged).
   *   • stalled — the holder is heartbeating fresh but self-reports
   *     `status: 'stalled'` (no observation written for >5min despite an actively
   *     appended transcript). Catches the HEARTBEATING-BUT-NOT-WRITING holder the
   *     staleMs probe is blind to — the failure that silenced the stream while the
   *     lock looked healthy.
   *
   * Matches the holder's `lsl` entry by pid embedded in the key (shape
   * `etm-<pid>-<start>:project`). Bounded by a 2s AbortSignal so the singleton
   * check can never hang on it.
   */
  async _probeHolderLiveness(pid, reclaimStaleMs) {
    const url = process.env.HEALTH_COORDINATOR_URL || 'http://localhost:3034';
    try {
      const r = await fetch(`${url}/health/state`, { signal: AbortSignal.timeout(2000) });
      if (!r.ok) return { staleMs: null, stalled: false };
      const state = await r.json();
      const lsl = state?.lsl || {};
      // Match the holder's lsl entry by its reported pid; the key embeds a pid
      // only for a process-derived id (etm-<pid>-...), never for a launcher's.
      const entry = Object.values(lsl).find((e) => e?.pid === pid)
        || Object.entries(lsl).find(([key]) => key.startsWith(`etm-${pid}-`))?.[1];
      // Pure policy: heartbeat-staleness AND the holder's self-reported
      // observation-stall (status:'stalled'). See singleton-reclaim.mjs.
      return evaluateHolderLiveness(entry, Date.now(), { reclaimStaleMs });
    } catch {
      // Unprovable (coordinator unreachable) → defer: never kill a holder we
      // can't prove is wedged.
      return { staleMs: null, stalled: false };
    }
  }

  /**
   * Get state file path for persisting lastProcessedUuid
   */
  getStateFilePath() {
    const projectName = path.basename(this.config.projectPath);
    const stateFileName = `${projectName}-transcript-monitor-state.json`;
    return path.join(transcriptMonitorDir(), stateFileName);
  }

  /**
   * Read the full persisted state object (or {} if absent/unreadable). Used at
   * construction to restore the fire cursors across restarts.
   */
  _loadPersistedState() {
    try {
      if (fs.existsSync(this.stateFile)) {
        return JSON.parse(fs.readFileSync(this.stateFile, 'utf-8')) || {};
      }
    } catch { /* ignore — fall back to empty */ }
    return {};
  }

  /**
   * Serialize the in-memory fire cursors for persistence. Bounded by pruning to
   * the most recent entries so the state file can't grow without limit across
   * many sessions (cursors are keyed by sessionId|transcriptPath).
   */
  _serializeFireCursors() {
    const MAX = 50;
    const prune = (map) => {
      const entries = [...(map || [])];
      const kept = entries.length > MAX ? entries.slice(entries.length - MAX) : entries;
      return Object.fromEntries(kept);
    };
    return {
      firedExchangeCursors: prune(this._lastFiredExchangeUuid),
      firedExchangeTs: prune(this._lastFiredExchangeTs),
      progressFiredTokens: prune(this._progressFiredTokens),
      progressFiredAt: prune(this._progressFiredAt),
    };
  }

  /**
   * Initialize multi-transcript tracking by discovering all active transcripts
   */
  _initMultiTranscriptTracking() {
    const allTranscripts = this.findAllActiveTranscripts();
    const savedState = this._loadMultiTranscriptState();

    for (const t of allTranscripts) {
      const saved = savedState[t.path] || {};
      this.trackedTranscripts.set(t.path, {
        lastFileSize: 0,
        lastProcessedUuid: saved.lastProcessedUuid || null,
        agentType: t.source,
        currentUserPromptSet: [],
        lastTranche: null
      });
    }

    // Ensure the primary transcript is in the tracked set
    if (this.transcriptPath && !this.trackedTranscripts.has(this.transcriptPath)) {
      this.trackedTranscripts.set(this.transcriptPath, {
        lastFileSize: 0,
        lastProcessedUuid: this.lastProcessedUuid,
        agentType: this.agentType,
        currentUserPromptSet: [],
        lastTranche: null
      });
    }

    if (this.trackedTranscripts.size > 1) {
      process.stderr.write(`[EnhancedTranscriptMonitor] Multi-transcript: tracking ${this.trackedTranscripts.size} active transcripts\n`);
    }
  }

  /**
   * Find ALL active transcripts for this project (Claude JSONL + Copilot events.jsonl)
   */
  findAllActiveTranscripts() {
    const transcripts = [];

    // Claude JSONL files
    const baseDir = path.join(os.homedir(), '.claude', 'projects');
    const projectName = this.getProjectDirName();
    const projectDir = path.join(baseDir, projectName);

    if (fs.existsSync(projectDir)) {
      try {
        const files = fs.readdirSync(projectDir)
          .filter(file => file.endsWith('.jsonl'))
          .map(file => {
            const filePath = path.join(projectDir, file);
            const stats = fs.statSync(filePath);
            return { path: filePath, mtime: stats.mtime, source: 'claude' };
          })
          .filter(f => (Date.now() - f.mtime.getTime()) < this.config.sessionDuration * 2);
        transcripts.push(...files);
      } catch (e) {
        this.debug(`Error scanning Claude transcripts: ${e.message}`);
      }
    }

    // Copilot events.jsonl
    const copilotTranscript = this.findCopilotTranscript();
    if (copilotTranscript) {
      transcripts.push({ path: copilotTranscript, mtime: new Date(), source: 'copilot' });
    }

    // OpenCode SQLite
    const openCodeTranscript = this.findOpenCodeTranscript();
    if (openCodeTranscript) {
      transcripts.push({ path: openCodeTranscript, mtime: new Date(), source: 'opencode' });
    }

    // pi session JSONL
    const piSessionDir = this.findPiSessionDir();
    if (piSessionDir && fs.existsSync(piSessionDir)) {
      try {
        const piFiles = fs.readdirSync(piSessionDir)
          .filter(f => f.endsWith('.jsonl'))
          .map(f => {
            const fp = path.join(piSessionDir, f);
            const stats = fs.statSync(fp);
            return { path: fp, mtime: stats.mtime, source: 'pi' };
          })
          .filter(f => (Date.now() - f.mtime.getTime()) < this.config.sessionDuration * 2);
        transcripts.push(...piFiles);
      } catch (e) {
        this.debug(`Error scanning pi sessions: ${e.message}`);
      }
    }

    return transcripts;
  }

  /** Remember a transcript's read cursor while it is not being read. */
  _rememberCursor(tPath, uuid) {
    if (!tPath || !uuid) return;
    this._knownCursors.delete(tPath); // re-insert: Map order = recency for pruning
    this._knownCursors.set(tPath, uuid);
  }

  /**
   * The read cursor to resume `tPath` from: its live tracker, the primary's own
   * cursor, or the one remembered when it was last read. null = never read here.
   */
  _cursorFor(tPath) {
    const tracker = this.trackedTranscripts.get(tPath);
    if (tracker && tracker.lastProcessedUuid) return tracker.lastProcessedUuid;
    if (tPath === this.transcriptPath && this.lastProcessedUuid) return this.lastProcessedUuid;
    return this._knownCursors.get(tPath) || null;
  }

  /** Make `newPath` the primary transcript, swapping in ITS read cursor. */
  _switchPrimaryTranscript(newPath) {
    this._rememberCursor(this.transcriptPath, this.lastProcessedUuid);
    const next = this._cursorFor(newPath);
    this.transcriptPath = newPath;
    this.lastProcessedUuid = next;
  }

  /**
   * Load per-transcript state from state file
   */
  _loadMultiTranscriptState() {
    try {
      if (fs.existsSync(this.stateFile)) {
        const state = JSON.parse(fs.readFileSync(this.stateFile, 'utf-8'));
        return state.perTranscript || {};
      }
    } catch { /* ignore */ }
    return {};
  }

  /**
   * Save per-transcript state to state file
   */
  _saveMultiTranscriptState() {
    try {
      const stateDir = path.dirname(this.stateFile);
      if (!fs.existsSync(stateDir)) {
        fs.mkdirSync(stateDir, { recursive: true });
      }

      // Merge with existing state to preserve primary lastProcessedUuid
      let existing = {};
      try {
        if (fs.existsSync(this.stateFile)) {
          existing = JSON.parse(fs.readFileSync(this.stateFile, 'utf-8'));
        }
      } catch { /* ignore */ }

      const perTranscript = {};
      // Transcripts no longer tracked keep their cursor (newest 50), so one that
      // comes back — or a restart — resumes where it was instead of replaying.
      for (const [tPath, uuid] of [...this._knownCursors].slice(-50)) {
        perTranscript[tPath] = { lastProcessedUuid: uuid };
      }
      for (const [tPath, tracker] of this.trackedTranscripts) {
        if (tracker.lastProcessedUuid) {
          perTranscript[tPath] = {
            lastProcessedUuid: tracker.lastProcessedUuid,
            lastUpdated: new Date().toISOString()
          };
        }
      }

      const state = {
        ...existing,
        lastProcessedUuid: this.lastProcessedUuid,
        transcriptPath: this.transcriptPath,
        perTranscript,
        ...this._serializeFireCursors(),
        lastUpdated: new Date().toISOString()
      };
      fs.writeFileSync(this.stateFile, JSON.stringify(state, null, 2));
    } catch (error) {
      this.debug(`Failed to save multi-transcript state: ${error.message}`);
    }
  }

  /**
   * Refresh the set of tracked transcripts (called periodically)
   */
  _refreshTrackedTranscripts() {
    const allTranscripts = this.findAllActiveTranscripts();
    let added = 0;
    let removed = 0;

    const activePaths = new Set(allTranscripts.map(t => t.path));

    // Add new transcripts
    for (const t of allTranscripts) {
      if (!this.trackedTranscripts.has(t.path)) {
        this.trackedTranscripts.set(t.path, {
          lastFileSize: 0,
          lastProcessedUuid: this._cursorFor(t.path),
          agentType: t.source,
          currentUserPromptSet: [],
          lastTranche: null
        });
        added++;
        process.stderr.write(`[EnhancedTranscriptMonitor] New transcript detected: ${path.basename(t.path)} (${t.source})\n`);
      }
    }

    // Remove stale transcripts (no longer in active set)
    for (const [tPath] of this.trackedTranscripts) {
      if (!activePaths.has(tPath)) {
        this._rememberCursor(tPath, this.trackedTranscripts.get(tPath)?.lastProcessedUuid);
        this.trackedTranscripts.delete(tPath);
        removed++;
      }
    }

    if (added > 0 || removed > 0) {
      process.stderr.write(`[EnhancedTranscriptMonitor] Transcript refresh: ${added} added, ${removed} removed, ${this.trackedTranscripts.size} total\n`);
    }
  }

  /**
   * Process all tracked transcripts for new content (multi-transcript main loop)
   */
  async _processAllTrackedTranscripts() {
    let anyNewContent = false;

    for (const [tPath, tracker] of this.trackedTranscripts) {
      try {
        // Detect new content: file size for file-based transcripts, message count for OpenCode
        let currentSize;
        if (this.isOpenCodePath(tPath)) {
          const sessionId = this.getOpenCodeSessionId(tPath);
          currentSize = this.getOpenCodeMessageCount(sessionId);
        } else {
          const stats = fs.statSync(tPath);
          currentSize = stats.size;
        }
        if (currentSize === tracker.lastFileSize) {
          // No new content — but check if this transcript has a stale prompt set to flush.
          // This is the KEY path: assistant finished responding, waiting for user input.
          // The prompt set is complete and should be flushed as an observation.
          if (tracker.currentUserPromptSet && tracker.currentUserPromptSet.length > 0) {
            const lastTs = tracker.currentUserPromptSet[tracker.currentUserPromptSet.length - 1].timestamp;
            const setAge = Date.now() - new Date(lastTs).getTime();
            if (setAge > 10000) {
              // Check agent-specific completion before flushing
              const completionState = this.isAssistantComplete(tPath, tracker.agentType, tracker.currentUserPromptSet);
              if (!completionState.complete) {
                // Safety cap: force flush after 5 minutes to prevent infinite buffering
                const firstTs = tracker.currentUserPromptSet[0].timestamp;
                const setDuration = Date.now() - new Date(firstTs).getTime();
                if (setDuration <= 5 * 60 * 1000) {
                  this.debug(`⏳ Deferring flush (${Math.round(setAge/1000)}s old): ${completionState.reason}`);
                  continue;
                }
                this.debug(`⚠️ Force-flushing after ${Math.round(setDuration/60000)}min despite: ${completionState.reason}`);
              }
              // Swap state to this transcript's context for the flush
              const savedPath = this.transcriptPath;
              const savedUuid = this.lastProcessedUuid;
              const savedAgent = this.agentType;
              this.transcriptPath = tPath;
              this.lastProcessedUuid = tracker.lastProcessedUuid;
              this.agentType = tracker.agentType;

              const setTranche = this.getCurrentTimetranche(tracker.currentUserPromptSet[0].timestamp);
              const target = await this.determineTargetProject(tracker.currentUserPromptSet);
              this.debug(`⏰ Flushing stale prompt set (no new content, ${Math.round(setAge/1000)}s old): ${tracker.currentUserPromptSet.length} exchanges from ${path.basename(tPath)}`);
              if (target !== null) {
                await this.processUserPromptSetCompletion(tracker.currentUserPromptSet, target, setTranche);
              } else {
                this._firePromptSetObservation(tracker.currentUserPromptSet);
              }
              // Update lastProcessedUuid BEFORE clearing the set — prevents
              // re-reading the same exchanges on the next poll cycle (duplication fix).
              // Use lastMessageUuid (actual last message in the exchange) instead of
              // id (= user-prompt uuid, the START of the exchange). Otherwise assistant/
              // tool messages that arrive after the flush bump the unprocessed boundary
              // past lastProcessedUuid → same exchange re-detected → re-fire loop. See
              // overnight audit 2026-06-04: 1,506 wasted obs-writer calls from this bug.
              const lastFlushedExch = tracker.currentUserPromptSet[tracker.currentUserPromptSet.length - 1];
              const flushedUuid = lastFlushedExch?.lastMessageUuid || lastFlushedExch?.id || lastFlushedExch?.uuid;
              if (flushedUuid) {
                this.lastProcessedUuid = flushedUuid;
              }
              tracker.currentUserPromptSet = [];
              tracker.lastProcessedUuid = this.lastProcessedUuid;
              this._saveMultiTranscriptState();

              // Restore
              this.transcriptPath = savedPath;
              this.lastProcessedUuid = savedUuid;
              this.agentType = savedAgent;
              anyNewContent = true; // trigger activity timestamp update
            }
          }
          continue;
        }

        // New content detected in this transcript
        anyNewContent = true;
        tracker.lastFileSize = currentSize;

        // Flush any pending prompt set from the previous transcript before switching.
        // Without this, transcript A's leftover prompt set gets completed by transcript B's
        // first exchange, causing cross-transcript contamination and wrong file targets.
        if (this.currentUserPromptSet.length > 0) {
          const flushTranche = this.getCurrentTimetranche(this.currentUserPromptSet[0].timestamp);
          const flushTarget = await this.determineTargetProject(this.currentUserPromptSet);
          if (flushTarget !== null) {
            await this.processUserPromptSetCompletion(this.currentUserPromptSet, flushTarget, flushTranche);
          } else {
            // Not coding-related — skip LSL but still fire observation
            this._firePromptSetObservation(this.currentUserPromptSet);
          }
          this.currentUserPromptSet = [];
        }

        // Save and swap state to process this transcript
        const savedPath = this.transcriptPath;
        const savedSize = this.lastFileSize;
        let savedUuid = this.lastProcessedUuid;
        const savedAgent = this.agentType;
        const savedPromptSet = this.currentUserPromptSet;
        const savedLastTranche = this.lastTranche;

        this.transcriptPath = tPath;
        this.lastFileSize = tracker.lastFileSize;
        this.lastProcessedUuid = tracker.lastProcessedUuid;
        this.agentType = tracker.agentType;
        this.currentUserPromptSet = tracker.currentUserPromptSet || [];
        this.lastTranche = tracker.lastTranche || null;

        try {
          const exchanges = await this.getUnprocessedExchanges();
          if (exchanges.length > 0) {
            await this.processExchanges(exchanges);
            // Real content-activity clock. Keyed on PARSED EXCHANGES, not on the
            // `currentSize !== tracker.lastFileSize` test above, because a file-size
            // change is NOT evidence of conversation content: an idle Claude session
            // keeps rewriting timestamp-less trailing metadata records
            // (last-prompt / ai-title / mode / permission-mode), which move both the
            // size and the mtime. Keying on size here would republish "active" for a
            // session untouched for days and re-create the false-green the statusline
            // promotion guard exists to prevent. Metadata records never parse into
            // exchanges, and lastProcessedUuid is persisted, so a restart cannot
            // replay old ones — this signal only fires on genuinely new conversation.
            this.lastContentActivityTs = Date.now();
          }
          // Long-turn coverage: evaluate a progress fire on EVERY poll while a
          // turn is in flight — not only when NEW exchanges landed. opencode/
          // copilot transcripts carry no usage.output_tokens, so the
          // token-delta trigger is inert for them; the wall-clock trigger in
          // _maybeFireProgressObservation is what emits their periodic snapshots
          // (root-cause fix for the orange [📚] badge during active opencode work).
          if (this.currentUserPromptSet.length > 0) {
            this._maybeFireProgressObservation();
          }

          // Time-based flush: fire observation for accumulated exchanges even when
          // no NEW exchanges arrive (handles OpenCode user-message persistence gap)
          if (exchanges.length === 0 && this.currentUserPromptSet.length > 0) {
            const oldestExchange = this.currentUserPromptSet[0];
            const ageMs = Date.now() - (oldestExchange.timestamp ? new Date(oldestExchange.timestamp).getTime() : Date.now());
            const FLUSH_THRESHOLD_MS = 3 * 60 * 1000;
            if (ageMs > FLUSH_THRESHOLD_MS) {
              this.debug(`⏰ Time-based flush (no new exchanges): ${this.currentUserPromptSet.length} exchanges held for ${Math.round(ageMs / 1000)}s`);
              this._firePromptSetObservation(this.currentUserPromptSet);
              // Update lastProcessedUuid so we don't re-read. Prefer lastMessageUuid
              // over id — see comment in the multi-transcript flush above.
              const lastExch = this.currentUserPromptSet[this.currentUserPromptSet.length - 1];
              const flushedUuid = lastExch?.lastMessageUuid || lastExch?.id;
              if (flushedUuid) {
                this.lastProcessedUuid = flushedUuid;
              }
              this.currentUserPromptSet = [];
            }
          }

          // Flush stale or long-running prompt set for this transcript
          if (this.currentUserPromptSet.length > 0) {
            const lastTs = this.currentUserPromptSet[this.currentUserPromptSet.length - 1].timestamp;
            const setAge = Date.now() - new Date(lastTs).getTime();
            const firstTs = this.currentUserPromptSet[0].timestamp;
            const setDuration = Date.now() - new Date(firstTs).getTime();
            const isStale = setAge > 10000;
            const isLongRunning = setDuration > 5 * 60 * 1000;
            if (isStale || isLongRunning) {
              // Check agent-specific completion before flushing
              const completionState = this.isAssistantComplete(tPath, tracker.agentType, this.currentUserPromptSet);
              if (!completionState.complete && !isLongRunning) {
                this.debug(`⏳ Deferring per-transcript flush (${Math.round(setAge/1000)}s old): ${completionState.reason}`);
              } else {
                if (!completionState.complete) {
                  this.debug(`⚠️ Force-flushing per-transcript set after ${Math.round(setDuration/60000)}min despite: ${completionState.reason}`);
                }
                const setTranche = this.getCurrentTimetranche(this.currentUserPromptSet[0].timestamp);
                const target = await this.determineTargetProject(this.currentUserPromptSet);
                const reason = isLongRunning ? `long-running (${Math.round(setDuration/60000)}min)` : `stale (${Math.round(setAge/1000)}s), ${completionState.reason}`;
                if (target !== null) {
                  this.debug(`⏰ Flushing per-transcript prompt set: ${this.currentUserPromptSet.length} exchanges, reason: ${reason}`);
                  await this.processUserPromptSetCompletion(this.currentUserPromptSet, target, setTranche);
                } else {
                  // Not coding-related — skip LSL but still fire observation
                  this._firePromptSetObservation(this.currentUserPromptSet);
                }
                // Update lastProcessedUuid BEFORE clearing — prevents re-reading
                // the same exchanges on next poll. Prefer lastMessageUuid over id
                // (id is the user-prompt start; assistant messages arrive after).
                const lastFlushed = this.currentUserPromptSet[this.currentUserPromptSet.length - 1];
                const flushedUuid = lastFlushed?.lastMessageUuid || lastFlushed?.id || lastFlushed?.uuid;
                if (flushedUuid) {
                  this.lastProcessedUuid = flushedUuid;
                }
                this.currentUserPromptSet = [];
              }
            }
          }

          // Save back updated state to tracker
          tracker.lastProcessedUuid = this.lastProcessedUuid;
          tracker.currentUserPromptSet = this.currentUserPromptSet;
          tracker.lastTranche = this.lastTranche;
          // The primary's progress lives in its tracker while several are
          // tracked; restoring the value saved before this pass would leave the
          // primary cursor where multi-transcript mode began, and the single-
          // transcript loop resumes from it when the others drop out.
          if (tPath === savedPath) savedUuid = this.lastProcessedUuid;
        } catch (error) {
          this.debug(`Error processing transcript ${path.basename(tPath)}: ${error.message}`);
        }

        // Restore primary state
        this.transcriptPath = savedPath;
        this.lastFileSize = savedSize;
        this.lastProcessedUuid = savedUuid;
        this.agentType = savedAgent;
        this.currentUserPromptSet = savedPromptSet;
        this.lastTranche = savedLastTranche;
      } catch (e) {
        // File may have been deleted
        if (e.code === 'ENOENT') {
          this.trackedTranscripts.delete(tPath);
        }
      }
    }

    if (anyNewContent) {
      this.lastActivityTime = Date.now();
      this._saveMultiTranscriptState();
    }

    return anyNewContent;
  }

  /**
   * Load lastProcessedUuid from state file to prevent re-processing exchanges after restarts
   */
  loadLastProcessedUuid() {
    try {
      if (fs.existsSync(this.stateFile)) {
        const state = JSON.parse(fs.readFileSync(this.stateFile, 'utf-8'));
        // The saved cursor belongs to the transcript saved with it. Resuming a
        // DIFFERENT transcript from it is the replay bug _cursorFor exists for:
        // take that transcript's own entry instead (null = never read here).
        if (state.transcriptPath && this.transcriptPath && state.transcriptPath !== this.transcriptPath) {
          const own = state.perTranscript?.[this.transcriptPath]?.lastProcessedUuid || null;
          this.debug(`Saved cursor is for ${path.basename(state.transcriptPath)}; ${path.basename(this.transcriptPath)} resumes from ${own || 'none'}`);
          return own;
        }
        this.debug(`Loaded lastProcessedUuid from state file: ${state.lastProcessedUuid}`);
        return state.lastProcessedUuid || null;
      }
    } catch (error) {
      this.debug(`Failed to load state file: ${error.message}`);
    }
    return null;
  }

  /**
   * Save lastProcessedUuid to state file for persistence across restarts
   */
  saveLastProcessedUuid() {
    try {
      const stateDir = path.dirname(this.stateFile);
      if (!fs.existsSync(stateDir)) {
        fs.mkdirSync(stateDir, { recursive: true });
      }
      // Merge with existing so this lighter save can't clobber perTranscript or
      // the persisted fire cursors written by _saveMultiTranscriptState.
      const existing = this._loadPersistedState();
      const state = {
        ...existing,
        lastProcessedUuid: this.lastProcessedUuid,
        transcriptPath: this.transcriptPath,
        ...this._serializeFireCursors(),
        lastUpdated: new Date().toISOString()
      };
      fs.writeFileSync(this.stateFile, JSON.stringify(state, null, 2));
    } catch (error) {
      this.debug(`Failed to save state file: ${error.message}`);
    }
  }

  /**
   * Get session duration from config file in milliseconds
   */
  getSessionDurationMs() {
    try {
      const codingRepo = process.env.CODING_TOOLS_PATH || process.env.CODING_REPO;
      if (!codingRepo) {
        return 3600000; // Default: 1 hour
      }
      
      const configPath = path.join(codingRepo, 'config', 'live-logging-config.json');
      if (!fs.existsSync(configPath)) {
        return 3600000; // Default: 1 hour
      }
      
      const config = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
      return config.live_logging?.session_duration || 3600000; // Default: 1 hour
    } catch (error) {
      return 3600000; // Default: 1 hour
    }
  }

  /**
   * Initialize the ObservationWriter for live observation tap (Phase 23).
   * Non-blocking: errors are logged but never prevent ETM from operating.
   */
  async _initObservationWriter() {
    try {
      // Plan 44-13 cut the writer to km-core for all dedup/patch paths. The
      // "Direct writer" fallback that used to work standalone is no longer
      // viable without explicit km-core wiring (kmStoreDolt), and even then
      // it would be a second writer next to obs-api. Always route through
      // ObservationApiClient → obs-api → single-owner writer.
      //
      // OBS_API_URL env var still overrides the default base URL if obs-api
      // runs on a non-standard port. The default (http://localhost:12436) is
      // already correct for the standard launchd-managed obs-api setup.
      //
      // Lesson: 2026-06-05 observation stall — ETM was running pre-44-13 code
      // in memory (started before the writer cutover commit). The fallback's
      // SQLite dedup matched a stale row and silently dropped every new
      // exchange. Fix: never fall back; the HTTP client default makes ETM
      // robust to the launchd plist not setting OBS_API_URL.
      const baseUrl = process.env.OBS_API_URL || 'http://localhost:12436';
      this.observationWriter = new ObservationApiClient({ baseUrl });
      await this.observationWriter.init();
      this.debug(`[ObservationTap] HTTP client initialized (${baseUrl})`);
    } catch (err) {
      process.stderr.write(`[ObservationTap] Init failed (non-blocking): ${err.message}\n`);
      this.observationWriter = null;
    }
  }

  /**
   * Detect whether an exchange contains an AskUserQuestion tool call — the
   * natural operator-steering decision boundary (OBS-02 / D-07). Exchanges
   * carry tool calls on `toolCalls[].name`.
   * @param {object} exchange
   * @returns {boolean}
   */
  _isAskUserQuestionExchange(exchange) {
    return Array.isArray(exchange?.toolCalls)
      && exchange.toolCalls.some((tc) => tc?.name === 'AskUserQuestion');
  }

  /**
   * Split a prompt set's exchanges into re-capture BATCHES (OBS-02 / D-07).
   *
   * THE BUG (finding D): the whole set fired once, stamped at T0. THE FIX:
   * cut a new batch at
   *   (a) each AskUserQuestion decision boundary (the steering point), and
   *   (b) significant tool-activity batches between decisions — ≥ 8 tool_use
   *       blocks OR ≥ 10 min (600000 ms) elapsed since the batch start within a
   *       question-less stretch (thresholds shared with etm-recapture.mjs).
   * Each batch then fires its own observation stamped at the batch's REAL
   * last-message timestamp (D-08), so a session whose only typed prompt is at
   * T0 but whose decisions are at T0+n yields observations dated ~T0+n.
   *
   * @param {object[]} exchanges accumulated prompt-set exchanges (chronological)
   * @returns {object[][]} array of exchange batches
   */
  _splitIntoRecaptureBatches(exchanges) {
    const toolBatchThreshold = DEFAULT_TOOL_BATCH_THRESHOLD;   // >= 8 tool_use
    const timeThresholdMs = DEFAULT_TIME_THRESHOLD_MS;         // >= 10*60*1000 = 600000ms
    const batches = [];
    let batch = [];
    let batchToolUse = 0;
    let batchFirstMs = NaN;

    const flush = () => {
      if (batch.length > 0) batches.push(batch);
      batch = [];
      batchToolUse = 0;
      batchFirstMs = NaN;
    };

    for (const ex of exchanges) {
      batch.push(ex);
      const exMs = Date.parse(ex?.timestamp ?? '');
      if (Number.isNaN(batchFirstMs)) batchFirstMs = exMs;
      batchToolUse += Array.isArray(ex?.toolCalls) ? ex.toolCalls.length : 0;

      // (a) decision boundary — flush INCLUDING the AskUserQuestion exchange
      // so the fire is stamped at the decision time.
      if (this._isAskUserQuestionExchange(ex)) {
        flush();
        continue;
      }
      // (b) significant tool-activity batch in a question-less stretch.
      const elapsed = (Number.isFinite(batchFirstMs) && Number.isFinite(exMs))
        ? exMs - batchFirstMs
        : 0;
      if (batchToolUse >= toolBatchThreshold || elapsed >= timeThresholdMs) {
        flush();
      }
    }
    if (batch.length > 0) batches.push(batch);
    return batches;
  }

  /**
   * Fire observations for a prompt set (OBS-02 / OBS-01).
   *
   * Refactored from a single whole-set fire (stamped at T0) into per-batch
   * fires: the set is split at AskUserQuestion decisions + significant
   * tool-activity batches, each batch fired at its REAL event time (D-08) and
   * stamped with the active task_id (D-09). A per-transcript
   * `lastFiredExchangeUuid` cursor (the batch's LAST message uuid) ensures the
   * next batch starts AFTER the cursor so earlier exchanges are never
   * re-emitted (Pitfall 4). The OBS dedup key is
   * `(task_id, batch-last-message-uuid)`.
   */
  _firePromptSetObservation(exchanges) {
    if (!this.observationWriter) return;
    if (!exchanges || exchanges.length === 0) return;

    // Per-transcript re-capture cursor (Pitfall 4): skip exchanges already
    // fired so re-processing the set never re-emits a prior batch.
    if (!this._lastFiredExchangeUuid) this._lastFiredExchangeUuid = new Map();
    // IN-02: include the transcript path in the cursor key. The multi-transcript
    // loop swaps this.agentType per transcript, so keying on sessionId||agentType
    // alone could collapse cursors across two concurrent transcripts of the same
    // agent type when sessionId is unset, letting them skip each other's batches.
    const cursorKey = `${this.sessionId || this.agentType || 'default'}|${this.transcriptPath || ''}`;
    // The cursor must track a STABLE per-exchange identity — the user-prompt START
    // uuid (exchange.uuid||exchange.id), which is fixed for the life of the
    // exchange — NOT the mutable lastMessageUuid (the END). As a long turn appends
    // assistant/tool messages the same logical exchange is rebuilt with a fresh
    // lastMessageUuid every poll; keying on it meant findIndex couldn't relocate
    // the last-fired exchange (→ -1), so `pending` fell back to the WHOLE set and
    // every already-fired batch re-emitted with new batch boundaries the obs-api
    // (task_id, batch-uuid) dedup couldn't merge — the long-turn / force-flush
    // re-fire duplicates. The START id is invariant, so the cursor relocates
    // reliably even after the exchange grows. (Pitfall 4)
    const stableId = (ex) => ex?.uuid || ex?.id || ex?.lastMessageUuid || '';
    const startMs = (ex) => {
      const t = ex && ex.timestamp ? new Date(ex.timestamp).getTime() : NaN;
      return Number.isFinite(t) ? t : null;
    };
    const cursor = this._lastFiredExchangeUuid.get(cursorKey);
    const firedUpTo = this._lastFiredExchangeTs.get(cursorKey);
    let pending = exchanges;
    const idx = cursor ? exchanges.findIndex((ex) => stableId(ex) === cursor) : -1;
    if (idx >= 0) {
      pending = exchanges.slice(idx + 1);
    } else if (Number.isFinite(firedUpTo)) {
      // The cursor is not in this set: either a new turn (all later than the
      // last fire) or a replay of turns already fired (none later). An exchange
      // without a timestamp cannot be placed and is kept.
      pending = exchanges.filter((ex) => {
        const t = startMs(ex);
        return t === null || t > firedUpTo;
      });
    }
    if (pending.length === 0) return;

    // A Claude turn still running is not observed yet. The flush paths that
    // end here without a new prompt — the 3-minute timer, hour boundary,
    // long-running and "stale" flushes — used to fire it after its first few
    // tool calls. The cursor then marked it fired, so the turn's real end was
    // never observed: a 90-tool-call turn became one 'low' row describing its
    // first command, hidden from the dashboard. Holding it leaves the cursor
    // where it is; the fire at the turn's end sees the whole turn. Long turns
    // are still covered mid-way by the progress snapshots.
    if ((this.agentType || '') === 'claude') {
      const last = pending[pending.length - 1];
      if (isRunningClaudeExchange(last)) {
        pending = pending.slice(0, -1);
        if (pending.length === 0) {
          this.debug(`[ObservationTap] holding running turn ${String(stableId(last)).slice(0, 8)} (stop_reason=${last.stopReason || 'none'})`);
          return;
        }
      }
    }

    // Resolve the active task_id ONCE per fire via the shared single-span
    // reader (D-09). Best-effort: '' when no measurement span is open.
    const taskIdPromise = resolveLiveTaskIdSafe().catch(() => '');
    // Who/where this turn belongs to, fixed NOW: the batches fire after the
    // task-id promise, by which time the multi-transcript loop may have swapped
    // agentType/transcriptPath to another transcript (see _fireContext).
    const ctx = this._fireContext();

    // Fix (a): compute the turn-level file-change aggregate ONCE over the FULL
    // prompt set (not `pending`) so every batch observation lists the whole turn's
    // edits even when the edit landed in a batch fired on an earlier poll. Scanning
    // `exchanges` (the accumulated currentUserPromptSet), not `pending` (post-cursor
    // slice), is deliberate — the cursor advances batch-by-batch across polls, so a
    // later read-only batch would otherwise see an empty aggregate.
    const turnChanges = this._extractFileChanges(exchanges);
    const turnKey = this._turnKeyForSet(exchanges);

    const batches = this._splitIntoRecaptureBatches(pending);
    let advanced = false;
    for (const batch of batches) {
      const lastEx = batch[batch.length - 1];
      // batchLastMessageUuid stays the MUTABLE end uuid — it is the obs-api content
      // dedup key ((task_id, batch-last-message-uuid)), where end-of-batch identity
      // is what we want. The CURSOR, by contrast, advances by the batch's last
      // exchange STABLE start id so the next poll can relocate it after the
      // exchange grows (see the stableId rationale above).
      const batchLastMessageUuid = lastEx?.lastMessageUuid || lastEx?.uuid || lastEx?.id || '';
      this._lastFiredExchangeUuid.set(cursorKey, stableId(lastEx));
      const lastStart = startMs(lastEx);
      if (lastStart !== null && !(this._lastFiredExchangeTs.get(cursorKey) >= lastStart)) {
        this._lastFiredExchangeTs.set(cursorKey, lastStart);
      }
      advanced = true;
      taskIdPromise.then((taskId) => {
        this._fireBatchObservation(batch, taskId, batchLastMessageUuid, {
          turnModifiedFiles: turnChanges.modifiedFiles,
          turnReadFiles: turnChanges.readFiles,
          turnKey,
          ctx,
        });
      }).catch((err) => {
        // CR-02: best-effort — a single malformed exchange must never become an
        // unhandled rejection that kills the long-lived ETM daemon.
        process.stderr.write(`[ObservationTap] batch fire failed (non-fatal): ${err?.message || err}\n`);
      });
    }
    // Persist the advanced fire cursor immediately so a restart between now and
    // the next poll-loop save cannot re-fire these batches (the duplicate-observation
    // root cause). Best-effort — never throw into the caller.
    if (advanced) {
      try { this.saveLastProcessedUuid(); } catch { /* non-fatal */ }
    }
  }

  /**
   * In-progress observation trigger: while a turn is still accumulating, fire an
   * extra observation each time it has produced `progressTokenDelta` more model
   * output tokens since the last fire — so a long (40-min / 100k-token) turn isn't
   * collapsed into a single prompt-time row.
   *
   * Fires via _fireProgressSnapshot — a DEDICATED path that does NOT touch the
   * completion fire-cursor (_lastFiredExchangeUuid). It cannot reuse
   * _firePromptSetObservation: that cursor advances by the exchange's stable
   * START id, so once a long turn's single growing exchange has been fired the
   * cursor would suppress every later snapshot (and the completion). The snapshot
   * is a distinct, kind:'progress' observation stamped at the snapshot MOMENT.
   * Observation-only (no LSL slice) — the full turn still gets one LSL slice at
   * completion. Best-effort and never throws into the poll loop.
   */
  _maybeFireProgressObservation() {
    try {
      if (!(this.progressTokenDelta > 0) && !(this.progressElapsedMs > 0)) return;
      const set = this.currentUserPromptSet;
      if (!set || set.length === 0) return;
      const cursorKey = `${this.sessionId || this.agentType || 'default'}|${this.transcriptPath || ''}`;
      const nowMs = Date.now();
      // Detect a turn boundary: the set's START id is invariant for the life of a
      // turn but changes when the previous set completed/flushed and a new one
      // began under the same cursorKey. On a new turn, reset BOTH the wall-clock
      // reference (to this turn's start) and the token mark — otherwise the new
      // turn inherits the old turn's last-fire timestamp and fires on its first
      // poll, and the token baseline stays stuck at the old turn's larger mark.
      const turnKey = this._turnKeyForSet(set);
      const prevTurnKey = this._progressTurnKey.get(cursorKey);
      const first = set[0];
      const startMs = first && first.timestamp ? new Date(first.timestamp).getTime() : nowMs;
      const turnStartMs = Number.isFinite(startMs) && startMs > 0 ? startMs : nowMs;
      if (turnKey !== prevTurnKey) {
        this._progressTurnKey.set(cursorKey, turnKey);
        this._progressFiredAt.set(cursorKey, turnStartMs);
        this._progressFiredTokens.set(cursorKey, 0);
      }
      const setOutputTokens = sumOutputTokens(set);
      const firedOutputTokens = this._progressFiredTokens.get(cursorKey) || 0;
      // Wall-clock reference: last fire, or (seeded above) this turn's start.
      let lastFiredAtMs = this._progressFiredAt.get(cursorKey);
      if (typeof lastFiredAtMs !== 'number' || !(lastFiredAtMs > 0)) {
        lastFiredAtMs = turnStartMs;
        this._progressFiredAt.set(cursorKey, lastFiredAtMs);
      }
      const { fire, mark, markAt } = progressFireDecision({
        setOutputTokens,
        firedOutputTokens,
        thresholdTokens: this.progressTokenDelta,
        nowMs,
        lastFiredAtMs,
        elapsedThresholdMs: this.progressElapsedMs,
      });
      this._progressFiredTokens.set(cursorKey, mark);
      if (fire) {
        this._progressFiredAt.set(cursorKey, markAt > 0 ? markAt : nowMs);
        const elapsedMin = Math.round((nowMs - lastFiredAtMs) / 60000);
        const trigger = setOutputTokens - firedOutputTokens >= this.progressTokenDelta ? 'tokens' : 'elapsed';
        process.stderr.write(`[ObservationTap] in-progress fire (${trigger}): turn at ${setOutputTokens} output tokens (+${setOutputTokens - firedOutputTokens} since last), Δtok=${this.progressTokenDelta}, elapsed=${elapsedMin}min/Δt=${Math.round(this.progressElapsedMs / 60000)}min\n`);
        this._fireProgressSnapshot(set, mark);
      }
    } catch (err) {
      // Non-fatal: a progress-fire failure must never break the poll loop.
      process.stderr.write(`[ObservationTap] in-progress fire skipped (non-fatal): ${err?.message || err}\n`);
    }
  }

  /**
   * Fire a mid-turn progress snapshot as a standalone kind:'progress' observation.
   *
   * Deliberately bypasses the _lastFiredExchangeUuid completion cursor (so it
   * neither gets suppressed by it nor advances it — the turn's final completion
   * fire is unaffected). Identity is made distinct on three axes so the snapshot
   * never collides with the final observation or a prior snapshot:
   *   • dedup key: a synthetic `${lastUuid}-progress-${mark}` batch uuid
   *     (the obs-api 15s (task_id, batch-uuid) key + ETM _firedPromptKeys),
   *   • createdAt: the snapshot MOMENT (not prompt time) — avoids the exact
   *     (agent, project, createdAt) re-fire-dedup tuple the completion owns,
   *   • metadata.kind:'progress' — obs-api exempts it from the 4h semantic dedup.
   *
   * @param {object[]} set the live in-flight prompt-set exchanges
   * @param {number} mark cumulative output-token mark for this snapshot
   */
  _fireProgressSnapshot(set, mark) {
    const lastEx = set[set.length - 1];
    const lastUuid = lastEx?.lastMessageUuid || lastEx?.uuid || lastEx?.id || '';
    // Include a monotonic seq so time-based fires (whose token `mark` can stay
    // constant at 0 for token-less agents) still produce distinct dedup ids.
    this._progressSnapshotSeq = (this._progressSnapshotSeq || 0) + 1;
    const snapshotUuid = `${lastUuid}-progress-${mark}-${this._progressSnapshotSeq}`;
    const nowIso = new Date().toISOString();
    const taskIdPromise = resolveLiveTaskIdSafe().catch(() => '');
    const turnKey = this._turnKeyForSet(set);
    const ctx = this._fireContext();
    taskIdPromise.then((taskId) => {
      this._fireBatchObservation(set, taskId, snapshotUuid, { kind: 'progress', createdAt: nowIso, turnKey, ctx });
    }).catch((err) => {
      process.stderr.write(`[ObservationTap] progress snapshot fire failed (non-fatal): ${err?.message || err}\n`);
    });
  }

  /**
   * Extract ground-truth file changes from a set of exchanges' tool calls.
   * Deterministic (not LLM-inferred): Edit/Write → modifiedFiles, Read → readFiles.
   * Shared by the batch fire (batch-local) and the prompt-set fire (turn-level
   * aggregate) so both derive files identically. Order preserved, de-duplicated.
   *
   * @param {object[]} exchanges
   * @returns {{ modifiedFiles: string[], readFiles: string[] }}
   */
  /**
   * Stable per-turn identity: the START uuid of the turn's first exchange
   * (invariant for the life of the turn, unlike lastMessageUuid which grows).
   * Every observation of one turn — progress snapshots, re-capture batches, and
   * the final — carries this as metadata.turnKey so obs-api's semantic dedup can
   * scope to a single turn (never collapse two DISTINCT user turns that happen to
   * read alike). '' when the set is empty (dedup then falls back to agent-scope).
   * @param {object[]} exchanges
   * @returns {string}
   */
  _turnKeyForSet(exchanges) {
    const first = exchanges && exchanges[0];
    return (first && (first.uuid || first.id || first.lastMessageUuid)) || '';
  }

  _extractFileChanges(exchanges) {
    const own = extractFileChanges(exchanges);
    const sub = this.transcriptPath ? subagentFileChanges(exchanges, this.transcriptPath) : { modifiedFiles: [], readFiles: [] };
    const root = this.config?.projectPath;
    const norm = (list) => [...new Set(list.map((p) => relativizeArtifact(p, root)))];
    return {
      modifiedFiles: norm([...own.modifiedFiles, ...sub.modifiedFiles]),
      readFiles: norm([...own.readFiles, ...sub.readFiles]),
    };
  }

  /**
   * Fire a SINGLE re-capture batch as one observation (OBS-02 / OBS-01).
   * Builds a consolidated message list for just this batch so the LLM sees the
   * batch's local context, and ObservationWriter's earliest-`createdAt`
   * resolves to the batch's REAL last-message timestamp (D-08).
   *
   * @param {object[]} exchanges the batch's exchanges
   * @param {string} taskId active task_id (D-09)
   * @param {string} batchLastMessageUuid the batch's last message uuid (dedup)
   * @param {object} [opts]
   * @param {string} [opts.kind] observation kind tag (e.g. 'progress' for a
   *   mid-turn snapshot). Stamped into metadata so obs-api can exempt it from
   *   the 4h semantic dedup (a snapshot must never suppress the turn's final obs).
   * @param {string} [opts.createdAt] ISO override for the observation timestamp.
   *   Progress snapshots stamp the snapshot MOMENT (not the prompt time) so they
   *   land at the right point on the timeline and never collide with the final
   *   observation's (agent, project, createdAt) re-fire-dedup tuple.
   */
  /**
   * The transcript a fire belongs to, captured when the fire is DECIDED.
   * agentType, transcriptPath and the OpenCode store are swapped per transcript
   * by the multi-transcript loop; a fire that read them after an await took the
   * NEXT transcript's — a claude turn stamped agent 'opencode' (2026-11-11
   * 10:37/10:39 in coding), with the runtime of the wrong session too.
   */
  _fireContext() {
    return fireContextOf(this);
  }

  _fireBatchObservation(exchanges, taskId, batchLastMessageUuid, opts = {}) {
    if (!this.observationWriter) return;
    if (!exchanges || exchanges.length === 0) return;
    const ctx = opts.ctx || fireContextOf(this);
    const kind = opts.kind;
    const createdAtOverride = opts.createdAt;

    // Deduplicate by (task_id, batch-last-message-uuid) — the per-batch unit
    // (Pitfall 4) replaces the old `count|lastExchangeId` key.
    if (!this._firedPromptKeys) this._firedPromptKeys = new Map();
    const userKey = `${taskId || ''}|${batchLastMessageUuid}`;
    const now = Date.now();
    const lastFired = this._firedPromptKeys.get(userKey);
    if (lastFired && (now - lastFired) < 15000) {
      this.debug?.(`[ObservationTap] Dedup: skipping duplicate fire for same batch (${Math.round((now - lastFired)/1000)}s ago)`);
      return;
    }
    this._firedPromptKeys.set(userKey, now);
    // Prune old keys (>2min) to prevent memory leak
    for (const [k, t] of this._firedPromptKeys) {
      if (now - t > 120000) this._firedPromptKeys.delete(k);
    }

    const messages = [];
    for (const exchange of exchanges) {
      // Include user messages from ALL exchanges so the LLM sees the full context
      // (clarifications, follow-ups within the same prompt set)
      if (exchange.userMessage) {
        messages.push({
          id: `${exchange.uuid || exchange.id}-user`,
          role: 'user',
          content: typeof exchange.userMessage === 'string' ? exchange.userMessage : JSON.stringify(exchange.userMessage),
          createdAt: createdAtOverride || safeIso(exchange.timestamp),
          metadata: { agent: ctx.agent, format: 'live' }
        });
      }

      // Build assistant content: tool call summary + text response
      let assistantContent = '';
      if (exchange.toolCalls && exchange.toolCalls.length > 0) {
        const toolSummary = exchange.toolCalls.map(tc => {
          const inp = tc.input || {};
          // Agent-agnostic: lowercase the name and read both file_path (Claude)
          // and filePath/path (opencode) so opencode turns don't render as bare
          // tool names with no target in the observation prompt.
          const name = String(tc.name || '').toLowerCase();
          const fp = inp.file_path || inp.filePath || inp.path || 'unknown file';
          if (MODIFY_TOOL_NAMES.has(name)) {
            return `${tc.name}: ${fp}`;
          } else if (READ_TOOL_NAMES.has(name)) {
            return `Read: ${fp}`;
          } else if (name === 'bash' || name === 'shell') {
            const cmd = (inp.command || '').slice(0, 120);
            return `Bash: ${cmd}`;
          } else if (name === 'grep' || name === 'glob') {
            return `${tc.name}: ${inp.pattern || ''} in ${inp.path || '.'}`;
          } else {
            return tc.name;
          }
        }).join('\n');
        assistantContent += `[Tool calls]\n${toolSummary}\n\n`;
      }
      const resp = exchange.assistantMessage || exchange.claudeResponse;
      if (resp) {
        const respStr = typeof resp === 'string' ? resp : JSON.stringify(resp);
        assistantContent += respStr;
      }

      if (assistantContent) {
        messages.push({
          id: `${exchange.uuid || exchange.id}-assistant`,
          role: 'assistant',
          content: assistantContent,
          createdAt: createdAtOverride || safeIso(exchange.timestamp),
          metadata: { agent: ctx.agent, format: 'live' }
        });
      }
    }

    if (messages.length < 2) return; // Need at least user + assistant

    // Extract modified files programmatically from tool calls (ground truth, not LLM-inferred).
    const { modifiedFiles: batchModified, readFiles: batchRead } = this._extractFileChanges(exchanges);

    // Fix (a) — turn-level artifact aggregation: union the batch's OWN file
    // changes with the whole-turn aggregate the caller passes (opts.turnModifiedFiles /
    // opts.turnReadFiles). The ETM over-segments one logical user turn into several
    // batches; the batch carrying the "patching" narrative may hold only a Read while
    // its sibling batch did the Edit. Aggregating across the turn means EVERY
    // observation for the turn lists the turn's edits, so Artifacts aligns with the
    // narrative regardless of how the turn was segmented. (Progress snapshots pass no
    // turn opts — their batch IS the whole turn, so the union is a no-op there.)
    const modifiedFiles = Array.from(new Set([...(opts.turnModifiedFiles || []), ...batchModified]));
    const readFiles = Array.from(new Set([...(opts.turnReadFiles || []), ...batchRead]));

    // Debug: log tool call extraction for artifact tracking diagnosis
    const allToolCalls = exchanges.flatMap(ex => (ex.toolCalls || []).map(tc => tc.name));
    process.stderr.write(`[ObservationTap] Prompt set: ${exchanges.length} exchanges, ${allToolCalls.length} tool calls [${[...new Set(allToolCalls)].join(',')}], ${modifiedFiles.length} modified (batch ${batchModified.length} + turn ${(opts.turnModifiedFiles || []).length}), ${readFiles.length} read\n`);

    const metadata = {
      agent: ctx.agent,
      sessionId: this.sessionId || null,
      // Evidence that the turn DID something, independent of what the summary
      // LLM says about it. On 2026-09-23 a turn with ~40 tool calls and three
      // commits was summarised as "No actionable content." (22 chars) and
      // discarded by ObservationWriter's post-LLM gate, which tested only the
      // summary text. The writer needs a fact to check that verdict against.
      //
      // Tool-call COUNT rather than modified files, because the two are not
      // interchangeable: a turn can work through tools without writing a file,
      // and some writes stay invisible to the extractor by design (a path
      // computed at run time — os.path.join, sys.argv, a shell variable). A
      // floor keyed only on files would still drop that turn.
      toolCallCount: allToolCalls.length,
      sourceFile: 'live-etm',
      // The transcript this turn was read from, so a later re-derivation (e.g.
      // scripts/backfill-observation-artifacts.mjs) finds it exactly instead of
      // matching rows to turns by timestamp.
      transcriptPath: ctx.transcriptPath || undefined,
      // The repo's project id (lib/teams/config.cjs): its directory name unless
      // a team's `repos:` entry names it. Team membership is derived from this.
      project: projectIdFor(this.config.projectPath || ''),
      // Mid-turn progress snapshot tag — obs-api exempts kind:'progress' from the
      // 4h semantic dedup so a snapshot never suppresses the turn's final obs.
      kind: kind || undefined,
      // Where the agent ran: 'box' | 'strict' (the agent box) or 'host'.
      // Unset when it cannot be told (before box runs were recorded).
      runtime: this._observationRuntime(exchanges, ctx) || undefined,
      // Stable per-turn identity so obs-api's semantic dedup only suppresses
      // re-fires of the SAME turn, never two distinct-but-similar user turns.
      turnKey: opts.turnKey || undefined,
      modifiedFiles: modifiedFiles.length > 0 ? modifiedFiles : undefined,
      readFiles: readFiles.length > 0 ? readFiles : undefined,
      // Phase 75 (OBS-01 / D-09): link this observation to the active Run via
      // the task_id resolved at the fire site by the SAME single-span reader
      // the token path uses (resolveLiveTaskIdSafe). '' when no span is open.
      task_id: taskId || undefined,
    };

    // Patch recent observations that have "Artifacts: none" with the actual modified files.
    // Handles: incremental re-processing where early fires miss Edit calls,
    // multi-turn tool calls across prompt set boundaries, ETM restarts.
    if (modifiedFiles.length > 0) {
      // Fix (b): buffer this edit-set so the periodic sweep re-applies the patch
      // for a bounded window — catches sibling observations that land AFTER this
      // immediate patch (async enrichment / offline-retry race).
      const scope = { turnKey: opts.turnKey || null, sessionId: this.sessionId || null };
      this._recordArtifactPatch(ctx.agent, modifiedFiles, scope);
      this._patchRecentObservationsWithArtifacts(modifiedFiles, readFiles, undefined, scope);
    }

    // Fire-and-forget: do NOT await. Per D-04 and D-05.
    this.observationWriter.processMessages(messages, metadata).then(result => {
      // Store the observation ID so the NEXT prompt set can update it if needed
      if (result && result.lastObservationId) {
        this._lastObservationId = result.lastObservationId;
        this.lastObservationWriteAt = Date.now();
      }
    }).catch(err => {
      process.stderr.write(`[ObservationTap] PromptSet error: ${err.message}\n`);
    });
  }

  /**
   * Patch recent observations that have "Artifacts: none" with actual modified files.
   * Scans the last 30 minutes of observations for this agent and patches any missing artifacts.
   * Handles: (1) incremental re-processing where early fires miss Edit calls,
   * (2) multi-turn tool calls across prompt set boundaries,
   * (3) ETM restarts re-processing already-written exchanges.
   */
  async _patchRecentObservationsWithArtifacts(modifiedFiles, readFiles, agentOverride, scope = {}) {
    if (!this.observationWriter) return;
    if (!modifiedFiles || modifiedFiles.length === 0) return;

    // The periodic sweep (fix b) runs OUTSIDE the multi-transcript loop, where
    // this.agentType may have drifted, so it passes the buffered entry's own agent.
    const agent = agentOverride || this.agentType;

    // HTTP path (single-owner mode): delegate to host API.
    if (this.observationWriter instanceof ObservationApiClient) {
      try {
        // Scoped to the turn the files came from (turnKey), else its session —
        // never "every recent row of this agent".
        const r = await this.observationWriter.patchRecentArtifacts(agent, modifiedFiles, scope);
        if (r?.patched > 0) {
          process.stderr.write(`[ObservationTap] Patched ${r.patched} recent observations via API\n`);
        }
      } catch (err) {
        process.stderr.write(`[ObservationTap] Failed to patch observations: ${err.message}\n`);
      }
      return;
    }

    // WR-04: No direct-DB fallback exists. ObservationWriter is HTTP-only since
    // Plan 44-13 (the SQLite handle was removed), so a writer that is not an
    // ObservationApiClient is a misconfiguration, not a fallback — skip rather than
    // resurrect a dead raw-SQL UPDATE path.
    process.stderr.write('[ObservationTap] patchRecentArtifacts skipped: writer is not an ObservationApiClient (direct-DB path removed in Plan 44-13)\n');
   }

  /**
   * Fix (b): record an edit-set for periodic re-patching. Keyed by
   * `${agent}::${sorted-files}` so repeated fires of the same turn coalesce (only
   * the timestamp refreshes). `_sweepRecentArtifactPatches` re-applies each entry
   * until it ages out — the safety net for observations that land AFTER their
   * edit batch's immediate patch (async LLM enrichment / offline-retry race).
   *
   * @param {string} agent agent type at fire time (the sweep runs out of loop)
   * @param {string[]} files repo-rooted modified paths
   */
  _recordArtifactPatch(agent, files, scope = {}) {
    if (!Array.isArray(files) || files.length === 0) return;
    if (!this._recentArtifactPatches) this._recentArtifactPatches = new Map();
    const key = `${agent || ''}::${scope.turnKey || scope.sessionId || ''}::${[...files].sort().join('|')}`;
    this._recentArtifactPatches.set(key, { agent, files: [...files], scope, atMs: Date.now() });
    // Bound memory: 100 distinct edit-sets is far above any real 15-min window.
    if (this._recentArtifactPatches.size > 100) {
      const oldestKey = this._recentArtifactPatches.keys().next().value;
      this._recentArtifactPatches.delete(oldestKey);
    }
  }

  /**
   * Fix (b): re-apply buffered artifact patches whose edit-set is still within the
   * retention window (15 min → up to ~3 re-tries at the 5-min sweep cadence). This
   * survives the async/race: an observation created minutes late (offline enrichment
   * retries pushed the write well past its edit batch's immediate patch) still gets
   * "Artifacts: none" backfilled on a later tick. Expired entries are pruned.
   * Best-effort — never throws into the poll loop.
   */
  async _sweepRecentArtifactPatches() {
    if (!this._recentArtifactPatches || this._recentArtifactPatches.size === 0) return;
    const now = Date.now();
    const RETENTION_MS = 15 * 60 * 1000;
    for (const [key, entry] of this._recentArtifactPatches) {
      if ((now - entry.atMs) >= RETENTION_MS) {
        this._recentArtifactPatches.delete(key);
        continue;
      }
      try {
        await this._patchRecentObservationsWithArtifacts(entry.files, [], entry.agent, entry.scope || {});
      } catch (err) {
        process.stderr.write(`[ObservationTap] periodic artifact re-patch failed (non-fatal): ${err?.message || err}\n`);
      }
    }
  }

   /**
    * One-time startup patch: fix ALL historical observations where metadata
    * contains modifiedFiles but summary says "Artifacts: none".
    * This handles backfilled observations and old entries the live patcher missed.
    */
   async _patchHistoricalArtifacts() {
     if (!this.observationWriter) return;

     // HTTP path (single-owner mode): delegate to host API.
     if (this.observationWriter instanceof ObservationApiClient) {
       try {
         const r = await this.observationWriter.patchHistoricalArtifacts();
         if (r?.patched > 0) {
           process.stderr.write(`[ObservationTap] Startup: patched ${r.patched} historical observations via API\n`);
         }
       } catch (err) {
         process.stderr.write(`[ObservationTap] Historical artifact patch failed: ${err.message}\n`);
       }
       return;
     }

     // WR-04: No direct-DB fallback exists (see _patchRecentObservationsWithArtifacts).
     // ObservationWriter is HTTP-only since Plan 44-13; a non-ApiClient writer is a
     // misconfiguration, not a fallback — skip rather than run dead raw SQL.
     process.stderr.write('[ObservationTap] patchHistoricalArtifacts skipped: writer is not an ObservationApiClient (direct-DB path removed in Plan 44-13)\n');
   }

   async initializeReliableCodingClassifier() {
    try {
      const codingPath = process.env.CODING_TOOLS_PATH || process.env.CODING_REPO || codingRoot;

      this.reliableCodingClassifier = new ReliableCodingClassifier({
        projectPath: this.config.projectPath,
        codingRepo: codingPath,
        apiKey: process.env.XAI_API_KEY || process.env.OPENAI_API_KEY,
        skipSemanticAnalysis: this.options?.skipSemanticAnalysis || false,
        debug: this.debug
      });
      
      await this.reliableCodingClassifier.initialize();
      
      this.reliableCodingClassifierReady = true;
      this.debug(`Reliable coding classifier initialized with three-layer architecture`);
    } catch (error) {
      console.error('Failed to initialize reliable coding classifier:', error.message);
      this.reliableCodingClassifier = null;
      this.reliableCodingClassifierReady = false;
    }
  }

  /**
   * Get all transcript files for historical reprocessing
   */
  getAllTranscriptFiles() {
    const baseDir = path.join(os.homedir(), '.claude', 'projects');
    const projectName = this.getProjectDirName();
    const projectDir = path.join(baseDir, projectName);
    
    if (!fs.existsSync(projectDir)) {
      this.debug(`Project directory not found: ${projectDir}`);
      return [];
    }

    this.debug(`Looking for all transcripts in: ${projectDir}`);

    try {
      const files = fs.readdirSync(projectDir)
        .filter(file => file.endsWith('.jsonl'))
        .map(file => {
          const filePath = path.join(projectDir, file);
          const stats = fs.statSync(filePath);
          return { path: filePath, mtime: stats.mtime, size: stats.size };
        })
        .sort((a, b) => a.mtime - b.mtime); // Sort oldest first for chronological processing

      this.debug(`Found ${files.length} transcript files for processing`);
      return files.map(f => f.path);
    } catch (error) {
      this.debug(`Error reading transcript directory: ${error.message}`);
      return [];
    }
  }

  /**
   * Find current session's transcript file
   */
  findCurrentTranscript() {
    // Auto-detect: check BOTH copilot and Claude sources, use most recent
    const candidates = [];

    // Check copilot session-state
    const copilotTranscript = this.findCopilotTranscript();
    if (copilotTranscript) {
      try {
        const stats = fs.statSync(copilotTranscript);
        const timeDiff = Date.now() - stats.mtime.getTime();
        if (timeDiff < this.config.sessionDuration * 2) {
          candidates.push({ path: copilotTranscript, mtime: stats.mtime, source: 'copilot' });
        }
      } catch (e) { /* ignore */ }
    }

    // Check Claude JSONL
    const baseDir = path.join(os.homedir(), '.claude', 'projects');
    const projectName = this.getProjectDirName();
    const projectDir = path.join(baseDir, projectName);
    
    if (fs.existsSync(projectDir)) {
      try {
        const files = fs.readdirSync(projectDir)
          .filter(file => file.endsWith('.jsonl'))
          .map(file => {
            const filePath = path.join(projectDir, file);
            const stats = fs.statSync(filePath);
            return { path: filePath, mtime: stats.mtime, size: stats.size, source: 'claude' };
          })
          .sort((a, b) => b.mtime - a.mtime);

        if (files.length > 0) {
          const mostRecent = files[0];
          const timeDiff = Date.now() - mostRecent.mtime.getTime();
          if (timeDiff < this.config.sessionDuration * 2) {
            candidates.push(mostRecent);
          }
        }
      } catch (error) {
        this.debug(`Error scanning Claude transcripts: ${error.message}`);
      }
    }

    // Check OpenCode SQLite
    const openCodeTranscript = this.findOpenCodeTranscript();
    if (openCodeTranscript) {
      const sessionId = this.getOpenCodeSessionId(openCodeTranscript);
      try {
        const query = `SELECT time_updated FROM session WHERE id = '${sessionId.replace(/'/g, "''")}';`;
        const result = _execSync(`sqlite3 "${this.openCodeDbPath}" "${query}"`, { encoding: 'utf-8', timeout: 3000 }).trim();
        const mtime = new Date(parseInt(result, 10));
        candidates.push({ path: openCodeTranscript, mtime, source: 'opencode' });
      } catch (e) {
        this.debug(`Error getting OpenCode session time: ${e.message}`);
      }
    }

    // Check the pi session directory
    const piSessionDir = this.findPiSessionDir();
    if (piSessionDir) {
      try {
        const piFiles = fs.readdirSync(piSessionDir)
          .filter(f => f.endsWith('.jsonl'))
          .map(f => {
            const fp = path.join(piSessionDir, f);
            const stats = fs.statSync(fp);
            return { path: fp, mtime: stats.mtime, size: stats.size };
          })
          .filter(f => (Date.now() - f.mtime.getTime()) < this.config.sessionDuration * 2)
          .sort((a, b) => b.mtime - a.mtime);

        if (piFiles.length > 0) {
          candidates.push({ path: piFiles[0].path, mtime: piFiles[0].mtime, source: 'pi' });
        }
      } catch (e) {
        this.debug(`Error scanning pi sessions: ${e.message}`);
      }
    }

    if (candidates.length === 0) {
      this.debug('No active transcripts found (copilot, Claude, OpenCode, or pi)');
      return null;
    }

    // Use most recently modified source
    candidates.sort((a, b) => b.mtime - a.mtime);
    const winner = candidates[0];
    this.agentType = winner.source;
    this.debug(`Using ${winner.source} transcript: ${winner.path}`);
    return winner.path;
  }

  /**
   * Find the pi session directory.
   *
   * config/agents/pi.sh pins PI_CODING_AGENT_SESSION_DIR to
   * piSessionsDir(<project>), so that env var is authoritative when present and
   * the computed path is just the fallback for a pi started
   * outside the launcher. This is why there is no guesswork here: pi's own
   * default would be ~/.pi/agent/sessions/--<cwd-with-slashes-replaced>--/, and
   * the mastra version of this function had to probe a directory and infer the
   * agent from three different env vars because nothing pinned it.
   */
  findPiSessionDir() {
    const pinned = process.env.PI_CODING_AGENT_SESSION_DIR;
    if (pinned) return pinned;

    const isPiAgent = process.env.CODING_AGENT === 'pi' ||
      process.env.AGENT_TRANSCRIPT_FMT === 'pi' ||
      process.env.CODING_TRANSCRIPT_FORMAT === 'pi';

    const sessionDir = piSessionsDir(this.config.projectPath);
    if (fs.existsSync(sessionDir)) {
      return sessionDir;
    }

    // Only create if explicitly a pi session
    if (isPiAgent) {
      return sessionDir; // Will be created by PiSessionReader.start()
    }

    return null;
  }

  /**
   * Find all transcript files for parallel processing
   */
  findAllTranscripts() {
    const baseDir = path.join(os.homedir(), '.claude', 'projects');
    const projectName = this.getProjectDirName();
    const projectDir = path.join(baseDir, projectName);
    
    if (!fs.existsSync(projectDir)) {
      this.debug(`Project directory not found: ${projectDir}`);
      return [];
    }

    this.debug(`Looking for all transcripts in: ${projectDir}`);

    try {
      const files = fs.readdirSync(projectDir)
        .filter(file => file.endsWith('.jsonl'))
        .map(file => {
          const filePath = path.join(projectDir, file);
          const stats = fs.statSync(filePath);
          return { 
            path: filePath, 
            filename: file,
            mtime: stats.mtime, 
            size: stats.size,
            exchanges: 0 // Will be populated later
          };
        })
        .sort((a, b) => b.mtime - a.mtime); // Most recent first

      this.debug(`Found ${files.length} transcript files`);
      return files;
    } catch (error) {
      this.debug(`Error finding transcripts: ${error.message}`);
      return [];
    }
  }

  /**
   * Process a single transcript file and return summary statistics
   * Now supports both streaming and non-streaming modes
   */
  async processSingleTranscript(transcriptFile, useStreaming = false) {
    const startTime = Date.now();
    let processedExchanges = 0;
    
    try {
      this.debug(`Processing transcript: ${path.basename(transcriptFile.path)}`);
      
      // Use streaming for large files (>10MB)
      const shouldStream = useStreaming || transcriptFile.size > 10 * 1024 * 1024;
      
      if (shouldStream) {
        // Use memory-efficient streaming processing
        return await this.processSingleTranscriptStreaming(transcriptFile);
      }
      
      // Original non-streaming processing for smaller files
      const messages = this.readTranscriptMessages(transcriptFile.path);
      const exchanges = await this.extractExchanges(messages);
      
      transcriptFile.exchanges = exchanges.length;
      
      if (exchanges.length === 0) {
        return { 
          file: transcriptFile.filename, 
          exchanges: 0, 
          processed: 0, 
          duration: Date.now() - startTime,
          status: 'empty',
          mode: 'batch'
        };
      }
      
      // Process exchanges in batches to avoid memory issues
      const batchSize = 25; // Smaller batch for parallel processing
      
      for (let i = 0; i < exchanges.length; i += batchSize) {
        const batch = exchanges.slice(i, i + batchSize);
        await this.processExchanges(batch);
        processedExchanges += batch.length;
      }
      
      return { 
        file: transcriptFile.filename, 
        exchanges: exchanges.length, 
        processed: processedExchanges, 
        duration: Date.now() - startTime,
        status: 'success',
        mode: 'batch'
      };
      
    } catch (error) {
      console.error(`❌ Error processing ${transcriptFile.filename}: ${error.message}`);
      return { 
        file: transcriptFile.filename, 
        exchanges: transcriptFile.exchanges || 0, 
        processed: processedExchanges, 
        duration: Date.now() - startTime,
        status: 'error',
        error: error.message,
        mode: 'batch'
      };
    }
  }

  /**
   * Process a single transcript file using memory-efficient streaming
   */
  async processSingleTranscriptStreaming(transcriptFile) {
    const startTime = Date.now();
    let totalExchanges = 0;
    let processedExchanges = 0;
    
    try {
      console.log(`🌊 Using streaming mode for large file: ${transcriptFile.filename} (${(transcriptFile.size / 1024 / 1024).toFixed(1)}MB)`);
      
      const reader = new StreamingTranscriptReader({
        batchSize: 20,  // Process 20 messages at a time
        maxMemoryMB: 50,  // Limit memory usage to 50MB
        progressInterval: 100,  // Report progress every 100 lines
        debug: this.config.debug
      });
      
      // Set up event handlers
      reader.on('progress', (stats) => {
        if (this.config.debug) {
          console.log(`   📊 Progress: ${stats.progress}% | Lines: ${stats.linesRead} | Memory: ${stats.memoryMB}MB`);
        }
      });
      
      reader.on('batch', (stats) => {
        totalExchanges = stats.totalProcessed;
      });
      
      reader.on('error', (error) => {
        console.warn(`   ⚠️ Stream error: ${error.error}`);
      });
      
      // CRITICAL FIX: Accumulate all exchanges from streaming instead of processing them immediately
      const allExchanges = [];
      
      // Process the file with streaming - accumulate exchanges only
      const stats = await reader.processFile(transcriptFile.path, async (messageBatch) => {
        // Extract exchanges from this batch
        const exchanges = StreamingTranscriptReader.extractExchangesFromBatch(messageBatch, { useAdaptiveExtraction: true });
        
        if (exchanges.length > 0) {
          // DEBUG: Check for Sept 14 exchanges during accumulation
          for (const exchange of exchanges) {
            if (exchange.timestamp && exchange.timestamp.includes('2025-09-14T07:')) {
              console.log(`🎯 DEBUG ACCUMULATION: Found Sept 14 07:xx exchange during streaming!`);
              console.log(`   Timestamp: ${exchange.timestamp}`);
              console.log(`   IsUserPrompt: ${exchange.isUserPrompt}`);
              console.log(`   Content preview: ${exchange.userMessage ? exchange.userMessage.substring(0, 100) : 'No userMessage'}`);
            }
          }
          
          // FIXED: Just accumulate exchanges, don't process them yet
          allExchanges.push(...exchanges);
          processedExchanges += exchanges.length;
        }
      });
      
      // DEBUG: Check what Sept 14 exchanges we accumulated
      const sept14Exchanges = allExchanges.filter(ex => ex.timestamp && ex.timestamp.includes('2025-09-14T07:'));
      if (sept14Exchanges.length > 0) {
        console.log(`🎯 DEBUG: Accumulated ${sept14Exchanges.length} Sept 14 07:xx exchanges:`);
        for (const ex of sept14Exchanges) {
          console.log(`   ${ex.timestamp}: isUserPrompt=${ex.isUserPrompt}, hasContent=${!!ex.userMessage}`);
        }
      }
      
      // CRITICAL FIX: Process all accumulated exchanges using proper historical processing
      if (allExchanges.length > 0) {
        console.log(`🚨 DEBUG: CRITICAL FIX TRIGGERED - Processing ${allExchanges.length} accumulated exchanges from streaming in time order`);
        console.log(`🔄 Processing ${allExchanges.length} accumulated exchanges from streaming in time order`);
        
        // Sort exchanges by timestamp for proper chronological processing
        allExchanges.sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp));
        
        // Process exchanges in batches using the non-streaming logic (designed for historical processing)
        const batchSize = 50;
        for (let i = 0; i < allExchanges.length; i += batchSize) {
          const batch = allExchanges.slice(i, i + batchSize);
          
          // Process each exchange individually to respect session boundaries and build prompt sets
          for (const exchange of batch) {
            const currentTranche = this.getCurrentTimetranche(exchange.timestamp);

            if (exchange.isUserPrompt) {
              // New user prompt detected

              // Check for session boundaries and complete prompt sets as needed
              if (this.isNewSessionBoundary(currentTranche, this.lastTranche)) {
                // Complete previous user prompt set if exists
                if (this.currentUserPromptSet.length > 0) {
                  const targetProject = await this.determineTargetProject(this.currentUserPromptSet);
                  if (targetProject !== null) {
                    // Use the LAST exchange's tranche so long sets that cross
                    // an hour boundary land in the newer hour's file (matches
                    // wall-clock expectation rather than first-exchange anchor).
                    const lastExch = this.currentUserPromptSet[this.currentUserPromptSet.length - 1];
                    const setTranche = this.getCurrentTimetranche(lastExch.timestamp);
                    const wasWritten = await this.processUserPromptSetCompletion(this.currentUserPromptSet, targetProject, setTranche);
                    if (wasWritten) {
                      this.currentUserPromptSet = [];
                    }
                  } else {
                    // Not coding-related — skip LSL but still fire observation
                    this._firePromptSetObservation(this.currentUserPromptSet);
                    this.currentUserPromptSet = [];
                  }
                }
                this.lastTranche = currentTranche;
              } else {
                // Same session - complete current user prompt set before starting new one
                if (this.currentUserPromptSet.length > 0) {
                  const targetProject = await this.determineTargetProject(this.currentUserPromptSet);
                  if (targetProject !== null) {
                    // Use the LAST exchange's tranche so long sets that cross
                    // an hour boundary land in the newer hour's file.
                    const lastExch = this.currentUserPromptSet[this.currentUserPromptSet.length - 1];
                    const setTranche = this.getCurrentTimetranche(lastExch.timestamp);
                    const wasWritten = await this.processUserPromptSetCompletion(this.currentUserPromptSet, targetProject, setTranche);
                    if (wasWritten) {
                      this.currentUserPromptSet = [];
                    }
                  } else {
                    // Not coding-related — skip LSL but still fire observation
                    this._firePromptSetObservation(this.currentUserPromptSet);
                    this.currentUserPromptSet = [];
                  }
                }
              }

              // Start new user prompt set
              this.currentUserPromptSet = [exchange];
            } else {
              // Add non-user-prompt exchange to current user prompt set
              if (this.currentUserPromptSet.length > 0) {
                this.currentUserPromptSet.push(exchange);
              }
            }
          }
        }
        
        // Complete any remaining user prompt set
        if (this.currentUserPromptSet.length > 0) {
          process.stderr.write(`[EnhancedTranscriptMonitor] Completing final user prompt set with ${this.currentUserPromptSet.length} exchanges after streaming\n`);
          const lastExch = this.currentUserPromptSet[this.currentUserPromptSet.length - 1];
          const currentTranche = this.getCurrentTimetranche(lastExch.timestamp);
          const targetProject = await this.determineTargetProject(this.currentUserPromptSet);
          console.log(`🎯 Final target project for streaming: ${targetProject}`);
          if (targetProject !== null) {
            const wasWritten = await this.processUserPromptSetCompletion(this.currentUserPromptSet, targetProject, currentTranche);
            if (wasWritten) {
              this.currentUserPromptSet = [];
            }
          } else {
            // Not coding-related — skip LSL but still fire observation
            this._firePromptSetObservation(this.currentUserPromptSet);
            this.currentUserPromptSet = [];
          }
        }
      }
      
      return {
        file: transcriptFile.filename,
        exchanges: totalExchanges,
        processed: processedExchanges,
        duration: Date.now() - startTime,
        status: 'success',
        mode: 'streaming',
        stats: {
          linesRead: stats.linesRead,
          batches: stats.batches,
          errors: stats.errors,
          throughput: stats.throughput
        }
      };
      
    } catch (error) {
      console.error(`❌ Stream error processing ${transcriptFile.filename}: ${error.message}`);
      return {
        file: transcriptFile.filename,
        exchanges: totalExchanges,
        processed: processedExchanges,
        duration: Date.now() - startTime,
        status: 'error',
        error: error.message,
        mode: 'streaming'
      };
    }
  }

  /**
   * Process multiple transcript files in parallel with concurrency control
   */
  async processTranscriptsInParallel(transcriptFiles, maxConcurrency = 3) {
    if (!transcriptFiles || transcriptFiles.length === 0) {
      console.log('📄 No transcript files to process');
      return [];
    }

    console.log(`🚀 Starting parallel processing of ${transcriptFiles.length} transcript files (max concurrency: ${maxConcurrency})`);
    const startTime = Date.now();
    
    // Process files with controlled concurrency
    const results = [];
    const activePromises = [];
    
    for (const transcriptFile of transcriptFiles) {
      // Wait if we've reached max concurrency
      if (activePromises.length >= maxConcurrency) {
        const completedResult = await Promise.race(activePromises);
        results.push(completedResult.result);
        
        // Remove completed promise from active list
        const completedIndex = activePromises.findIndex(p => p.result === completedResult.result);
        if (completedIndex !== -1) {
          activePromises.splice(completedIndex, 1);
        }
        
        console.log(`✅ Completed ${completedResult.result.file} (${results.length}/${transcriptFiles.length})`);
      }
      
      // Start processing this file
      const promise = this.processSingleTranscript(transcriptFile).then(result => ({ result }));
      activePromises.push(promise);
    }
    
    // Wait for all remaining promises to complete
    const remainingResults = await Promise.all(activePromises);
    results.push(...remainingResults.map(r => r.result));
    
    const totalDuration = Date.now() - startTime;
    const totalExchanges = results.reduce((sum, r) => sum + r.exchanges, 0);
    const totalProcessed = results.reduce((sum, r) => sum + r.processed, 0);
    const successCount = results.filter(r => r.status === 'success').length;
    const errorCount = results.filter(r => r.status === 'error').length;
    const streamingCount = results.filter(r => r.mode === 'streaming').length;
    const batchCount = results.filter(r => r.mode === 'batch').length;
    
    console.log(`\n🏁 Parallel processing completed:`);
    console.log(`   📊 Total files: ${transcriptFiles.length}`);
    console.log(`   ✅ Successful: ${successCount}`);
    console.log(`   ❌ Errors: ${errorCount}`);
    console.log(`   🌊 Streaming mode: ${streamingCount} files`);
    console.log(`   📦 Batch mode: ${batchCount} files`);
    console.log(`   📝 Total exchanges: ${totalExchanges}`);
    console.log(`   ⚡ Processed exchanges: ${totalProcessed}`);
    console.log(`   ⏱️  Total duration: ${(totalDuration / 1000).toFixed(1)}s`);
    console.log(`   🚄 Average per file: ${(totalDuration / transcriptFiles.length / 1000).toFixed(1)}s`);
    
    if (errorCount > 0) {
      console.log(`\n❌ Files with errors:`);
      results.filter(r => r.status === 'error').forEach(r => {
        console.log(`   • ${r.file}: ${r.error}`);
      });
    }
    
    return results;
  }

  // Timezone utilities are now imported from timezone-utils.js

  /**
   * Get project path with strict validation - NO fallback to process.cwd()
   * This prevents LSL files from being written to wrong directories when scripts run from test installations
   */
  getProjectPath(config = {}) {
    const __dirname = path.dirname(new URL(import.meta.url).pathname);
    const rootDir = process.env.CODING_REPO || path.join(__dirname, '..');

    // Check ONLY explicitly configured paths - NEVER use process.cwd()
    // Priority: 1) TRANSCRIPT_SOURCE_PROJECT env var, 2) config.projectPath, 3) CODING_REPO
    const checkPaths = [
      process.env.TRANSCRIPT_SOURCE_PROJECT, // Source project to monitor transcripts from (e.g., nano-degree)
      config.projectPath,                    // Explicitly configured project path (passed as parameter)
      rootDir                                // Coding repo
    ].filter(Boolean); // Remove null/undefined values

    if (this.debug_enabled) console.error(`Checking project paths: ${JSON.stringify(checkPaths)}`);

    // A valid project has its learning checkout (.coding/, T3) or — not yet
    // relaunched since — the legacy .specstory/ directory.
    for (const checkPath of checkPaths) {
      if (fs.existsSync(path.join(checkPath, CODING_DIR)) || fs.existsSync(path.join(checkPath, '.specstory'))) {
        if (this.debug_enabled) console.error(`Found project with .coding/ or .specstory/ at: ${checkPath}`);
        return checkPath;
      }
    }

    // CRITICAL: Fail fast if no valid project found - DO NOT fall back to process.cwd()
    const errorMsg = `CRITICAL: No valid project path found with a .coding/ or .specstory/ directory.\n` +
      `Checked paths: ${JSON.stringify(checkPaths)}\n` +
      `This prevents LSL files from being written to wrong directories.\n` +
      `Set TRANSCRIPT_SOURCE_PROJECT or ensure CODING_REPO points to a valid project.`;
    console.error(errorMsg);
    throw new Error('No valid project path found');
  }

  /**
   * Convert project path to Claude's directory naming
   */
  getProjectDirName() {
    // Claude Code encodes project paths by replacing both / and _ with -
    const normalized = this.config.projectPath.replace(/[/_]/g, '-');
    return normalized.startsWith('-') ? normalized : '-' + normalized;
  }

  /**
   * Find current Copilot CLI transcript (events.jsonl) by scanning session-state directories
   * Matches sessions whose cwd matches this monitor's project path
   */
  findCopilotTranscript() {
    const baseDir = path.join(os.homedir(), '.copilot', 'session-state');
    if (!fs.existsSync(baseDir)) {
      this.debug('Copilot session-state directory not found');
      return null;
    }

    try {
      const sessions = fs.readdirSync(baseDir)
        .map(dir => {
          const eventsPath = path.join(baseDir, dir, 'events.jsonl');
          if (!fs.existsSync(eventsPath)) return null;
          const stats = fs.statSync(eventsPath);
          return { dir, path: eventsPath, mtime: stats.mtime, size: stats.size };
        })
        .filter(Boolean)
        .sort((a, b) => b.mtime - a.mtime);

      // Find sessions matching this project path
      for (const session of sessions) {
        const timeDiff = Date.now() - session.mtime.getTime();
        if (timeDiff > this.config.sessionDuration * 2) continue;

        // Read first line to check session.start for cwd match
        try {
          const fd = fs.openSync(session.path, 'r');
          const buf = Buffer.alloc(2048);
          const bytesRead = fs.readSync(fd, buf, 0, 2048, 0);
          fs.closeSync(fd);
          const firstLine = buf.toString('utf-8', 0, bytesRead).split('\n')[0];
          const startEvent = JSON.parse(firstLine);
          if (startEvent.type === 'session.start' &&
              startEvent.data?.context?.cwd === this.config.projectPath) {
            this.debug(`Found copilot transcript: ${session.path}`);
            return session.path;
          }
        } catch { continue; }
      }

      this.debug('No matching copilot transcript found for project');
      return null;
    } catch (error) {
      this.debug(`Error finding copilot transcript: ${error.message}`);
      return null;
    }
  }

  /**
   * 'box' | 'strict' | 'host' for the turn in `exchanges`, or null
   * (lib/agents/box-sessions.cjs says how each agent is matched).
   */
  _observationRuntime(exchanges, ctx = fireContextOf(this)) {
    try {
      const first = (exchanges || []).find((ex) => ex && ex.timestamp);
      const atMs = first ? new Date(first.timestamp).getTime() : Date.now();
      const tp = ctx.transcriptPath || '';
      const agent = ctx.agent;
      return runtimeOf({
        agent,
        projectPath: this.config.projectPath,
        atMs: Number.isFinite(atMs) ? atMs : Date.now(),
        sessionId: agent === 'claude' && tp.endsWith('.jsonl') ? path.basename(tp, '.jsonl') : undefined,
        sessionStartMs: this._transcriptStartMs(tp),
        opencodeDb: agent === 'opencode' ? (ctx.openCodeDb || hostOpencodeDb()) : undefined,
        boxOpencodeDb: boxOpencodeDbs(),
      });
    } catch {
      return null; // a label must never cost an observation
    }
  }

  /** A transcript's session start, read once per transcript (opencode:// has none). */
  _transcriptStartMs(tp) {
    if (!tp || this.isOpenCodePath(tp)) return undefined;
    this._startMsCache = this._startMsCache || new Map();
    if (!this._startMsCache.has(tp)) this._startMsCache.set(tp, transcriptStartMs(tp));
    return this._startMsCache.get(tp);
  }

  /**
   * The OpenCode store the current session was found in — the host's own
   * database, or the agent box's exported snapshot (lib/lsl/opencode-dbs.cjs).
   * Set by findOpenCodeTranscript; every per-session read follows it.
   */
  get openCodeDbPath() {
    return this._openCodeDb || hostOpencodeDb();
  }

  /**
   * Check if a transcript path is a virtual OpenCode path
   */
  isOpenCodePath(transcriptPath) {
    return transcriptPath && transcriptPath.startsWith('opencode://');
  }

  /**
   * Check if the assistant has finished responding for a given transcript.
   * Uses agent-specific completion signals to avoid flushing mid-response.
   *
   * @param {string} transcriptPath - The transcript path (file path or virtual opencode:// path)
   * @param {string} agentType - Agent type: 'opencode', 'claude', 'copilot', 'pi'
   * @param {Array} promptSet - Current prompt set exchanges (used for fallback heuristics)
   * @returns {{ complete: boolean, reason: string }}
   */
  isAssistantComplete(transcriptPath, agentType, promptSet) {
    // OpenCode: query SQLite for definitive finish signal
    if (this.isOpenCodePath(transcriptPath)) {
      const sessionId = this.getOpenCodeSessionId(transcriptPath);

      // Strategy: Check if a new user message has arrived AFTER the last exchange
      // in the prompt set. If so, the previous prompt set is definitionally complete
      // (the user moved on to a new prompt).
      const lastExchange = promptSet[promptSet.length - 1];
      const lastExchangeTs = lastExchange ? new Date(lastExchange.timestamp).getTime() : 0;
      const newUserMsg = this._hasNewUserMessageAfter(sessionId, lastExchangeTs);
      if (newUserMsg) {
        return { complete: true, reason: 'new user message arrived after prompt set' };
      }

      // No new user message — check if the latest assistant message for this
      // prompt set has a completion signal
      const state = this.getOpenCodeCompletionState(sessionId);

      if (!state.complete) {
        if (state.hasToolsPending) {
          return { complete: false, reason: 'tools still pending/running' };
        }
        if (state.finish === null) {
          return { complete: false, reason: 'assistant still generating (no finish signal)' };
        }
        return { complete: false, reason: 'completion state incomplete' };
      }

      // finish='stop' means the assistant delivered a final text response — prompt set is done
      if (state.finish === 'stop') {
        return { complete: true, reason: 'assistant finish=stop' };
      }

      // finish='tool-calls' with no pending tools — the tools completed
      if (state.finish === 'tool-calls' && !state.hasToolsPending) {
        return { complete: true, reason: 'assistant finish=tool-calls, all tools done' };
      }

      return { complete: false, reason: `finish=${state.finish}, tools pending=${state.hasToolsPending}` };
    }

    // Claude Code: the last assistant message's stop_reason says it. It is
    // recorded on all but 14 of 31,522 assistant messages (101 transcripts,
    // 2026-06..12): 'tool_use' while the turn runs, 'end_turn' when it ends.
    // The text-only heuristic below is the fallback for the rest; used alone it
    // called every long turn complete at its first in-between sentence.
    if (agentType === 'claude') {
      const lastExchange = promptSet[promptSet.length - 1];
      if (CLAUDE_TERMINAL_STOPS.has(lastExchange?.stopReason)) {
        return { complete: true, reason: `stop_reason=${lastExchange.stopReason}` };
      }
      if (lastExchange?.stopReason === 'tool_use' || lastExchange?.stopReason === 'pause_turn') {
        return { complete: false, reason: `stop_reason=${lastExchange.stopReason} (turn running)` };
      }
      // Claude transcripts append claude_turn_end when the turn is done.
      // If we have a non-empty assistant response, and the file hasn't grown in 10s,
      // it's likely complete (Claude doesn't have a reliable end_turn for text responses).
      if (lastExchange?.claudeResponse || lastExchange?.assistantMessage) {
        return { complete: true, reason: 'has assistant response (Claude structural)' };
      }
      return { complete: false, reason: 'no assistant response yet' };
    }

    // Copilot: assistant.message events are only emitted when the response is complete
    if (agentType === 'copilot') {
      const lastExchange = promptSet[promptSet.length - 1];
      if (lastExchange?.claudeResponse || lastExchange?.assistantMessage) {
        return { complete: true, reason: 'copilot assistant.message received' };
      }
      return { complete: false, reason: 'no copilot response yet' };
    }

    // pi: an assistant message is only persisted to the session file once the
    // turn is terminal (pi replaces the streaming "pending" stopReason with a
    // completion reason before writing), so its presence means the response is
    // complete. Same conclusion mastra reached via its Stop hook, but read from
    // the agent's own durable state rather than from a hook we installed.
    if (agentType === 'pi') {
      const lastExchange = promptSet[promptSet.length - 1];
      if (lastExchange?.claudeResponse || lastExchange?.assistantMessage) {
        return { complete: true, reason: 'pi assistant message persisted' };
      }
      return { complete: false, reason: 'no pi response yet' };
    }

    // Unknown agent — fall back to assuming complete (preserve existing behavior)
    return { complete: true, reason: 'unknown agent type, defaulting to complete' };
  }

  /**
   * Check if a new user message exists in the OpenCode DB after a given timestamp.
   * Used to determine if the user has moved on to a new prompt, which means the
   * previous prompt set is definitionally complete.
   *
   * @param {string} sessionId - OpenCode session ID
   * @param {number} afterTimestamp - Unix ms timestamp to check after
   * @returns {boolean}
   */
  _hasNewUserMessageAfter(sessionId, afterTimestamp) {
    const dbPath = this.openCodeDbPath;
    if (!fs.existsSync(dbPath)) return false;

    try {
      const execSync = _execSync;
      const escapedId = sessionId.replace(/'/g, "''");
      const query = `SELECT COUNT(*) FROM message WHERE session_id = '${escapedId}' AND json_extract(data, '$.role') = 'user' AND time_created > ${afterTimestamp};`;
      const result = execSync(`sqlite3 "${dbPath}" "${query}"`, {
        encoding: 'utf-8',
        timeout: 3000
      }).trim();
      return (parseInt(result, 10) || 0) > 0;
    } catch {
      return false;
    }
  }

  /**
   * Extract session ID from virtual OpenCode path
   */
  getOpenCodeSessionId(transcriptPath) {
    return transcriptPath ? transcriptPath.replace('opencode://', '') : null;
  }

  /**
   * Find current OpenCode transcript by scanning SQLite for sessions matching this project path.
   * Returns a virtual path like "opencode://<session_id>" since there's no file to watch.
   */
  findOpenCodeTranscript() {
    const projectPath = this.config.projectPath;
    // Resolve symlinks so we match regardless of which path alias was used
    let resolvedPath;
    try { resolvedPath = fs.realpathSync(projectPath); } catch { resolvedPath = projectPath; }

    // Host store and the agent box's snapshot: the newest matching session wins,
    // and its store becomes openCodeDbPath for every read that follows.
    const stores = opencodeDbs();
    if (stores.length === 0) {
      this.debug('OpenCode database not found');
      return null;
    }
    let best = null;
    for (const dbPath of stores) {
      const parts = this._queryOpenCodeSession(dbPath, resolvedPath, projectPath);
      if (parts && parts[0] && (!best || Number(parts[2]) > Number(best.parts[2]))) best = { dbPath, parts };
    }
    if (best) this._openCodeDb = best.dbPath;
    return this._resolveOpenCodeSession(best ? best.parts : null);
  }

  /**
   * The project's most recently active session in one OpenCode store, as
   * [id, directory, last_activity, title], or null.
   * @private
   */
  _queryOpenCodeSession(dbPath, resolvedPath, projectPath) {
    // Prefer better-sqlite3 (in-process, read-only) — no `sqlite3` CLI spawn, so no
    // ETIMEDOUT when the OpenCode DB is busy/locked. Mirrors readOpenCodeMessages.
    try {
      let Database;
      try { Database = require('better-sqlite3'); }
      catch { Database = require(path.join(__dirname, '..', 'node_modules', 'better-sqlite3')); }
      const db = Database(dbPath, { readonly: true });
      // Freshness MUST be judged by the latest MESSAGE time, not s.time_updated:
      // opencode stamps session.time_updated at creation and does NOT bump it per
      // message, so a long-lived actively-used session looks "too old" and gets
      // dropped (observations silently stop). Claude works because it uses the
      // transcript file mtime, which updates on every message. COALESCE keeps the
      // old behaviour for sessions that somehow have no message rows.
      const row = db.prepare(
        `SELECT s.id, s.directory, s.title,
                COALESCE((SELECT MAX(m.time_created) FROM message m WHERE m.session_id = s.id), s.time_updated) AS last_activity
         FROM session s
         WHERE s.directory = ? OR s.directory = ?
         ORDER BY last_activity DESC LIMIT 1`
      ).get(resolvedPath, projectPath);
      db.close();
      return row ? [row.id, row.directory, row.last_activity, row.title] : null;
    } catch (error) {
      this.debug(`better-sqlite3 OpenCode lookup failed (${error.message}); falling back to sqlite3 CLI`);
    }

    // Fallback: sqlite3 CLI (legacy path; can ETIMEDOUT under DB lock).
    try {
      const execSync = _execSync;
      const escapedPath = resolvedPath.replace(/'/g, "''");
      const escapedOrig = projectPath.replace(/'/g, "''");
      const query = `SELECT s.id, s.directory, COALESCE((SELECT MAX(m.time_created) FROM message m WHERE m.session_id = s.id), s.time_updated) AS last_activity, s.title FROM session s WHERE s.directory = '${escapedPath}' OR s.directory = '${escapedOrig}' ORDER BY last_activity DESC LIMIT 1;`;
      const result = execSync(`sqlite3 "${dbPath}" "${query}"`, {
        encoding: 'utf-8',
        timeout: 5000
      }).trim();
      return result ? result.split('|') : null;
    } catch (error) {
      this.debug(`Error finding OpenCode transcript: ${error.message}`);
      return null;
    }
  }

  /**
   * Shared evaluation of an OpenCode session row [id, directory, time_updated, title]
   * for both the better-sqlite3 and sqlite3-CLI lookup paths. Applies the freshness
   * window and records the session id. Returns an `opencode://<id>` handle or null.
   * @private
   */
  _resolveOpenCodeSession(parts) {
    if (!parts || !parts[0]) {
      this.debug('No matching OpenCode session found for project');
      return null;
    }
    const [sessionId, , timeUpdated, title] = parts;
    const sessionAge = Date.now() - parseInt(timeUpdated, 10);

    // Only consider sessions active within 2x session duration
    if (sessionAge > this.config.sessionDuration * 2) {
      this.debug(`OpenCode session too old: ${Math.round(sessionAge / 60000)}min (${title})`);
      return null;
    }

    this.openCodeSessionId = sessionId;
    this.debug(`Found OpenCode session: ${sessionId} (${title}, ${Math.round(sessionAge / 1000)}s ago)`);
    return `opencode://${sessionId}`;
  }

  /**
   * Read messages from OpenCode SQLite database for a given session.
   * Queries the message + part tables and converts to Claude-compatible format
   * that the existing extractExchanges pipeline can process.
   */
    readOpenCodeMessages(sessionId) {
    const dbPath = this.openCodeDbPath;
    if (!fs.existsSync(dbPath)) return [];

    try {
      // Use better-sqlite3 directly — no process spawn, no pipe buffer limits, no ETIMEDOUT
      let Database;
      try { 
        Database = require('better-sqlite3'); 
      } catch { 
        try {
          // Try absolute path if CWD-relative require fails
          Database = require(path.join(__dirname, '..', 'node_modules', 'better-sqlite3'));
        } catch {
          this.debug('better-sqlite3 not available, using sqlite3 CLI fallback');
          return this._readOpenCodeMessagesCli(sessionId);
        }
      }
      const db = Database(dbPath, { readonly: true });
      
      const query = `SELECT m.id, m.time_created, m.data as msg_data,
  (SELECT json_group_array(p.data) FROM part p WHERE p.message_id = m.id) as parts_json
FROM message m
WHERE m.id IN (
  SELECT id FROM (
    SELECT id FROM message WHERE session_id = ? ORDER BY time_created DESC LIMIT 50
  )
  UNION
  SELECT id FROM (
    SELECT id FROM message WHERE session_id = ? AND json_extract(data, '$.role') = 'user' ORDER BY time_created DESC LIMIT 10
  )
)
ORDER BY m.time_created ASC`;
      
      const rows = db.prepare(query).all(sessionId, sessionId);
      db.close();

      if (rows.length === 0) return [];

      const normalized = [];

      for (const row of rows) {
        const msgId = row.id;
        const timeCreated = row.time_created;
        let msgData;
        try {
          msgData = JSON.parse(row.msg_data);
        } catch { continue; }

        let parts = [];
        try {
          const partsArr = JSON.parse(row.parts_json || '[]');
          parts = partsArr.map(p => { try { return typeof p === 'string' ? JSON.parse(p) : p; } catch { return null; } }).filter(Boolean);
        } catch {}

        const timestamp = new Date(parseInt(timeCreated, 10)).toISOString();

        if (msgData.role === 'user') {
          // Find user text from parts
          const textParts = parts.filter(p => p.type === 'text');
          const userText = textParts.map(p => p.text || '').join('\n') || '';

          normalized.push({
            type: 'user',
            uuid: msgId,
            timestamp,
            message: {
              role: 'user',
              content: [{ type: 'text', text: userText }]
            }
          });
        } else if (msgData.role === 'assistant') {
          const content = [];

          for (const part of parts) {
            if (part.type === 'text' && part.text) {
              content.push({ type: 'text', text: part.text });
            } else if (part.type === 'tool' && part.tool && part.state) {
              // Tool invocation — map to tool_use
              content.push({
                type: 'tool_use',
                id: part.callID || part.tool,
                name: part.tool,
                input: part.state?.input || {}
              });

              // If tool has completed output, add as a separate tool_result message after this one
              if (part.state?.status === 'completed' && part.state?.output != null) {
                const resultContent = typeof part.state.output === 'string'
                  ? part.state.output
                  : JSON.stringify(part.state.output);
                // Queue tool result as a follow-up user message
                normalized.push({
                  type: 'assistant',
                  uuid: msgId,
                  timestamp,
                  message: { role: 'assistant', content: [...content], stop_reason: 'tool_use' }
                });
                content.length = 0; // Reset for next segment

                normalized.push({
                  type: 'user',
                  uuid: `${msgId}_tool_${part.callID || part.tool}`,
                  timestamp,
                  message: {
                    role: 'user',
                    content: [{
                      type: 'tool_result',
                      tool_use_id: part.callID || part.tool,
                      content: resultContent.substring(0, 50000), // Truncate very large outputs
                      is_error: part.state?.metadata?.exit > 0 || false
                    }]
                  }
                });
                continue; // Already pushed assistant message
              }
            }
            // Skip step-start, step-finish, reasoning, patch parts — they're metadata
          }

          if (content.length > 0) {
            normalized.push({
              type: 'assistant',
              uuid: msgId,
              timestamp,
              message: {
                role: 'assistant',
                content,
                stop_reason: msgData.finish ?? undefined
              }
            });
          }
        }
      }

      this.debug(`Read ${normalized.length} normalized messages from OpenCode session ${sessionId}`);
      return normalized;
    } catch (error) {
      this.debug(`Error reading OpenCode messages: ${error.message}`);
      return [];
    }
  }

  /**
   * CLI fallback for readOpenCodeMessages when better-sqlite3 is unavailable
   */
  _readOpenCodeMessagesCli(sessionId) {
    const dbPath = this.openCodeDbPath;
    // Use sqlite3 CLI with file redirect to avoid pipe buffer overflow
    const tmpDir = '/tmp/etm-opencode';
    if (!fs.existsSync(tmpDir)) fs.mkdirSync(tmpDir, { recursive: true });
    const sqlFile = path.join(tmpDir, 'query.sql');
    const outFile = path.join(tmpDir, 'result.json');
    const query = `SELECT m.id, m.time_created, json_extract(m.data, '$.role') as role
FROM message m
WHERE m.id IN (
  SELECT id FROM (SELECT id FROM message WHERE session_id = '${sessionId}' ORDER BY time_created DESC LIMIT 50)
  UNION
  SELECT id FROM (SELECT id FROM message WHERE session_id = '${sessionId}' AND json_extract(data, '$.role') = 'user' ORDER BY time_created DESC LIMIT 10)
)
ORDER BY m.time_created ASC;`;
    fs.writeFileSync(sqlFile, `.mode json\n${query}`);
    try {
      _execSync(`sqlite3 "${dbPath}" < "${sqlFile}" > "${outFile}" 2>/dev/null`, { timeout: 15000 });
      const raw = fs.readFileSync(outFile, 'utf8').trim();
      if (!raw) return [];
      const rows = JSON.parse(raw);
      return rows.map(r => ({
        type: r.role === 'user' ? 'user' : 'assistant',
        uuid: r.id,
        timestamp: new Date(parseInt(r.time_created, 10)).toISOString(),
        message: { role: r.role || 'assistant', content: '' }
      }));
    } catch (e) {
      this.debug(`CLI fallback failed: ${e.message}`);
      return [];
    }
  }

  /**
   * Get the current message count for an OpenCode session (used for change detection)
   */
   getOpenCodeMessageCount(sessionId) {
    const dbPath = this.openCodeDbPath;
    if (!fs.existsSync(dbPath)) return 0;

    try {
      let Database;
      try { Database = require('better-sqlite3'); } catch {
        // Fallback to execSync
        const result = _execSync(`sqlite3 "${dbPath}" "SELECT COUNT(*) FROM message WHERE session_id = '${sessionId.replace(/'/g, "''")}';"`, {
          encoding: 'utf-8', timeout: 3000
        }).trim();
        return parseInt(result, 10) || 0;
      }
      const db = Database(dbPath, { readonly: true });
      const row = db.prepare('SELECT COUNT(*) as cnt FROM message WHERE session_id = ?').get(sessionId);
      db.close();
      return row ? row.cnt : 0;
    } catch {
      return 0;
    }
  }

  /**
   * Get the completion state of the latest assistant message in an OpenCode session.
   * Used to determine if the assistant is still generating before flushing prompt sets.
   *
   * @param {string} sessionId - OpenCode session ID
   * @returns {{ complete: boolean, finish: string|null, hasToolsPending: boolean }}
   *   - complete: true if the last assistant message has a finish signal
   *   - finish: 'stop' (text done), 'tool-calls' (intermediate), or null (still generating)
   *   - hasToolsPending: true if any tool parts are in pending/running state
   */
  getOpenCodeCompletionState(sessionId) {
    const dbPath = this.openCodeDbPath;
    if (!fs.existsSync(dbPath)) return { complete: true, finish: null, hasToolsPending: false };

    try {
      const execSync = _execSync;
      const escapedId = sessionId.replace(/'/g, "''");

      // Get the latest assistant message's finish state and completion timestamp
      const msgQuery = `SELECT json_extract(data, '$.finish') as finish, json_extract(data, '$.time.completed') as completed FROM message WHERE session_id = '${escapedId}' AND json_extract(data, '$.role') = 'assistant' ORDER BY time_created DESC LIMIT 1;`;
      const msgResult = execSync(`sqlite3 "${dbPath}" "${msgQuery}"`, {
        encoding: 'utf-8',
        timeout: 3000
      }).trim();

      if (!msgResult) return { complete: true, finish: null, hasToolsPending: false };

      const [finish, completed] = msgResult.split('|');
      const hasFinish = finish && finish !== '' && finish !== 'null';
      const hasCompleted = completed && completed !== '' && completed !== 'null';

      // Check for pending/running tool parts in this session's latest messages
      const toolQuery = `SELECT COUNT(*) FROM part WHERE session_id = '${escapedId}' AND json_extract(data, '$.type') = 'tool' AND (json_extract(data, '$.state.status') = 'pending' OR json_extract(data, '$.state.status') = 'running') AND message_id IN (SELECT id FROM message WHERE session_id = '${escapedId}' ORDER BY time_created DESC LIMIT 5);`;
      const toolResult = execSync(`sqlite3 "${dbPath}" "${toolQuery}"`, {
        encoding: 'utf-8',
        timeout: 3000
      }).trim();
      const pendingTools = parseInt(toolResult, 10) || 0;

      return {
        complete: hasFinish && hasCompleted && pendingTools === 0,
        finish: hasFinish ? finish : null,
        hasToolsPending: pendingTools > 0
      };
    } catch (error) {
      this.debug(`Error getting OpenCode completion state: ${error.message}`);
      return { complete: true, finish: null, hasToolsPending: false }; // fail-open
    }
  }

  /**
   * Normalize Copilot events.jsonl entries to Claude-compatible message format
   * so the existing extractExchanges pipeline can process them unchanged
   */
  normalizeCopilotMessages(messages) {
    const normalized = [];
    for (const event of messages) {
      if (!event.type) continue;
      switch (event.type) {
        case 'user.message':
          normalized.push({
            type: 'user',
            uuid: event.id,
            timestamp: event.timestamp,
            message: {
              role: 'user',
              content: [{ type: 'text', text: event.data?.content || '' }]
            }
          });
          break;
        case 'assistant.message': {
          const content = [];
          if (event.data?.content) {
            content.push({ type: 'text', text: event.data.content });
          }
          if (event.data?.toolRequests) {
            for (const tr of event.data.toolRequests) {
              content.push({
                type: 'tool_use',
                id: tr.toolCallId,
                name: tr.name,
                input: tr.arguments || {}
              });
            }
          }
          normalized.push({
            type: 'assistant',
            uuid: event.id || event.data?.messageId,
            timestamp: event.timestamp,
            message: {
              role: 'assistant',
              content,
              stop_reason: 'end_turn'
            }
          });
          break;
        }
        case 'tool.execution_complete': {
          if (event.data?.result) {
            const resultContent = typeof event.data.result === 'string'
              ? event.data.result
              : event.data.result.content || JSON.stringify(event.data.result);
            normalized.push({
              type: 'user',
              uuid: event.id,
              timestamp: event.timestamp,
              message: {
                role: 'user',
                content: [{
                  type: 'tool_result',
                  tool_use_id: event.data.toolCallId,
                  content: resultContent,
                  is_error: event.data.success === false
                }]
              }
            });
          }
          break;
        }
        // session.start, assistant.turn_start/end, tool.execution_start, abort, etc. are skipped
      }
    }
    return normalized;
  }

  /**
   * Read and parse transcript messages
   */
  readTranscriptMessages(transcriptPath) {
    // Handle OpenCode virtual paths — read from SQLite instead of file
    if (this.isOpenCodePath(transcriptPath)) {
      const sessionId = this.getOpenCodeSessionId(transcriptPath);
      return this.readOpenCodeMessages(sessionId);
    }

    if (!fs.existsSync(transcriptPath)) return [];

    try {
      const content = fs.readFileSync(transcriptPath, 'utf-8');
      const lines = content.split('\n').filter(line => line.trim());
      const messages = [];

      for (const line of lines) {
        try {
          messages.push(JSON.parse(line));
        } catch (error) {
          continue;
        }
      }

      // If this is a copilot events.jsonl, normalize to Claude-compatible format
      const isCopilotTranscript = messages.length > 0 &&
        messages[0].type === 'session.start' &&
        messages[0].data?.producer === 'copilot-agent';
      if (isCopilotTranscript) {
        this.debug('Detected copilot events.jsonl — normalizing to Claude format');
        return this.normalizeCopilotMessages(messages);
      }

      // If this is a pi session file, normalize to Claude-compatible format.
      // Detected by pi's own header line rather than by sniffing for event names:
      // every pi session starts {"type":"session","version":N,...}.
      const isPiSession = this.agentType === 'pi' ||
        (messages.length > 0 && messages[0].type === 'session' && messages[0].version !== undefined);
      if (isPiSession) {
        this.debug('Detected pi session JSONL — normalizing to Claude format');
        return this.normalizePiMessages(messages);
      }

      return messages;
    } catch (error) {
      this.debug(`Error reading transcript: ${error.message}`);
      return [];
    }
  }

  /**
   * Normalize pi session entries to Claude-compatible message format.
   *
   * pi entries nest their payload under `.message` and carry content as an ARRAY
   * of typed blocks (text / thinking / toolCall / image), with roles
   * user / assistant / toolResult. See pi's docs/session-format.md.
   *
   * `thinking` blocks are dropped: they are the model's reasoning rather than its
   * answer, and folding them into observation content would distort summaries and
   * persist reasoning the user never saw.
   *
   * Per D-09: native agent format is read by a dedicated normalizer.
   * Per D-11: agent identity captured in metadata, not filename.
   */
  normalizePiMessages(entries) {
    const normalized = [];
    let messageIndex = 0;

    const flatten = (content) => {
      if (typeof content === 'string') return content;
      if (!Array.isArray(content)) return '';
      return content
        .filter(b => b && b.type === 'text' && typeof b.text === 'string')
        .map(b => b.text)
        .join('');
    };

    for (const entry of entries) {
      if (!entry || entry.type !== 'message' || !entry.message) continue;

      const msg = entry.message;
      const ts = entry.timestamp || new Date().toISOString();
      const uuid = entry.id || `pi_${messageIndex++}`;

      if (msg.role === 'user') {
        const content = flatten(msg.content);
        if (!content) continue;
        normalized.push({
          type: 'user',
          uuid,
          timestamp: ts,
          message: { role: 'user', content },
          piAgent: true
        });
      } else if (msg.role === 'assistant') {
        const content = flatten(msg.content);
        // pi's tool calls ({type:'toolCall', name, arguments}) become Claude-shaped
        // tool_use blocks, so the exchange builder records them and the artifact
        // extractor sees what pi edited. Dropping them made every pi
        // observation "Artifacts: none".
        const toolUses = Array.isArray(msg.content)
          ? msg.content.filter((b) => b && b.type === 'toolCall' && b.name)
            .map((b) => ({ type: 'tool_use', id: b.id, name: b.name, input: b.arguments && typeof b.arguments === 'object' ? b.arguments : {} }))
          : [];
        // A tool-call-only assistant entry with nothing to record would close
        // the exchange with a blank response.
        if (!content && toolUses.length === 0) continue;
        normalized.push({
          type: 'assistant',
          uuid,
          timestamp: ts,
          message: {
            role: 'assistant',
            content: toolUses.length ? [...(content ? [{ type: 'text', text: content }] : []), ...toolUses] : content,
            model: msg.model || null,
            // pi reports real token usage, so this survives to the token path
            // instead of the zero-token special case mastra needed.
            usage: msg.usage || null
          },
          piAgent: true
        });
      } else if (msg.role === 'toolResult') {
        const content = flatten(msg.content);
        normalized.push({
          type: 'assistant',
          uuid,
          timestamp: ts,
          message: {
            role: 'assistant',
            content: `[tool:${msg.toolName || 'unknown'}]` + (content ? ` ${content}` : '')
          },
          piAgent: true
        });
      }
    }

    return normalized;
  }

  /**
   * Extract conversation exchanges with user prompt detection
   */
  async extractExchanges(messages) {
    const exchanges = [];
    let currentExchange = null;
    let userMessageCount = 0;
    let filteredUserMessageCount = 0;

    // FIX: Handle continuation from mid-conversation (when first message isn't a user prompt)
    // This occurs when lastProcessedUuid points to a user prompt that was already written,
    // but subsequent assistant/tool_result messages still need to be captured.
    if (messages.length > 0) {
      const firstMessage = messages[0];
      // Any user-role entry that is not a tool result opens the batch's first
      // exchange (with no turn before it in the batch, opensTurn says yes).
      const firstKind = userEntryKind(firstMessage);
      const isFirstMessageUserPrompt = firstKind === 'prompt' || firstKind === 'trigger' || firstKind === 'injected';

      if (!isFirstMessageUserPrompt) {
        // Create a continuation exchange to collect assistant responses and tool results
        // that belong to the previous (already-written) exchange
        currentExchange = {
          id: firstMessage.uuid || `continuation_${Date.now()}`, // Use REAL UUID for tracking
          timestamp: firstMessage.timestamp || new Date().toISOString(),
          userMessage: '', // No user message for continuation
          claudeResponse: '',
          toolCalls: [],
          toolResults: [],
          isUserPrompt: false,  // Mark as NOT a user prompt (continuation)
          isComplete: true,  // FIX: Continuation exchanges ARE complete - they contain accumulated content
          stopReason: 'continuation',
          isContinuation: true,  // Flag for special handling
          lastMessageUuid: firstMessage.uuid,  // Track actual last message for accurate lastProcessedUuid
          outputTokens: 0  // Accumulated model output tokens (drives in-progress fires)
        };
        this.debug(`📎 Created continuation exchange for mid-conversation messages (id: ${currentExchange.id})`);
      }
    }

    // Prompts the user QUEUED while the agent was working (incl. image messages)
    // are stored as type:'queue-operation' operation:'enqueue' with the prose in the
    // top-level `content` and (usually) NO type:user counterpart — so they were
    // skipped and never observed. Collect the text of every real type:user prompt so
    // that in the rare case a queued prompt DOES also have a type:user entry we don't
    // double-count it.
    const userPromptTexts = new Set();
    for (const m of messages) {
      const k = userEntryKind(m);
      if (k === 'prompt' || k === 'trigger') {
        const c = m.message.content;
        let txt = typeof c === 'string'
          ? c
          : Array.isArray(c) ? c.filter((b) => b && b.type === 'text').map((b) => b.text || '').join('\n') : '';
        txt = (txt || '').trim();
        if (txt) userPromptTexts.add(txt.slice(0, 120));
      }
    }

    for (const message of messages) {
      // Which user-role entries open a turn: src/live-logging/user-turn-boundary.js.
      // A prompt always does; a background-task notice or a peer message only
      // when the agent is idle; a skill body, an attached image, the compaction
      // summary never — they belong to the turn that is running.
      const kind = userEntryKind(message);
      if ((kind === 'injected' || kind === 'trigger') && !opensTurn(message, currentExchange)) {
        // Part of the running turn: keep the cursor moving, add no prompt.
        if (message.uuid) currentExchange.lastMessageUuid = message.uuid;
        if (message.timestamp) currentExchange.lastMessageAt = message.timestamp;
        currentExchange.injectedCount = (currentExchange.injectedCount || 0) + 1;
        continue;
      }
      if (kind === 'prompt' || kind === 'trigger' || kind === 'injected') {
        // New user prompt - complete previous exchange and start new one
        if (currentExchange) {
          // A later turn exists, so this one is over whatever its stop_reason
          // says (an interrupted turn ends on tool_use). See _firePromptSetObservation.
          currentExchange.closedByNextTurn = true;
          // FIX: Don't override isUserPrompt - preserve continuation exchanges as non-user-prompts
          // Previous: currentExchange.isUserPrompt = true; (WRONG - destroyed continuation flag)
          exchanges.push(currentExchange);
        }
        
        currentExchange = {
          id: message.uuid,
          timestamp: message.timestamp || Date.now(),
          userMessage: await this.extractUserMessage(message) || '',
          claudeResponse: '',
          toolCalls: [],
          toolResults: [],
          isUserPrompt: true,
          isComplete: false,  // NEW: Track completion status
          stopReason: null,    // NEW: Track stop reason
          lastMessageUuid: message.uuid,  // Track actual last message for accurate lastProcessedUuid
          outputTokens: 0  // Accumulated model output tokens (drives in-progress fires)
        };
      } else if (message.type === 'assistant' && currentExchange) {
        if (message.message?.content) {
          if (Array.isArray(message.message.content)) {
            for (const item of message.message.content) {
              if (item.type === 'text') {
                currentExchange.claudeResponse += item.text + '\n';
              } else if (item.type === 'tool_use') {
                currentExchange.toolCalls.push({
                  name: item.name,
                  input: item.input,
                  id: item.id
                });
              }
            }
          } else if (typeof message.message.content === 'string') {
            currentExchange.claudeResponse = message.message.content;
          }
        }
        // Track the actual last message UUID for accurate resumption
        if (message.uuid) {
          currentExchange.lastMessageUuid = message.uuid;
        }
        if (message.timestamp) currentExchange.lastMessageAt = message.timestamp;

        // Accumulate model output tokens (drives token-delta in-progress fires).
        const outTok = message.message?.usage?.output_tokens;
        if (typeof outTok === 'number' && outTok > 0) {
          currentExchange.outputTokens = (currentExchange.outputTokens || 0) + outTok;
        }

        // NEW: Mark exchange as complete when stop_reason is present
        if (message.message?.stop_reason !== null && message.message?.stop_reason !== undefined) {
          currentExchange.isComplete = true;
          currentExchange.stopReason = message.message.stop_reason;
        }
      } else if (message.type === 'user' && message.message?.content && Array.isArray(message.message.content)) {
        for (const item of message.message.content) {
          if (item.type === 'tool_result' && currentExchange) {
            currentExchange.toolResults.push({
              tool_use_id: item.tool_use_id,
              content: item.content,
              is_error: item.is_error || false
            });
          }
        }
        // Track the actual last message UUID for accurate resumption
        if (message.uuid && currentExchange) {
          currentExchange.lastMessageUuid = message.uuid;
        }
        if (message.timestamp && currentExchange) currentExchange.lastMessageAt = message.timestamp;
      } else if (
        message.type === 'queue-operation' &&
        message.operation === 'enqueue' &&
        typeof message.content === 'string' &&
        message.content.trim() &&
        !userPromptTexts.has(message.content.trim().slice(0, 120))
      ) {
        // A queued/interrupt user prompt with no type:user counterpart. Open a new
        // exchange for it so it gets an observation like any other prompt. The
        // queue-operation entry has no uuid, but subsequent assistant messages in
        // the exchange update lastMessageUuid, so cursor resumption still advances.
        // A queued background-task notice follows the same rule as one written
        // as a user entry (user-turn-boundary.js): while the turn runs, it is
        // part of that turn.
        const qtext = message.content.trim();
        if (/^<task-notification>/.test(qtext) && currentExchange && !turnHasEnded(currentExchange)) {
          currentExchange.injectedCount = (currentExchange.injectedCount || 0) + 1;
          continue;
        }
        if (currentExchange) { currentExchange.closedByNextTurn = true; exchanges.push(currentExchange); }
        currentExchange = {
          id: message.uuid || `queued_${message.timestamp || Date.now()}`,
          timestamp: message.timestamp || Date.now(),
          userMessage: qtext,
          claudeResponse: '',
          toolCalls: [],
          toolResults: [],
          isUserPrompt: true,
          isComplete: false,
          stopReason: null,
          lastMessageUuid: message.uuid || null,
          outputTokens: 0,
        };
      }
    }

    if (currentExchange) {
      exchanges.push(currentExchange);
    }

    console.log(`📊 EXTRACTION SUMMARY: ${userMessageCount} total user messages, ${filteredUserMessageCount} actual user prompts, ${exchanges.length} exchanges created`);
    return exchanges;
  }

  /**
   * Extract text content from message content
   */
  extractTextContent(content) {
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
      return content
        .filter(item => item.type === 'text' || item.type === 'tool_result')
        .map(item => {
          if (item.type === 'text') return item.text;
          if (item.type === 'tool_result') return item.content;
          return '';
        })
        .join('\n');
    }
    return '';
  }

  /**
   * Check if a message is a tool result (not an actual user message)
   */
  isToolResultMessage(message) {
    if (!message.message?.content || !Array.isArray(message.message.content)) {
      return false;
    }
    
    // Tool result messages have content array with tool_result items
    return message.message.content.some(item => 
      item.type === 'tool_result' && item.tool_use_id
    );
  }

  /**
   * Analyze exchange content for categorization (stub implementation)
   */
  analyzeExchangeContent(exchange) {
    return {
      categories: [],
      confidence: 0.5,
      reasoning: 'Basic analysis'
    };
  }


  async extractUserMessage(entry) {
    // Handle different user message structures - using proven logic from LSL script
    if (entry.message?.content) {
      if (typeof entry.message.content === 'string') {
        return await redactSecrets(entry.message.content);
      }
      return await redactSecrets(this.extractTextContent(entry.message.content));
    }
    // Handle legacy humanMessage format (Sept 13-14 transcripts)
    if (entry.humanMessage) {
      return await redactSecrets(this.extractTextContent(entry.humanMessage));
    }
    // Handle direct userMessage field (modern format)
    if (entry.userMessage) {
      return await redactSecrets(this.extractTextContent(entry.userMessage));
    }
    if (entry.content) {
      return await redactSecrets(this.extractTextContent(entry.content));
    }
    return '';
  }

  /**
   * Get unprocessed exchanges
   *
   * NEW BEHAVIOR: Only returns COMPLETE exchanges (with stop_reason).
   * Incomplete exchanges are held back and re-checked on next monitoring cycle.
   * This prevents incomplete exchanges from being written to LSL files and
   * automatically recovers them when they become complete.
   *
   * @returns {Array} Complete, unprocessed exchanges ready to be written
   */
  async getUnprocessedExchanges() {
    if (!this.transcriptPath) return [];

    const messages = this.readTranscriptMessages(this.transcriptPath);
    if (messages.length === 0) return [];

    const exchanges = await this.extractExchanges(messages);

    // Filter to unprocessed exchanges using the FULL exchange list (which correctly
    // splits on user prompts). An exchange is unprocessed if its lastMessageUuid
    // comes after lastProcessedUuid in the message stream.
    let unprocessed;

    if (!this.lastProcessedUuid) {
      unprocessed = exchanges.slice(-10);
    } else {
      // Find which message lastProcessedUuid corresponds to
      const lastProcessedMsgIndex = messages.findIndex(msg => msg.uuid === this.lastProcessedUuid);
      if (lastProcessedMsgIndex >= 0) {
        // Find exchanges that contain messages AFTER lastProcessedUuid.
        // An exchange is unprocessed if its lastMessageUuid is after lastProcessedMsgIndex.
        unprocessed = exchanges.filter(ex => {
          const exLastUuid = ex.lastMessageUuid || ex.id;
          const exMsgIndex = messages.findIndex(m => m.uuid === exLastUuid);
          return exMsgIndex > lastProcessedMsgIndex;
        });
        this.debug(`🔍 Found ${unprocessed.length} unprocessed exchanges (${unprocessed.filter(e => e.isUserPrompt).length} user prompts) after msg index ${lastProcessedMsgIndex}`);
      } else {
        // UUID not found in messages, fall back to last 10 exchanges
        this.debug(`⚠️ lastProcessedUuid not found in messages, using last 10 exchanges`);
        unprocessed = exchanges.slice(-10);
      }
    }

    return unprocessed;
  }

  /**
   * Determine target project using user's simplified logic:
   * (1) Read correct transcript file (always from current project via statusLine)
   * (2a) If running in coding -> write to coding LSL
   * (2b) If running outside coding -> check redirect status
   */
  async determineTargetProject(exchangeOrPromptSet) {
    const codingPath = process.env.CODING_TOOLS_PATH || process.env.CODING_REPO || codingRoot;

    // Redirect disabled: every prompt set stays in the project it was written in.
    //
    // 'foreign' mode returns null rather than the local project. That mode exists
    // ONLY to harvest tools-related turns out of another project — it is a
    // redirect-only spawn. Returning the local project here would make it start
    // writing local LSL files it has never written, which is a behaviour change,
    // not an inert one. Returning null keeps its existing "nothing to file here"
    // path.
    if (!this.lslRedirectEnabled) {
      return this.config.mode === 'foreign' ? null : this.config.projectPath;
    }

    // Handle both single exchange and prompt set array
    const exchanges = Array.isArray(exchangeOrPromptSet) ? exchangeOrPromptSet : [exchangeOrPromptSet];
    const firstExchange = exchanges[0];

    // DEBUG: Check for ALL Sept 14 07:xx timeframe (not just 07:12)
    const isSept14Debug = firstExchange.timestamp && firstExchange.timestamp.includes('2025-09-14T07:');
    if (isSept14Debug) {
      console.log(`🎯 DEBUG Sept 14 (${firstExchange.timestamp}): Classifying prompt set with ${exchanges.length} exchanges`);
      console.log(`   First exchange timestamp: ${firstExchange.timestamp}`);
      console.log(`   Mode: ${this.config.mode}`);
      console.log(`   Project path: ${this.config.projectPath}`);

      // Log ALL exchanges in the prompt set
      for (let i = 0; i < exchanges.length; i++) {
        console.log(`   Exchange ${i+1}: ${exchanges[i].timestamp}`);
        if (exchanges[i].userMessage) {
          console.log(`      Content: ${exchanges[i].userMessage.substring(0, 100)}...`);
        }
      }
    }

    // CRITICAL: Check if we ARE the tools repo FIRST (applies to ALL modes).
    // This prevents _from-coding redirect files when already in the tools project.
    //
    // Was `path.basename(projectPath) === 'coding'`, which matched ANY directory
    // named coding anywhere on the machine and missed a tools checkout under any
    // other name. isToolsRepo() is a realpath comparison against the resolved
    // tools checkout — see lib/scope/resolve.cjs for the five tests it replaces.
    if (isToolsRepo(this.config.projectPath)) {
      if (isSept14Debug) {
        console.log(`   ✅ ROUTING TO CODING PROJECT - running from coding directory (applies to all modes)`);
      }
      return this.config.projectPath;  // Use actual project path, not computed codingPath
    }

    // Handle foreign mode: Only process coding-related exchanges and route them to coding project
    if (this.config.mode === 'foreign') {
      // Check ALL exchanges in the prompt set for coding content
      for (let i = 0; i < exchanges.length; i++) {
        const exchange = exchanges[i];
        const isCoding = await this.isCodingRelated(exchange);
        if (isSept14Debug) {
          console.log(`   🔍 Exchange ${i+1} (${exchange.timestamp}): isCoding=${isCoding}`);
        }
        if (isCoding) {
          if (isSept14Debug) {
            console.log(`   ✅ ROUTING TO CODING PROJECT due to coding content found in exchange ${i+1}`);
          }
          return codingPath; // Route to coding project if ANY exchange is coding-related
        }
      }
      if (isSept14Debug) {
        console.log(`   ❌ SKIPPING - no coding content found in foreign mode`);
      }
      return null; // Skip if no coding exchanges found in foreign mode
    }
    
    // Regular 'all' mode logic - running from outside coding
    // (coding directory case is handled above, before mode check)
    // Require majority of exchanges to be coding-related before redirecting
    // This prevents a single false positive from routing entire prompt sets away
    let codingCount = 0;
    let totalCount = 0;
    for (const exchange of exchanges) {
      totalCount++;
      if (await this.isCodingRelated(exchange)) {
        codingCount++;
      }
    }
    
    // Require >50% of exchanges to be coding-related for redirect
    // (single exchange prompt sets still work: 1/1 = 100%)
    if (codingCount > 0 && codingCount / totalCount > 0.5) {
      if (isSept14Debug) {
        console.log(`   ✅ ROUTING TO CODING PROJECT - ${codingCount}/${totalCount} exchanges are coding-related`);
      }
      return codingPath; // Redirect to coding
    }
    
    if (isSept14Debug) {
      console.log(`   ✅ STAYING IN LOCAL PROJECT - only ${codingCount}/${totalCount} exchanges are coding-related`);
    }
    return this.config.projectPath; // Stay in local project
  }

  /**
   * Create or append to session file with exclusive routing
   * DEPRECATED: Files should only be created when there's content to write
   */
  async createOrAppendToSessionFile(targetProject, tranche, exchange) {
    // DISABLED: Empty file creation removed
    // Files are now only created in processUserPromptSetCompletion when there's actual content
    this.debug('⚠️ createOrAppendToSessionFile called but disabled - files only created with content');
  }

  /**
   * Check if content involves coding project using semantic analysis
   */
  async isCodingRelated(exchange) {
    if (!exchange || (!exchange.userMessage && !exchange.humanMessage && !exchange.message)) {
      return false;
    }
    
    // DEBUG: Check for Sept 14 exchanges
    const isSept14 = exchange.timestamp && exchange.timestamp.includes('2025-09-14T07:');
    if (isSept14) {
      console.log(`🎯 DEBUG Sept 14 isCodingRelated check:`);
      console.log(`   Timestamp: ${exchange.timestamp}`);
      console.log(`   UserMessage exists: ${!!exchange.userMessage}`);
      console.log(`   UserMessage preview: ${exchange.userMessage ? exchange.userMessage.substring(0, 200) : 'null'}`);
    }
    
    // CRITICAL FIX: Wait for classifier initialization instead of returning false immediately
    if (!this.reliableCodingClassifier) {
      // Wait up to 10 seconds for classifier to initialize
      const maxWaitTime = 10000; // 10 seconds
      const checkInterval = 100; // Check every 100ms
      const startTime = Date.now();
      
      while (!this.reliableCodingClassifierReady && (Date.now() - startTime) < maxWaitTime) {
        await new Promise(resolve => setTimeout(resolve, checkInterval));
      }
      
      if (!this.reliableCodingClassifier) {
        console.warn('⚠️ ReliableCodingClassifier not available after waiting, defaulting to false');
        return false;
      }
    }
    
    try {
      // Use the correct method - 'classify' not 'classifyExchange'
      const result = await this.reliableCodingClassifier.classify(exchange);

      if (isSept14) {
        console.log(`   🔍 Classification result: ${result.isCoding}`);
        console.log(`   Score: ${result.score}`);
        console.log(`   Reason: ${result.reason}`);
        console.log(`   Components: ${JSON.stringify(result.components)}`);
      }

      // Log classification decision with full 4-layer trace
      if (this.classificationLogger && result.decisionPath) {
        // Transform decisionPath to expected format
        const layerDecisions = result.decisionPath.map(layer => ({
          layer: layer.layer,
          decision: layer.output.isCoding ? 'coding' : (layer.output.isCoding === false ? 'local' : 'inconclusive'),
          confidence: layer.output.confidence || 0,
          reasoning: layer.output.reason || layer.output.reasoning || 'No reason provided',
          processingTimeMs: layer.duration || 0
        }));

        // Convert timestamp to numeric milliseconds for consistent prompt set IDs
        const timestamp = exchange.timestamp ? (typeof exchange.timestamp === 'number' ? exchange.timestamp : new Date(exchange.timestamp).getTime()) : Date.now();

        const decision = {
          promptSetId: exchange.uuid || `ps_${timestamp}`,
          timeRange: {
            start: exchange.timestamp || new Date().toISOString(),
            end: new Date().toISOString()
          },
          lslFile: 'pending', // Will be updated when written to LSL
          lslLineRange: {
            start: 0,
            end: 0
          },
          classification: {
            isCoding: result.isCoding,
            confidence: result.confidence,
            finalLayer: result.layer
          },
          layerDecisions: layerDecisions,
          sourceProject: path.basename(this.config.projectPath),
          targetFile: result.isCoding ? 'foreign' : 'local'
        };

        this.classificationLogger.logDecision(decision);

        // Note: MD summaries generated periodically (every 30 mins) and on shutdown
        // to avoid constant timestamp updates in git-tracked status files
      }

      return result.isCoding;
    } catch (error) {
      console.error(`Error in isCodingRelated: ${error.message}`);
      return false;
    }
  }
  


  /**
   * Get time tranche for given timestamp using full-hour boundaries (XX:00 - (XX+1):00)
   */
  getCurrentTimetranche(timestamp = null) {
    const targetTime = timestamp ? new Date(timestamp) : new Date();
    
    // Convert UTC timestamp to local time using timezone utils
    const localDate = utcToLocalTime(targetTime);
    
    // Use timezone-utils for consistent time window calculation
    const timeWindow = getTimeWindow(localDate);
    
    // CRITICAL FIX: Use local date components instead of .toISOString() which converts back to UTC
    const year = localDate.getFullYear();
    const month = String(localDate.getMonth() + 1).padStart(2, '0');
    const day = String(localDate.getDate()).padStart(2, '0');
    
    return {
      timeString: timeWindow,
      date: `${year}-${month}-${day}`,
      // CRITICAL FIX: Preserve original timestamp to avoid timezone reconstruction bugs
      originalTimestamp: timestamp || targetTime.getTime()
    };
  }

  /**
   * Get session file path with multi-project naming
   */
  getSessionFilePath(targetProject, tranche) {
    const currentProjectName = path.basename(this.config.projectPath);

    // CRITICAL FIX: Use the original exchange timestamp directly, not reconstructed from tranche
    // The tranche object should preserve the original exchange timestamp
    const timestamp = tranche.originalTimestamp ||
      new Date(`${tranche.date}T${tranche.timeString.split('-')[0].slice(0,2)}:${tranche.timeString.split('-')[0].slice(2)}:00.000Z`).getTime();

    // Normalize paths before comparison to avoid false mismatches (trailing
    // slashes, symlinks, different path resolutions). samePath() resolves through
    // symlinks too, which path.resolve() alone does not — and P2 puts a symlink
    // on exactly this path when .specstory/history moves to the data root.
    if (samePath(targetProject, this.config.projectPath)) {
      // Local project - use generateLSLFilename with same target/source
      const filename = generateLSLFilename(timestamp, currentProjectName, targetProject, targetProject);
      return lslWritePath(repoHistoryDir(targetProject), filename);
    } else {
      // Redirected to coding project - use generateLSLFilename with different target/source
      const filename = generateLSLFilename(timestamp, currentProjectName, targetProject, this.config.projectPath);
      return lslWritePath(repoHistoryDir(targetProject), filename);
    }
  }

  /**
   * Get the active (current) session file path, splitting into a new part file
   * if the current one exceeds the configured max size.
   * Returns the path to the file that should be appended to.
   *
   * NOTE 2026-05-27: an earlier "rotation-fix" attempt added an
   * `intendedWriteSize` parameter so the picker could advance to the next
   * part BEFORE an append would push a file over the limit. That fix
   * created a runaway-file regression — `_removeExistingPromptSetBlock`
   * was not updated to scrub the new (advanced) target part, so each ETM
   * tick that re-flushed a growing prompt-set deposited copies into
   * successive part files. The fix has been reverted; the rotation-vs-
   * removal coupling needs a co-designed solution. See follow-up todo.
   * The `intendedWriteSize` parameter is preserved in the signature but
   * is currently ignored — callers can pass it harmlessly.
   */
  // eslint-disable-next-line no-unused-vars
  getActiveSessionFilePath(targetProject, tranche, _intendedWriteSize = 0) {
    const baseFile = this.getSessionFilePath(targetProject, tranche);

    // Read max file size from config (default 200KB)
    const maxSizeKB = this.config?.liveLogging?.max_lsl_file_size_kb
      || this.liveLoggingConfig?.max_lsl_file_size_kb
      || 200;
    const maxSizeBytes = maxSizeKB * 1024;

    // If base file doesn't exist or is under the limit, use it
    if (!fs.existsSync(baseFile)) return baseFile;
    const baseStats = fs.statSync(baseFile);
    if (baseStats.size < maxSizeBytes) return baseFile;

    // Base file is too large — find the highest existing part number
    const dir = path.dirname(baseFile);
    const baseName = path.basename(baseFile, LSL_EXTENSION);

    const currentProjectName = path.basename(this.config.projectPath);
    const isRedirected = !samePath(targetProject, this.config.projectPath);
    const timestamp = tranche.originalTimestamp ||
      new Date(`${tranche.date}T${tranche.timeString.split('-')[0].slice(0,2)}:${tranche.timeString.split('-')[0].slice(2)}:00.000Z`).getTime();

    // Try increasing part numbers until we find one that doesn't exist or is under limit
    let partNumber = 1;
    while (true) {
      const partFilename = generateLSLFilename(
        timestamp, currentProjectName, targetProject,
        isRedirected ? this.config.projectPath : targetProject,
        { partNumber }
      );
      const partFile = path.join(dir, partFilename);

      if (!fs.existsSync(partFile)) {
        this.debug(`📂 Splitting LSL file: starting part ${partNumber} (${path.basename(baseFile)} exceeded ${maxSizeKB}KB)`);
        return partFile;
      }

      const partStats = fs.statSync(partFile);
      if (partStats.size < maxSizeBytes) {
        return partFile; // This part still has room
      }

      partNumber++;

      // Safety: don't create more than 99 parts per hour window
      if (partNumber > 99) {
        this.debug(`⚠️ LSL split limit reached (99 parts), appending to last part`);
        return partFile;
      }
    }
  }

  /**
   * Check if new session boundary crossed
   */
  isNewSessionBoundary(currentTranche, lastTranche) {
    return !lastTranche || 
           currentTranche.timeString !== lastTranche.timeString ||
           currentTranche.date !== lastTranche.date;
  }

  /**
   * Create session file with initial content (no longer creates empty files)
   */
  /**
   * Deterministic spine id for a tranche file.
   *
   * Derived from the basename rather than read back out of the file, so an
   * append never has to parse what it is appending to, and a re-flush of the
   * same prompt set reproduces byte-identical entries (removePromptSet +
   * re-append is then a true no-op rather than an id churn).
   */
  trancheSpineId(sessionFile) {
    return piEntryId(`${path.basename(sessionFile)}:spine`);
  }

  /**
   * Build the JSONL header lines for a new tranche file: pi `session` header,
   * `session_info` title, and the `lsl.tranche` spine that every prompt set
   * parents off.
   */
  buildTrancheHeaderJsonl({ sessionFile, tranche, targetProject, isRedirected,
                            currentProjectName, agentDisplayName, sessionTimestamp }) {
    const base = path.basename(sessionFile);
    const iso = sessionTimestamp.toISOString();
    const partMatch = base.match(/-(\d+)_[^_.]+/);

    // Chain this part to its predecessor so rotation is navigable. Markdown
    // had no way to express this at all: a `-N_` part was an orphan fragment
    // that could not even be parsed on its own.
    const partNumber = partMatch ? Number(partMatch[1]) : null;
    let parentSession = null;
    if (partNumber && partNumber > 1) {
      const prev = base.replace(/-(\d+)_/, `-${partNumber - 1}_`);
      if (fs.existsSync(path.join(path.dirname(sessionFile), prev))) parentSession = prev;
    }

    const header = piSessionHeader({
      id: uuidFrom(base), timestamp: iso, cwd: targetProject,
      ...(parentSession ? { parentSession } : {}),
    });

    const meta = {
      timeWindow: tranche.timeString,
      date: tranche.date,
      part: partNumber,
      agent: agentDisplayName,
      focus: isRedirected ? `Coding activities from ${currentProjectName}` : 'Live session logging',
      redirected: isRedirected,
      fromProject: isRedirected ? currentProjectName : null,
      sourceProject: isRedirected ? this.config.projectPath : null,
      generated: iso,
    };

    // Force the ids to the deterministic pair so trancheSpineId() matches.
    const spineId = this.trancheSpineId(sessionFile);
    const infoId = piEntryId(`${base}:info`);
    let idx = 0;
    const fixedGen = () => (idx++ === 0 ? infoId : spineId);
    const { entries } = buildTrancheEntries(meta, fixedGen, iso);

    return piSerialize([header, ...entries]);
  }

  async createSessionFileWithContent(targetProject, tranche, initialContent, explicitFilePath = null) {
    const sessionFile = explicitFilePath || this.getSessionFilePath(targetProject, tranche);
    
    try {
      // Ensure directory exists
      const sessionDir = path.dirname(sessionFile);
      if (!fs.existsSync(sessionDir)) {
        fs.mkdirSync(sessionDir, { recursive: true });
        console.log(`📁 Created directory: ${sessionDir}`);
      }

      // Create session file with actual content (not empty)
      if (!fs.existsSync(sessionFile)) {
      const currentProjectName = path.basename(this.config.projectPath);
      const isRedirected = targetProject !== this.config.projectPath;

      // CRITICAL FIX: Use session's actual timestamp from tranche, NOT current time!
      // This preserves historical accuracy when regenerating files
      const sessionTimestamp = new Date(tranche.originalTimestamp);
      const currentTime = new Date();

      // IMMUTABILITY PROTECTION: Warn if regenerating historical files
      const timeDiffHours = (currentTime - sessionTimestamp) / (1000 * 60 * 60);
      if (timeDiffHours > 1) {
        console.warn(`⚠️  REGENERATING HISTORICAL FILE: ${path.basename(sessionFile)}`);
        console.warn(`   Session time: ${sessionTimestamp.toISOString()}`);
        console.warn(`   Current time: ${currentTime.toISOString()}`);
        console.warn(`   Age: ${timeDiffHours.toFixed(1)} hours old`);
        console.warn(`   This should ONLY happen during intentional reprocessing!`);
        this.logHealthError(`Regenerated historical file: ${path.basename(sessionFile)} (${timeDiffHours.toFixed(1)}h old)`);
      }

      // Per D-11: Agent identity captured in LSL file header/metadata, not filename
      const agentDisplayName = this.agentType === 'pi' ? 'Pi' :
        this.agentType === 'copilot' ? 'GitHub Copilot' :
        this.agentType === 'opencode' ? 'OpenCode' : 'Claude Code';

      // pi session header + `session_info` + the `lsl.tranche` spine, replacing
      // the markdown `# WORK SESSION` block. Every field the markdown header
      // carried survives in the spine's `data`, where it is machine-readable
      // instead of needing a regex to get back out.
      const sessionHeader = this.buildTrancheHeaderJsonl({
        sessionFile, tranche, targetProject, isRedirected,
        currentProjectName, agentDisplayName, sessionTimestamp,
      });

        // TRACING: Log file creation with timestamp details
        console.log(`📝 Creating LSL file: ${path.basename(sessionFile)}`);
        console.log(`   Session timestamp: ${sessionTimestamp.toISOString()}`);
        console.log(`   Tranche: ${tranche.timeString} (${tranche.date})`);
        console.log(`   Redirected: ${isRedirected}`);

        // Write header + initial content in one operation
        fs.writeFileSync(sessionFile, sessionHeader + initialContent);

        // CRITICAL FIX: Set file modification time to session time (not current time)
        // This preserves historical accuracy in the filesystem timestamps
        fs.utimesSync(sessionFile, sessionTimestamp, sessionTimestamp);

        // CRITICAL FIX: Verify file was actually created with correct timestamps
        if (fs.existsSync(sessionFile)) {
          const stats = fs.statSync(sessionFile);
          console.log(`✅ File created successfully: ${path.basename(sessionFile)}`);
          console.log(`   File mtime: ${stats.mtime.toISOString()}`);
          console.log(`   Content "Generated" field: ${sessionTimestamp.toISOString()}`);

          // Verify timestamps match
          const mtimeDiff = Math.abs(stats.mtime.getTime() - sessionTimestamp.getTime());
          if (mtimeDiff > 1000) {  // Allow 1 second tolerance
            console.warn(`⚠️  WARNING: File mtime doesn't match session timestamp!`);
            console.warn(`   Expected: ${sessionTimestamp.toISOString()}`);
            console.warn(`   Actual:   ${stats.mtime.toISOString()}`);
            console.warn(`   Diff:     ${mtimeDiff}ms`);
          }

          // Add to file manager for size monitoring and rotation
          this.fileManager.watchFile(sessionFile, {
            projectPath: targetProject,
            tranche: tranche,
            isRedirected: isRedirected,
            startTime: sessionTimestamp  // Use session time, not current time
          });

        } else {
          throw new Error(`Failed to create session file: ${sessionFile}`);
        }
      }

      return sessionFile;
      
    } catch (error) {
      console.error(`🚨 SESSION FILE CREATION FAILED: ${sessionFile}`);
      console.error(`Error: ${error.message}`);
      
      // Health monitor should detect this
      this.logHealthError(`Session file creation failed: ${sessionFile} - ${error.message}`);
      throw error;
    }
  }


  /**
   * Check if content is meaningful (not empty, not placeholder, not empty JSON)
   */
  hasMeaningfulContent(content) {
    if (!content) return false;

    // Handle string content
    if (typeof content === 'string') {
      const trimmed = content.trim();
      if (!trimmed) return false;
      if (trimmed === '(No user message)' || trimmed === '(No response)') return false;
      if (trimmed === '{}' || trimmed === '[]' || trimmed === '""' || trimmed === "''") return false; // Empty JSON objects/arrays/strings
      return true;
    }

    // Handle object content
    if (typeof content === 'object') {
      // Check if it's an empty object or array
      if (Array.isArray(content)) return content.length > 0;
      if (Object.keys(content).length === 0) return false;

      // Convert to string and check - avoid JSON.stringify issues
      const stringified = JSON.stringify(content);
      return stringified !== '{}' && stringified !== '[]' && stringified !== '""' && stringified.trim() !== '';
    }

    return false;
  }

  /**
   * Check if a message is an /sl command that should be filtered out
   * /sl commands are context restoration commands that don't add value to LSL files
   * @param {string} content - The message content to check
   * @returns {boolean} True if this is an /sl command to filter out
   */
  isSlCommand(content) {
    if (!content || typeof content !== 'string') return false;

    const trimmedContent = content.trim();

    // Check for simple /sl commands (with optional number and whitespace)
    const slPattern = /^\/sl\s*(\d+)?\s*$/i;
    if (slPattern.test(trimmedContent)) return true;

    // Check for XML-like format: <command-name>/sl</command-name>
    if (trimmedContent.includes('<command-name>/sl</command-name>')) return true;

    // Check for command-message format: <command-message>sl is running
    if (trimmedContent.includes('<command-message>sl is running')) return true;

    return false;
  }

  /**
   * Process user prompt set completion
   * @param {Array} completedSet - Array of exchanges in this prompt set
   * @param {string} targetProject - Project to write to
   * @param {Object} tranche - Time window object
   * @param {string} promptSetId - Optional prompt set ID for anchors (generated if not provided)
   * @returns {boolean} true if set was written, false if held back due to incomplete exchanges
   */
  /**
   * Remove any existing prompt-set block with the matching anchor from ALL part files
   * in the same tranche. Makes processUserPromptSetCompletion idempotent: re-flushing
   * the same prompt set replaces its block in place instead of appending a duplicate.
   *
   * Bug fix (2026-05-10): Without this, time-based / stale / long-running flushes that
   * fire repeatedly on the SAME prompt set (same first-exchange timestamp → same ps_id)
   * produced 12+ duplicate blocks in the same file, exceeding the 200KB splitter
   * threshold and creating a runaway part-file proliferation (52+ parts in one tranche).
   */
  async _removeExistingPromptSetBlock(targetProject, tranche, promptSetId) {
    try {
      const baseFile = this.getSessionFilePath(targetProject, tranche);
      const dir = path.dirname(baseFile);
      if (!fs.existsSync(dir)) return;

      // Tranche-agnostic search: ps_id is universally unique (millisecond
      // timestamp). If a block with this ps_id exists in ANY file in the
      // day's directory, it's a duplicate and must be removed regardless of
      // which tranche the file represents. This handles the case where
      // different flush paths derive different tranches for the same set
      // (some use first-exchange tranche, others use last-exchange tranche).
      const baseName = path.basename(baseFile);
      const datePrefix = baseName.slice(0, 10); // "YYYY-MM-DD"
      let dirEntries;
      try {
        dirEntries = fs.readdirSync(dir);
      } catch {
        return;
      }
      const candidates = dirEntries
        .filter(name => name.startsWith(datePrefix) && name.endsWith(LSL_EXTENSION))
        .map(name => path.join(dir, name));

      // JSONL replacement for the old regex block surgery.
      //
      // The markdown version cut from `<a name="ps_X"></a>` to the next anchor
      // — a byte-range guess that had to be re-derived on every format tweak,
      // and that could not see a block whose anchor rotation had split from its
      // heading. Because a prompt set is now a subtree rooted at its
      // `lsl.promptSet` entry, removal is a reachability filter instead: drop
      // that entry and everything transitively parented to it. Nothing outside
      // the set can be caught, and a set split across parts is handled by
      // running the same filter over every candidate file.
      for (const file of candidates) {
        if (!fs.existsSync(file)) continue;
        const content = fs.readFileSync(file, 'utf8');
        if (content.indexOf(promptSetId) < 0) continue; // cheap pre-check

        const { text, removed } = removePromptSet(content, promptSetId);
        if (removed > 0) {
          fs.writeFileSync(file, text);
          this.debug(`🗑️ Removed ${removed} entr(ies) for ${promptSetId} from ${path.basename(file)}`);
        }
      }
    } catch (error) {
      this.debug(`_removeExistingPromptSetBlock error (non-fatal): ${error.message}`);
    }
  }

  async processUserPromptSetCompletion(completedSet, targetProject, tranche, promptSetId = null) {
    if (completedSet.length === 0) return false;

    // Generate promptSetId if not provided (using first exchange timestamp as numeric milliseconds)
    if (!promptSetId) {
      const firstExchange = completedSet[0];
      const rawTimestamp = firstExchange.timestamp || Date.now();
      // Ensure timestamp is numeric milliseconds, not ISO string
      const timestamp = typeof rawTimestamp === 'number' ? rawTimestamp : new Date(rawTimestamp).getTime();
      promptSetId = `ps_${timestamp}`;
    }

    // REMOVED: isComplete check was broken because transcript doesn't reliably provide stop_reason
    // (only tool_use stop_reasons appear, not end_turn for text responses)
    // This method is only called when a NEW user prompt arrives, which means the previous
    // prompt set is definitionally complete. The "meaningful content" filter below handles
    // exchanges that haven't received responses yet.

    // Filter out exchanges with no meaningful content
    const meaningfulExchanges = completedSet.filter(exchange => {
      // Skip slash commands (like /sl)
      if (exchange.userMessage && this.isSlCommand(exchange.userMessage)) {
        return false;
      }

      // Skip warmup and goodbye messages (session lifecycle noise)
      const userMsg = (exchange.userMessage || '').trim().toLowerCase();
      if (userMsg === 'warmup') {
        this.debug('Filtering out warmup message');
        return false;
      }
      if (userMsg === 'goodbye' || userMsg === 'goodbye!' ||
          (exchange.userMessage || '').includes('<local-command-stdout>Goodbye!</local-command-stdout>')) {
        this.debug('Filtering out goodbye message');
        return false;
      }

      // Skip interrupted requests
      if (userMsg === '[request interrupted by user]') {
        this.debug('Filtering out interrupted request');
        return false;
      }

      // Skip exchanges with no user message and no response (empty entries)
      const hasUserMessage = this.hasMeaningfulContent(exchange.userMessage);
      const hasAssistantResponse = this.hasMeaningfulContent(exchange.claudeResponse) || this.hasMeaningfulContent(exchange.assistantResponse);
      const hasToolCalls = exchange.toolCalls && exchange.toolCalls.length > 0;

      // Keep exchange if it has at least one of: meaningful user message, assistant response, or tool calls
      return hasUserMessage || hasAssistantResponse || hasToolCalls;
    });
    
    // Only skip if literally no exchanges (should be rare)
    if (meaningfulExchanges.length === 0) {
      this.debug(`Skipping empty user prompt set - no meaningful exchanges`);
      return false;
    }

    // BUG FIX (2026-05-10): Idempotent prompt-set block + cross-process serialization.
    //
    // Phase 1 (in-process idempotency): before writing, remove any existing block with
    // the same ps_id from ALL part files in the day. This handles repeated flushes of
    // the same in-progress prompt set (time-based, stale, long-running) without
    // appending duplicate blocks.
    //
    // Phase 2 (cross-process serialization): wrap the helper + write in a per-day file
    // lock so multiple ETMs can never racing each other. The coordinator's
    // ensureEtmForActiveProjects can spawn a duplicate ETM during the heartbeat
    // warm-up grace; without this lock, both ETMs' read-modify-write cycles can
    // interleave and produce duplicate blocks that the in-process helper alone can't
    // prevent. Lock granularity is per-day-directory because the helper modifies
    // multiple files in that directory.
    const _baseFileForLock = this.getSessionFilePath(targetProject, tranche);
    const _lockDir = path.dirname(_baseFileForLock);
    try { fs.mkdirSync(_lockDir, { recursive: true }); } catch {}
    const _lockTarget = path.join(_lockDir, '.flush.lock');
    if (!fs.existsSync(_lockTarget)) {
      try { fs.writeFileSync(_lockTarget, ''); } catch {}
    }

    let _release;
    const writtenFiles = []; // basenames of all tranche files written, for stderr/git-track
    try {
      try {
        _release = await lockfile.lock(_lockTarget, {
          stale: 10_000,
          retries: { retries: 10, minTimeout: 50, maxTimeout: 500, factor: 1.5 }
        });
      } catch (lockErr) {
        // If we cannot acquire the lock after retries, fall through and write anyway.
        // The in-process helper still provides best-effort idempotency; the dedupe
        // maintenance script (scripts/lsl-dedupe.mjs) handles any residual duplicates.
        this.debug(`flush lock acquire failed (proceeding without lock): ${lockErr.message}`);
      }

      // PER-EXCHANGE TRANCHE ROUTING (2026-05-10)
      // ----------------------------------------
      // Group exchanges by their OWN timestamp's tranche, not the prompt set's
      // first-exchange tranche. A long-running session that crosses 08:30 → 11:15
      // will write 4 slices: into 08-09, 09-10, 10-11, 11-12 files — each carrying
      // the same ps_id (so `grep -l ps_X *.md | xargs cat` reconstructs the full
      // set). Time-based browsing ("what was I doing at 10:30?") works naturally
      // without scanning unrelated tranche files.
      //
      // The helper (_removeExistingPromptSetBlock) already searches the day's whole
      // directory for the ps_id anchor, so it cleans up stale slices in any tranche
      // before this round writes fresh ones.
      const exchangesByTranche = new Map();
      for (const exchange of meaningfulExchanges) {
        const exTranche = this.getCurrentTimetranche(exchange.timestamp);
        const key = `${exTranche.date}|${exTranche.timeString}`;
        if (!exchangesByTranche.has(key)) {
          exchangesByTranche.set(key, { tranche: exTranche, exchanges: [] });
        }
        exchangesByTranche.get(key).exchanges.push(exchange);
      }

      // Sort tranches chronologically (oldest first)
      const sortedSlices = [...exchangesByTranche.values()].sort((a, b) => {
        const ka = `${a.tranche.date}${a.tranche.timeString}`;
        const kb = `${b.tranche.date}${b.tranche.timeString}`;
        return ka.localeCompare(kb);
      });
      const totalSlices = sortedSlices.length;
      const setStartTime = new Date(meaningfulExchanges[0].timestamp || Date.now());
      const setEndTime = new Date(meaningfulExchanges[meaningfulExchanges.length - 1].timestamp || Date.now());
      const setDuration = setEndTime.getTime() - setStartTime.getTime();
      const setToolCallCount = meaningfulExchanges.reduce((sum, ex) => sum + (ex.toolCalls?.length || 0), 0);

      // Phase 1: remove any existing ps_id blocks from the day (helper is day-wide)
      await this._removeExistingPromptSetBlock(targetProject, tranche, promptSetId);

      // Phase 2: write one slice per tranche
      for (let sliceIdx = 0; sliceIdx < totalSlices; sliceIdx++) {
        const { tranche: sliceTranche, exchanges: sliceExchanges } = sortedSlices[sliceIdx];

        // Build the slice block. Use the SAME ps_id anchor across slices so they're
        // discoverable as parts of the same prompt set (grep -l).
        const sliceFirst = sliceExchanges[0];
        const sliceLast = sliceExchanges[sliceExchanges.length - 1];
        const sliceStart = new Date(sliceFirst.timestamp || Date.now());
        const sliceEnd = new Date(sliceLast.timestamp || Date.now());
        const sliceDuration = sliceEnd.getTime() - sliceStart.getTime();
        const sliceToolCalls = sliceExchanges.reduce((sum, ex) => sum + (ex.toolCalls?.length || 0), 0);

        // Build the prompt-set subtree as pi entries. Everything the markdown
        // block encoded is preserved: the `<a name>` anchor and `## Prompt Set`
        // heading become the `lsl.promptSet` custom entry (whose promptSetId is
        // what removePromptSet keys on), and the slice bookkeeping becomes
        // fields on it rather than a `**Set Total:**` sentence telling you to
        // run grep.
        //
        // Ids are seeded per (file, promptSetId), so re-flushing a set after
        // removePromptSet reproduces byte-identical entries instead of churning
        // ids on every ETM tick.
        const sliceIsRedirected = targetProject !== this.config.projectPath;
        const blocks = exchangesToBlocks(sliceExchanges, {
          formatTime: (ts) => formatTimestamp(ts).lslFormat,
        });

        // SECURITY: redaction moves from "before markdown interpolation" to
        // "before JSON serialization" — same coverage, and JSON escaping also
        // removes the old hazard of tool output containing ``` and breaking
        // out of its fence.
        for (const b of blocks) {
          if (b.userText) b.userText = await redactSecrets(b.userText);
          if (b.assistantText) b.assistantText = await redactSecrets(b.assistantText);
          if (b.output) b.output = await redactSecrets(b.output);
          if (b.input != null) {
            const asText = typeof b.input === 'string' ? b.input : JSON.stringify(b.input);
            const clean = await redactSecrets(asText);
            try { b.input = JSON.parse(clean); } catch { b.input = { _raw: clean }; }
          }
        }

        // The file is picked BEFORE the entries are built (unlike the markdown
        // path, which built content first) because the spine id is derived from
        // the filename. Rotation semantics are unchanged: same size test, same
        // part advance, still no intendedWriteSize (see the note on
        // getActiveSessionFilePath).
        const sessionFile = this.getActiveSessionFilePath(targetProject, sliceTranche);

        const psEntries = buildPromptSetEntries({
          promptSetId,
          blocks,
          spineId: this.trancheSpineId(sessionFile),
          idGen: makeIdGen(`${path.basename(sessionFile)}:${promptSetId}`),
          fallbackIso: sliceStart.toISOString(),
          meta: {
            time: sliceStart.toISOString(),
            durationMs: sliceDuration,
            toolCalls: sliceToolCalls,
            agent: this.agentType || 'unknown',
            redirected: sliceIsRedirected,
            ...(totalSlices > 1 ? {
              sliceIdx: sliceIdx + 1,
              totalSlices,
              sliceWindow: sliceTranche.timeString,
              setExchanges: meaningfulExchanges.length,
              setToolCalls: setToolCallCount,
              setDurationMs: setDuration,
            } : {}),
          },
        });
        const sessionContent = piSerialize(psEntries);

        // NOTE: the size-aware rotation attempt (passing sessionContent.length
        // as intendedWriteSize) was reverted 2026-05-27 — it caused a
        // runaway-file regression because _removeExistingPromptSetBlock did
        // not know about the new (advanced) target part. Falling back to
        // the original pre-write size check, which can produce oversized
        // single-slice parts but does NOT explode file counts on re-flushes.
        if (!fs.existsSync(sessionFile)) {
          await this.createSessionFileWithContent(targetProject, sliceTranche, sessionContent, sessionFile);
        } else {
          const rotationCheck = await this.fileManager.checkFileRotation(sessionFile);
          if (rotationCheck.needsRotation) {
            this.debug(`File rotated: ${path.basename(sessionFile)} (${this.fileManager.formatBytes(rotationCheck.currentSize)})`);
            // PRE-EXISTING DATA-LOSS PATH (not introduced by the pi-format
            // change, and deliberately not fixed here — rotation policy is out
            // of scope): createSessionFileWithContent() writes only when the
            // target does NOT exist, and we are inside the `else` of an
            // existence check, so this call writes nothing and the slice is
            // dropped. Passing sessionFile explicitly keeps that outcome
            // identical while ensuring that IF it ever does write, the entries
            // land in the same file whose spine id they were built against.
            await this.createSessionFileWithContent(targetProject, sliceTranche, sessionContent, sessionFile);
          } else {
            try {
              fs.appendFileSync(sessionFile, sessionContent);
              this.debug(`📝 Appended slice ${sliceIdx + 1}/${totalSlices} (${sliceExchanges.length} exch, ${Math.round(sessionContent.length/1024)}KB) to ${path.basename(sessionFile)}`);
            } catch (error) {
              this.logHealthError(`Failed to append to session file: ${error.message}`);
            }
          }
        }
        writtenFiles.push(sessionFile);
      }
    } finally {
      if (_release) {
        try { await _release(); } catch (e) { this.debug(`flush lock release failed: ${e.message}`); }
      }
    }

    const writtenBasenames = writtenFiles.map(f => path.basename(f)).join(', ');
    process.stderr.write(`[LSL] Completed user prompt set: ${meaningfulExchanges.length}/${completedSet.length} exchanges → ${writtenBasenames}\n`);

    // Git auto-track: stage LSL files in the project's learning checkout
    // Fire-and-forget: don't block the monitor on git operations
    if (samePath(targetProject, this.config.projectPath)) {
      for (const sessionFile of writtenFiles) {
        // .coding/history/ (T9) or the legacy spelling (a repo not relaunched since T3).
        if (!/[\\/](?:\.coding|\.specstory)[\\/](?:history|logs)[\\/]/.test(sessionFile)) continue;
        try {
          const { exec } = await import('child_process');
          // LSL files live in a NESTED git repo (the learning checkout <repo>/.coding/) and are
          // gitignored in the MAIN repo — so `git add` from the project root is
          // rejected ("paths are ignored by .gitignore"). Run git from the file's
          // own directory so git resolves to the nearest enclosing repo (the
          // nested history repo), and pass -f to defeat any inner ignore rule.
          //
          // ...but ONLY when that nearest repo is not the project itself. With
          // no nested repo (a skipped learning repo: <project>/.coding/ is
          // untracked) the nearest repo IS the outer project, and `-f` would
          // force a verbatim transcript into its index past the ignore rule
          // that exists to keep it out.
          const fileDir = path.dirname(sessionFile);
          exec('git rev-parse --show-toplevel', { cwd: fileDir, timeout: 5000 }, (topErr, top) => {
            if (topErr) { this.debug(`git auto-track: no repo for ${fileDir}`); return; }
            if (samePath(String(top).trim(), targetProject)) {
              this.debug(`git auto-track: ${path.basename(sessionFile)} has no learning repo — not staged`);
              return;
            }
            exec(`git add -f "${path.basename(sessionFile)}"`, { cwd: fileDir, timeout: 5000 }, (err) => {
              if (err) this.debug(`git add failed for ${path.basename(sessionFile)}: ${err.message}`);
              else this.debug(`git add OK: ${path.basename(sessionFile)}`);
            });
          });
        } catch (e) {
          this.debug(`git auto-track error: ${e.message}`);
        }
      }
    }

    // Fire observation for the COMPLETED prompt set — the LLM sees ALL exchanges
    // (user prompt + every tool call + every assistant response) in one shot.
    this._firePromptSetObservation(meaningfulExchanges);

    // CRITICAL: Update lastProcessedUuid ONLY when prompt set is successfully written
    // This ensures incomplete exchanges are re-processed on subsequent cycles until
    // they have full content (assistant response + tool calls)
    // FIX: Use lastMessageUuid (actual last message) instead of id (user prompt)
    // This prevents re-processing of already-handled assistant/tool_result messages
    const writtenLastExchange = completedSet[completedSet.length - 1];
    const lastUuid = writtenLastExchange?.lastMessageUuid || writtenLastExchange?.id;
    if (lastUuid) {
      this.lastProcessedUuid = lastUuid;
      this.saveLastProcessedUuid();
      this.debug(`✅ Updated lastProcessedUuid to ${lastUuid} after successful write`);
    }

    return true;  // Successfully written
  }

              /**
   * Fast built-in semantic analysis for routing decisions (not MCP server)
   */
  analyzeForRouting(exchange, toolCall, result) {
    const toolInput = JSON.stringify(toolCall.input || {});
    const resultContent = JSON.stringify(result?.content || '');
    // Handle both undefined and empty string cases
    const userMessage = (exchange.userMessage && exchange.userMessage.trim()) || 
                       (exchange.humanMessage && exchange.humanMessage.trim()) || 
                       '(Initiated automatically)';
    
    // Check for coding-related file paths and operations
    const codingPaths = [
      codingRoot.toLowerCase() + '/',
      'coding/scripts/',
      'coding/bin/',
      'coding/src/',
      'coding/.specstory/',
      'coding/.coding/',
      'coding/integrations/'
    ];
    
    const combinedText = (toolInput + resultContent + userMessage).toLowerCase();
    const isCoding = codingPaths.some(path => combinedText.includes(path));
    
    // Determine activity category (agent-agnostic; names may be capitalized
    // (Claude) or lowercase (opencode) or vary by agent).
    let category = 'general';
    const tName = String(toolCall.name || '').toLowerCase();
    if (MODIFY_TOOL_NAMES.has(tName)) {
      category = 'file_modification';
    } else if (tName === 'read' || tName === 'glob') {
      category = 'file_read';
    } else if (tName === 'bash') {
      category = 'command_execution';
    } else if (tName === 'grep') {
      category = 'search_operation';
    }
    
    return `${isCoding ? '🔧 Coding-related' : '📋 General'} ${category} - routing: ${isCoding ? 'coding project' : 'local project'}`;
  }

  /**
   * Process exchanges with enhanced user prompt detection
   */
  async processExchanges(exchanges) {
    if (!exchanges || exchanges.length === 0) return;

    this.debug(`Processing ${exchanges.length} exchanges`);
    let userPromptCount = 0;
    let nonUserPromptCount = 0;

    for (const exchange of exchanges) {
      // CRITICAL FIX: Use exchange timestamp for proper time tranche calculation
      const currentTranche = this.getCurrentTimetranche(exchange.timestamp); // Use exchange timestamp
      this.debug(`Tranche: ${currentTranche.timeString} for exchange at ${new Date(exchange.timestamp).toISOString()}`);
      
      // Observations now fire at prompt-set level in processUserPromptSetCompletion,
      // not per-exchange. This ensures the LLM sees ALL tool calls, edits, and outcomes
      // before generating the summary — not just the first exchange.

      if (exchange.isUserPrompt) {
        userPromptCount++;
        const userMessageText = typeof exchange.userMessage === 'string' ? exchange.userMessage : JSON.stringify(exchange.userMessage);
        console.log(`🔵 USER PROMPT ${userPromptCount}: ${userMessageText?.substring(0, 100)}...`);
        // New user prompt detected

        // CRITICAL FIX: Check if this is the SAME exchange we're already holding
        // (re-processed with updated content like tool calls)
        const isSameExchangeReprocessed = this.currentUserPromptSet.length > 0 &&
          this.currentUserPromptSet[0].id === exchange.id;

        if (isSameExchangeReprocessed) {
          // Same exchange re-processed with more content - UPDATE the exchange in the set
          // This allows tool calls to be added to an initially incomplete exchange
          this.debug(`🔄 Updating exchange ${exchange.id} in current prompt set (toolCalls: ${exchange.toolCalls?.length || 0})`);
          this.currentUserPromptSet[0] = exchange;
          // Don't complete or start new - just update and continue
        } else {
          // Different exchange - proceed with normal completion logic

          // Check if we crossed session boundary
          if (this.isNewSessionBoundary(currentTranche, this.lastTranche)) {

            // Complete previous user prompt set if exists
            if (this.currentUserPromptSet.length > 0) {
              const targetProject = await this.determineTargetProject(this.currentUserPromptSet);
              if (targetProject !== null) {
                // FIX: Use tranche from the FIRST exchange in the set being written
                const setTranche = this.getCurrentTimetranche(this.currentUserPromptSet[0].timestamp);
                const wasWritten = await this.processUserPromptSetCompletion(this.currentUserPromptSet, targetProject, setTranche);
                // Only clear if successfully written, otherwise keep accumulating
                if (wasWritten) {
                  this.currentUserPromptSet = [];
                }
              } else {
                // Not coding-related — skip LSL writing but still fire observation
                this._firePromptSetObservation(this.currentUserPromptSet);
                this.currentUserPromptSet = [];
              }
            }

            // NO LONGER CREATE EMPTY FILES AT SESSION BOUNDARIES
            // Files are only created when processUserPromptSetCompletion has content to write
            this.lastTranche = currentTranche;
            this.debug('🕒 Session boundary crossed, but not creating empty files');

          } else {
            // Same session - complete current user prompt set
            if (this.currentUserPromptSet.length > 0) {
              const targetProject = await this.determineTargetProject(this.currentUserPromptSet);
              if (targetProject !== null) {
                // FIX: Use tranche from the FIRST exchange in the set being written
                const setTranche = this.getCurrentTimetranche(this.currentUserPromptSet[0].timestamp);
                const wasWritten = await this.processUserPromptSetCompletion(this.currentUserPromptSet, targetProject, setTranche);
                // Only clear if successfully written
                if (wasWritten) {
                  this.currentUserPromptSet = [];
                }
              } else {
                // Not coding-related — skip LSL writing but still fire observation
                // Observations are about learning, not about LSL file routing
                this._firePromptSetObservation(this.currentUserPromptSet);
                this.currentUserPromptSet = [];
              }

              // Note: Redirect detection now handled by conversation-based analysis in status line
            }
          }

          // Start new user prompt set
          this.currentUserPromptSet = [exchange];
          this.lastUserPromptTime = exchange.timestamp;
        }
        
      } else {
        nonUserPromptCount++;
        // Add to current user prompt set
        if (this.currentUserPromptSet.length > 0) {
          this.currentUserPromptSet.push(exchange);
        } else if (exchange.isContinuation) {
          // FIX: Start a new prompt set for continuation exchanges
          // This handles the case where previous prompt set was written at hour boundary
          // but subsequent tool calls/responses need to be captured
          this.currentUserPromptSet = [exchange];
          this.debug(`📎 Started prompt set with continuation exchange`);
        }
      }

      // REMOVED: Don't update lastProcessedUuid here - it causes incomplete exchanges
      // to be skipped on subsequent cycles. lastProcessedUuid is now updated in
      // processUserPromptSetCompletion when the prompt set is successfully written.
      // this.lastProcessedUuid = exchange.id;  // DISABLED
      this.exchangeCount++;
    }

    // No per-exchange observation flush needed — observations fire at prompt-set level

    // REMOVED: Save moved to processUserPromptSetCompletion
    // this.saveLastProcessedUuid();  // DISABLED

    console.log(`📊 EXCHANGE SUMMARY: ${userPromptCount} user prompts, ${nonUserPromptCount} non-user prompts (total: ${exchanges.length})`);

    // Time-based flush: if the prompt set has been accumulating for too long without
    // a user prompt (e.g., OpenCode stops persisting user messages after session grows),
    // flush it anyway so observations don't stop. This handles the case where user messages
    // are missing from the DB but the conversation is still active.
    if (this.currentUserPromptSet.length > 0) {
      const oldestExchange = this.currentUserPromptSet[0];
      const ageMs = Date.now() - (oldestExchange.timestamp ? new Date(oldestExchange.timestamp).getTime() : Date.now());
      const FLUSH_THRESHOLD_MS = 3 * 60 * 1000; // 3 minutes — flush if held for 3+ min
      
      if (ageMs > FLUSH_THRESHOLD_MS && this.currentUserPromptSet.length >= 1) {
        console.log(`⏰ Time-based flush: prompt set held for ${Math.round(ageMs / 1000)}s with ${this.currentUserPromptSet.length} exchanges — flushing (no user prompt detected)`);
        
        // Fire observation for the accumulated exchanges
        this._firePromptSetObservation(this.currentUserPromptSet);
        
        // Also write to LSL if possible
        try {
          const targetProject = await this.determineTargetProject(this.currentUserPromptSet);
          if (targetProject !== null) {
            const setTranche = this.getCurrentTimetranche(this.currentUserPromptSet[0].timestamp);
            await this.processUserPromptSetCompletion(this.currentUserPromptSet, targetProject, setTranche);
          }
        } catch (err) {
          this.debug(`Time-based flush LSL write failed (non-critical): ${err.message}`);
        }
        
        // Update lastProcessedUuid so next cycle doesn't re-read the same messages.
        // Prefer lastMessageUuid over id — see overnight-audit comment elsewhere.
        const lastExchange = this.currentUserPromptSet[this.currentUserPromptSet.length - 1];
        const flushedUuid = lastExchange?.lastMessageUuid || lastExchange?.id;
        if (flushedUuid) {
          this.lastProcessedUuid = flushedUuid;
          this.saveLastProcessedUuid();
          this.debug(`📌 Updated lastProcessedUuid to ${flushedUuid} after time-based flush`);
        }

        this.currentUserPromptSet = [];
      } else {
        this.debug(`⏳ Holding ${this.currentUserPromptSet.length} exchanges in prompt set (age: ${Math.round(ageMs / 1000)}s) - waiting for user prompt or flush threshold`);
      }
    }
  }

  // Removed redirect file methods - status line now uses conversation-based detection

  /**
   * Check if transcript has new content
   */
  hasNewContent() {
    if (!this.transcriptPath) return false;

    // OpenCode: poll message count instead of file size
    if (this.isOpenCodePath(this.transcriptPath)) {
      try {
        const sessionId = this.getOpenCodeSessionId(this.transcriptPath);
        const msgCount = this.getOpenCodeMessageCount(sessionId);
        const hasNew = msgCount !== this.lastFileSize; // Reuse lastFileSize to store message count
        this.lastFileSize = msgCount;
        if (hasNew) {
          this.lastActivityTime = Date.now();
          // Only record REAL activity after the baseline poll — the first poll
          // always "changes" from the seeded baseline and must not read as active
          // (otherwise a resumed-but-idle session would falsely promote to 🟢).
          if (this._contentBaselined) this.lastContentActivityTs = Date.now();
        }
        this._contentBaselined = true;
        return hasNew;
      } catch {
        return false;
      }
    }

    try {
      const stats = fs.statSync(this.transcriptPath);
      const hasNew = stats.size !== this.lastFileSize;
      this.lastFileSize = stats.size;

      // Update activity time when we see new content.
      //
      // NOTE: lastContentActivityTs is deliberately NOT set here. File size is a
      // poor proxy for conversation content — an idle Claude session keeps
      // rewriting timestamp-less trailing metadata (last-prompt / ai-title / mode
      // / permission-mode), which grows the file without anyone typing. The
      // content clock is stamped where exchanges are actually parsed (see the
      // processExchanges call sites), which metadata records never reach.
      // The OpenCode branch above is different and DOES stamp it: there the
      // signal is a message COUNT, which only advances on real messages.
      if (hasNew) {
        this.lastActivityTime = Date.now();
      }
      this._contentBaselined = true;

      return hasNew;
    } catch (error) {
      return false;
    }
  }

  /**
   * Start monitoring
   */
  async start() {
    if (!this.transcriptPath) {
      console.log('⚠️  No current transcript file found yet - will wait for Claude session to start.');
      console.log('   Monitor will pick up transcript automatically once Claude Code is running.');
    }

    // CRITICAL: Check for existing instances and register this service
    const projectPath = this.config.projectPath;
    const serviceName = 'enhanced-transcript-monitor';

    // Initialize PSM if not already done
    if (!this.processStateManager.initialized) {
      console.log('[PSM] Initializing...');
      await this.processStateManager.initialize();
      console.log('[PSM] Initialized');
    }

    // Clean up dead PIDs before checking for duplicates
    // This prevents stale registry entries from blocking new registrations
    console.log('[PSM] Cleaning up dead processes...');
    const cleanupStats = await this.processStateManager.cleanupDeadProcesses();
    if (cleanupStats.total > 0) {
      console.log(`🧹 Cleaned up ${cleanupStats.total} dead process(es) from registry`);
    }

    // Check if another instance is already running for this project.
    const existingService = await this.processStateManager.getService(serviceName, 'per-project', { projectPath });
    if (existingService && this.processStateManager.isProcessAlive(existingService.pid)) {
      // ROOT-CAUSE FIX: "PID alive" is NOT "healthy". A wedged ETM stays alive
      // and, under the old PID-only check, held this lock while writing zero
      // observations — every restart saw it and exited. Probe the holder's
      // published heartbeat for BOTH wedge modes (policy in singleton-reclaim.mjs):
      //   • WEDGED POLL LOOP — heartbeat stale beyond RECLAIM_STALE_MS (25→28 June).
      //   • HEARTBEATING-BUT-NOT-WRITING — holder beats fresh but self-reports
      //     status:'stalled' (no obs for >5min despite an active transcript). This
      //     is the failure that silenced the stream while the lock looked healthy.
      // Reclaim on either; otherwise defer (a real duplicate, or unprovable).
      const RECLAIM_STALE_MS = 3 * 60 * 1000;   // > the ETM poll/heartbeat cadence with comfortable margin
      const probe = await this._probeHolderLiveness(existingService.pid, RECLAIM_STALE_MS);
      const { reclaim, reason } = decideReclaim(probe, RECLAIM_STALE_MS);
      if (reclaim) {
        const detail = reason === 'stall-detect'
          ? `is heartbeating but STALLED (no observation written for >${STALL_DETECT_INTERVAL_MS / 60000}min despite an active transcript) — STALL-DETECT`
          : `is alive but its heartbeat is stale (${Math.round(probe.staleMs / 1000)}s > ${RECLAIM_STALE_MS / 1000}s) — WEDGED`;
        console.error(`⚠️  Existing ${serviceName} (PID ${existingService.pid}) ${detail}. Reclaiming the singleton lock.`);
        try { process.kill(existingService.pid, 'SIGKILL'); } catch (e) { this.debug?.(`reclaim SIGKILL of ${existingService.pid} failed: ${e.message}`); }
        // Fall through to (re)register this instance as the live singleton.
      } else {
        // Holder is heartbeating fresh AND writing (real duplicate) OR we could
        // not prove a wedge (coordinator unreachable / no heartbeat entry) — in
        // the unprovable case defer conservatively rather than risk killing a
        // healthy instance.
        console.error(`❌ Another instance of ${serviceName} is already running for project ${path.basename(projectPath)}`);
        console.error(`   PID: ${existingService.pid}, Started: ${new Date(existingService.startTime).toISOString()}${probe.staleMs == null ? ' (heartbeat staleness unprovable — deferring)' : ` (heartbeat fresh: ${Math.round(probe.staleMs / 1000)}s, writing)`}`);
        console.error(`   This instance is redundant — exiting cleanly (0) so launchd does NOT relaunch it (no respawn storm).`);
        // Clean defer: a healthy holder already owns the singleton, so this
        // duplicate has nothing to do. Exit 0 (success) — with the plist's
        // KeepAlive:{SuccessfulExit:false}, launchd will NOT relaunch us. Exiting
        // non-zero here is what caused the 15s respawn storm (187 collisions/day).
        process.exit(0);
      }
    }

    // Register this service instance
    try {
      await this.processStateManager.registerService({
        name: serviceName,
        type: 'per-project',
        projectPath: projectPath,
        pid: process.pid,
        script: 'enhanced-transcript-monitor.js',
        metadata: {
          transcriptPath: this.transcriptPath,
          mode: this.config.mode
        }
      });
      this.serviceRegistered = true;
      console.log(`✅ Service registered (PID: ${process.pid})`);
    } catch (error) {
      console.error(`❌ Failed to register service: ${error.message}`);
      process.exit(1);
    }

    process.stderr.write(`[EnhancedTranscriptMonitor] Starting enhanced transcript monitor\n`);
    process.stderr.write(`[EnhancedTranscriptMonitor] Project: ${this.config.projectPath}\n`);
    process.stderr.write(`[EnhancedTranscriptMonitor] Primary transcript: ${this.transcriptPath ? path.basename(this.transcriptPath) : 'waiting for session...'}\n`);
    if (this.trackedTranscripts.size > 1) {
      process.stderr.write(`[EnhancedTranscriptMonitor] Multi-transcript mode: tracking ${this.trackedTranscripts.size} active transcripts\n`);
      for (const [tPath, tracker] of this.trackedTranscripts) {
        process.stderr.write(`[EnhancedTranscriptMonitor]   - ${path.basename(tPath)} (${tracker.agentType})\n`);
      }
    }
    process.stderr.write(`[EnhancedTranscriptMonitor] Check interval: ${this.config.checkInterval}ms\n`);
    const sessionDurationMins = Math.round(this.getSessionDurationMs() / 60000);
    console.log(`⏰ Session boundaries: Every ${sessionDurationMins} minutes`);

    // One-time startup: patch historical observations missing artifacts
    this._patchHistoricalArtifacts();

    // Create initial health file
    this.updateHealthFile();
    
    // Set up health file update interval (every 5 seconds)
    this.healthIntervalId = setInterval(() => {
      this.updateHealthFile();
    }, 5000);

    // Add transcript refresh counter for periodic updates
    let transcriptRefreshCounter = 0;
    const TRANSCRIPT_REFRESH_INTERVAL = 30; // Refresh transcript path every 30 cycles (60 seconds at 2s intervals)

    // Add classification finalization counter for periodic MD report generation
    let finalizationCounter = 0;
    const FINALIZATION_INTERVAL = 900; // Finalize every 900 cycles (30 minutes at 2s intervals)

    // Artifact patcher counter — patch "Artifacts: none" entries every 5 minutes
    let artifactPatchCounter = 0;
    const ARTIFACT_PATCH_INTERVAL = 150; // Every 150 cycles (5 minutes at 2s intervals)

    this.pollCount = 0;
    const ISPROCESSING_WATCHDOG_MS = 60_000; // force-reset if guard stuck >60s
    // STALL_DETECT_INTERVAL_MS is imported from singleton-reclaim.mjs so the
    // watchdog's [STALL-DETECT] log and the heartbeat self-report use one threshold.
    this.intervalId = setInterval(async () => {
      this.pollCount++;
      if (this.isProcessing) {
        const stuckMs = Date.now() - (this.isProcessingSince || 0);
        if (stuckMs > ISPROCESSING_WATCHDOG_MS) {
          process.stderr.write(`[POLL] isProcessing forced-reset after ${Math.round(stuckMs / 1000)}s (pollCount=${this.pollCount})\n`);
          this.isProcessing = false;
          this.isProcessingSince = 0;
        } else {
          return;
        }
      }

      // [STALL-DETECT] every ~60s: alert if no observation written for 5min while jsonl mtime is recent
      if (this._pollDebugCounter !== undefined && this._pollDebugCounter % 30 === 1) {
        const sinceLastObs = Date.now() - (this.lastObservationWriteAt || Date.now());
        const sinceLastDetect = Date.now() - this._lastStallDetectAt;
        if (sinceLastObs > STALL_DETECT_INTERVAL_MS && sinceLastDetect > STALL_DETECT_INTERVAL_MS) {
          let jsonlMtimeMs = 0;
          if (this.transcriptPath) {
            try { jsonlMtimeMs = fs.statSync(this.transcriptPath).mtimeMs; } catch (_) { /* ignore */ }
          }
          const jsonlAgeMs = jsonlMtimeMs ? Date.now() - jsonlMtimeMs : Infinity;
          if (jsonlAgeMs < STALL_DETECT_INTERVAL_MS) {
            process.stderr.write(`[STALL-DETECT] no obs in ${Math.round(sinceLastObs / 1000)}s, jsonl mtime ${Math.round(jsonlAgeMs / 1000)}s ago, pollCount=${this.pollCount}\n`);
            this._lastStallDetectAt = Date.now();
          }
        }
      }

      // Periodically re-apply recent artifact patches (fix b). The previous
      // no-arg call here was a dead no-op — _patchRecentObservationsWithArtifacts
      // returns early without modifiedFiles. The sweep re-drives the buffered
      // per-turn edit-sets so observations that landed after their immediate
      // patch (async enrichment / offline-retry race) still get backfilled.
      artifactPatchCounter++;
      if (artifactPatchCounter >= ARTIFACT_PATCH_INTERVAL) {
        artifactPatchCounter = 0;
        this._sweepRecentArtifactPatches();
      }

      // Periodically finalize classification logger to generate MD summary reports
      finalizationCounter++;
      if (finalizationCounter >= FINALIZATION_INTERVAL) {
        finalizationCounter = 0;
        if (this.classificationLogger) {
          console.log('📊 Generating classification summary reports...');
          this.classificationLogger.finalize();
        }
      }

      // Periodically refresh tracked transcripts to detect new/closed sessions
      transcriptRefreshCounter++;
      if (transcriptRefreshCounter >= TRANSCRIPT_REFRESH_INTERVAL) {
        transcriptRefreshCounter = 0;
        this._refreshTrackedTranscripts();

        // Also update primary transcript (for health file reporting)
        const newTranscriptPath = this.findCurrentTranscript();
        if (newTranscriptPath && newTranscriptPath !== this.transcriptPath) {
          this._switchPrimaryTranscript(newTranscriptPath);
          this.lastFileSize = 0;
          this.lastActivityTime = Date.now();
        }
      }

      // IDLE TIMEOUT CHECK: Auto-exit if no transcript activity for too long
      // This prevents orphaned monitors when Claude sessions are force-quit
      const idleTime = Date.now() - this.lastActivityTime;
      if (idleTime > this.idleTimeout) {
        // Before exiting, check if there's still an active session for this project.
        // Check both tmux (Claude CLI) and OpenCode sessions.
        let hasActiveSession = false;
        try {
          const { execSync } = await import('child_process');
          // Check tmux sessions (Claude CLI)
          try {
            const paneOutput = execSync('tmux list-panes -a -F "#{pane_current_path}" 2>/dev/null', { encoding: 'utf-8', timeout: 3000 });
            hasActiveSession = paneOutput.split('\n').some(p => p.trim() === this.config.projectPath);
          } catch { /* tmux not available */ }
          
           // Check OpenCode sessions — query the DB for recent messages
          if (!hasActiveSession && this.openCodeSessionId) {
            try {
              const dbPath = this.openCodeDbPath;
              if (fs.existsSync(dbPath)) {
                let latestMs = 0;
                try {
                  const Database = require('better-sqlite3');
                  const db = Database(dbPath, { readonly: true });
                  const row = db.prepare('SELECT MAX(p.time_created) as latest FROM part p JOIN message m ON p.message_id = m.id WHERE m.session_id = ?').get(this.openCodeSessionId);
                  db.close();
                  latestMs = row && row.latest ? Number(row.latest) : 0;
                } catch {
                  const escapedId = this.openCodeSessionId.replace(/'/g, "''");
                  const result = _execSync(`sqlite3 "${dbPath}" "SELECT MAX(p.time_created) FROM part p JOIN message m ON p.message_id = m.id WHERE m.session_id = '${escapedId}';"`, {
                    encoding: 'utf-8', timeout: 3000
                  }).trim();
                  latestMs = Number(result) || new Date(result).getTime() || 0;
                }
                if (latestMs > 0) {
                  const ageMs = Date.now() - latestMs;
                  if (ageMs < this.idleTimeout) {
                    hasActiveSession = true;
                    this.lastActivityTime = Date.now();
                    this.debug(`⏰ OpenCode session still active (last message ${Math.round(ageMs/1000)}s ago)`);
                  }
                }
              }
            } catch (e) { this.debug(`OpenCode session check failed: ${e.message}`); }
          }
        } catch { /* checks failed — proceed with exit */ }

        if (hasActiveSession) {
          // Reset activity time to prevent checking every cycle
          this.lastActivityTime = Date.now();
          this.debug('⏰ Idle timeout reached but active session detected — staying alive');
        } else {
          const idleMinutes = Math.round(idleTime / 60000);
          process.stderr.write(`[EnhancedTranscriptMonitor] ${new Date().toISOString()} Idle timeout reached: no transcript activity for ${idleMinutes} minutes. Auto-exiting.\n`);

          // Graceful idle shutdown WITHOUT stop marker — launchd should restart
          // this monitor when a new Claude session starts. Exit with the relaunch
          // sentinel (non-zero) so KeepAlive:{SuccessfulExit:false} brings us back
          // to catch a session resumed after the idle window. (A plain exit 0 would
          // be treated as "intentional stop" and leave the project unmonitored.)
          if (this.intervalId) clearInterval(this.intervalId);
          if (this.healthIntervalId) clearInterval(this.healthIntervalId);
          await this.stop({ setStopMarker: false, announceStop: false, reason: 'idle-timeout' });
          process.exit(ETM_EXIT_RELAUNCH);
        }
      }

      // Flush held prompt sets when they're stale or cross hour boundaries.
      // Without this, the last prompt set stays buffered indefinitely because
      // processExchanges only completes a set when the NEXT user prompt arrives.
      if (this.currentUserPromptSet.length > 0) {
        const currentTranche = this.getCurrentTimetranche();
        const setTranche = this.getCurrentTimetranche(this.currentUserPromptSet[0].timestamp);

        // Flush if: hour boundary crossed OR set has been held too long (> 10s)
        // OR set has been accumulating for > 5 minutes (long agent runs)
        const hourCrossed = currentTranche.timeString !== setTranche.timeString || currentTranche.date !== setTranche.date;
        const lastExchangeTs = this.currentUserPromptSet[this.currentUserPromptSet.length - 1].timestamp;
        const setAge = Date.now() - new Date(lastExchangeTs).getTime();
        const isStale = setAge > 10000; // 10 seconds without new exchanges in this set
        const firstExchangeTs = this.currentUserPromptSet[0].timestamp;
        const setDuration = Date.now() - new Date(firstExchangeTs).getTime();
        const isLongRunning = setDuration > 5 * 60 * 1000; // 5 minutes since first exchange

        if (hourCrossed || isStale || isLongRunning) {
          // Check agent-specific completion before flushing (unless hour boundary forces it)
          const completionState = this.isAssistantComplete(this.transcriptPath, this.agentType, this.currentUserPromptSet);
          const shouldFlush = hourCrossed || completionState.complete || isLongRunning;

          if (!shouldFlush) {
            this.debug(`⏳ Deferring held prompt set flush (${Math.round(setAge/1000)}s old): ${completionState.reason}`);
          } else {
            const reason = hourCrossed
              ? `hour boundary (${setTranche.timeString} → ${currentTranche.timeString})`
              : isLongRunning
                ? `long-running (${Math.round(setDuration/60000)}min, ${this.currentUserPromptSet.length} exchanges)`
                : `complete (${Math.round(setAge/1000)}s), ${completionState.reason}`;
            this.debug(`⏰ Flushing held prompt set: ${this.currentUserPromptSet.length} exchanges, reason: ${reason}`);
            const targetProject = await this.determineTargetProject(this.currentUserPromptSet);
            if (targetProject !== null) {
              const wasWritten = await this.processUserPromptSetCompletion(this.currentUserPromptSet, targetProject, setTranche);
              if (wasWritten) {
                this.currentUserPromptSet = [];
                this.lastTranche = currentTranche;
              }
            } else {
              // Not coding-related — skip LSL but still fire observation
              this._firePromptSetObservation(this.currentUserPromptSet);
              this.currentUserPromptSet = [];
              this.lastTranche = currentTranche;
            }
          }
        }
      }

      // POLL LOOP DEBUG - trace which branch we take
      const _ttSize = this.trackedTranscripts.size;
      const _psLen = this.currentUserPromptSet.length;
      if (this._pollDebugCounter === undefined) this._pollDebugCounter = 0;
      if (++this._pollDebugCounter % 30 === 1) { // every 60s (30 * 2s)
        console.error(`[POLL] trackedTranscripts=${_ttSize} promptSet=${_psLen} isProcessing=${this.isProcessing} transcript=${this.transcriptPath ? 'yes' : 'no'}`);
      }

      // Multi-transcript processing: check ALL tracked transcripts for new content
      if (this.trackedTranscripts.size > 1) {
        this.isProcessing = true;
        this.isProcessingSince = Date.now();
        try {
          await this._processAllTrackedTranscripts();
        } catch (error) {
          this.debug(`Error in multi-transcript loop: ${error.message}`);
          this.logHealthError(`Multi-transcript loop error: ${error.message}`);
        } finally {
          this.isProcessing = false;
          this.isProcessingSince = 0;
        }
      } else {
        // Single-transcript fallback (original behavior)
        // Time-based flush MUST run even when hasNewContent() returns false
        // (handles OpenCode user-message persistence gap — assistant-only accumulation)
        if (this.currentUserPromptSet.length > 0) {
          const oldestExchange = this.currentUserPromptSet[0];
          const ageMs = Date.now() - (oldestExchange.timestamp ? new Date(oldestExchange.timestamp).getTime() : Date.now());
          const FLUSH_THRESHOLD_MS = 3 * 60 * 1000; // 3 minutes
          if (ageMs > FLUSH_THRESHOLD_MS) {
            this.isProcessing = true;
            this.isProcessingSince = Date.now();
            try {
              this.debug(`⏰ Time-based flush (single-transcript): ${this.currentUserPromptSet.length} exchanges held for ${Math.round(ageMs / 1000)}s`);
              this._firePromptSetObservation(this.currentUserPromptSet);
              // Prefer lastMessageUuid over id — assistant messages can arrive after
              // the user-prompt UUID and would otherwise re-trigger this exchange.
              const lastExch = this.currentUserPromptSet[this.currentUserPromptSet.length - 1];
              const flushedUuid = lastExch?.lastMessageUuid || lastExch?.id;
              if (flushedUuid) {
                this.lastProcessedUuid = flushedUuid;
                this.saveLastProcessedUuid(this.lastProcessedUuid);
              }
              this.currentUserPromptSet = [];
            } catch (error) {
              this.debug(`Error in time-based flush: ${error.message}`);
            } finally {
              this.isProcessing = false;
              this.isProcessingSince = 0;
            }
          }
        }

        if (!this.hasNewContent()) return;

        this.isProcessing = true;
        this.isProcessingSince = Date.now();
        try {
          const exchanges = await this.getUnprocessedExchanges();
          // Real content-activity clock — see the note in hasNewContent() for why
          // this keys on parsed exchanges and not on the file-size test.
          if (exchanges.length > 0) this.lastContentActivityTs = Date.now();
          console.log(`[ObsDebug-single] ${exchanges.length} exchanges, promptSet=${this.currentUserPromptSet.length}, lastUuid=${this.lastProcessedUuid?.slice(-8) || 'none'}`);
          if (exchanges.length > 0) {
            await this.processExchanges(exchanges);
            console.log(`[ObsDebug-single] After processExchanges: promptSet=${this.currentUserPromptSet.length}`);
          }
        } catch (error) {
          this.debug(`Error in monitoring loop: ${error.message}`);
          this.logHealthError(`Monitoring loop error: ${error.message}`);
        } finally {
          this.isProcessing = false;
          this.isProcessingSince = 0;
        }
      }
    }, this.config.checkInterval);

    // Graceful shutdown
    const shutdown = async (signalName = 'unknown') => {
      console.log(`\n🛑 Stopping enhanced transcript monitor (${signalName})...`);
      
      // Complete any pending user prompt set
      if (this.currentUserPromptSet.length > 0) {
        const currentTranche = this.getCurrentTimetranche();
        const targetProject = await this.determineTargetProject(this.currentUserPromptSet);

        if (targetProject !== null) {
          // On shutdown, try to write even if incomplete (we're about to exit anyway)
          await this.processUserPromptSetCompletion(this.currentUserPromptSet, targetProject, currentTranche);
          // Note: We don't check return value since we're shutting down
        }
      }
      
      // Note: No longer need to clear redirect files

      // Finalize classification logger (generates summary MD files)
      if (this.classificationLogger) {
        this.classificationLogger.finalize();
      }

      // Don't set stop marker on signal-based shutdown (SIGINT/SIGTERM).
      // These happen when tmux sessions are killed, machine sleeps, Docker restarts, etc.
      // The coordinator should be free to restart the monitor for active sessions.
      // Only explicit user-initiated stops (coding --stop) should set the marker.
      await this.stop({ setStopMarker: false, reason: `signal:${signalName}` });
      process.exit(0);
    };

    // Bind the signal name so the stop reason names the actual signal rather
    // than being inferred later from an ambiguous log line.
    process.on('SIGINT', () => shutdown('SIGINT'));
    process.on('SIGTERM', () => shutdown('SIGTERM'));
  }

  /**
   * Stop monitoring
   * @param {Object} [options]
   * @param {string} [options.reason='unspecified'] - Why we are stopping, logged
   *   verbatim. Callers MUST pass one: the setStopMarker:false branch is shared by
   *   idle-timeout, signal and auto-restart shutdowns, which are indistinguishable
   *   in the log without it.
   * @param {boolean} [options.setStopMarker=true] - Whether to set stop marker in PSM.
   *   Set to false for idle timeout exits so PSM can restart the monitor.
   *   Set to true for intentional stops (SIGINT/SIGTERM) to prevent restart loops.
   * @param {boolean} [options.announceStop=true] - Whether to send the coordinator
   *   a clean-stop goodbye, which evicts the session from the statusline AT ONCE.
   *
   *   Announce only when this process is NOT coming back. The rule is about the
   *   session, not the process: an ETM that stands down expecting a relaunch
   *   (idle-cycle exit, auto-restart on code change) leaves the session itself
   *   very much alive, and announcing there blinks the project out of the badge
   *   cluster until the replacement re-registers. Those pass false and let the
   *   coordinator INFER a stall from the missing heartbeat instead — the
   *   5-minute grace window comfortably outlasts a relaunch, so the badge never
   *   flickers.
   *
   *   Not hypothetical: auto-restart-on-code-change fired twice while editing
   *   this file, recycling every project's ETM.
   *
   *   `setStopMarker` does NOT encode this distinction and cannot be reused for
   *   it — signal shutdown and idle exit both pass false there, but they differ
   *   here (a signal means the tmux session closed; an idle exit does not).
   */
  async stop(options = {}) {
    const { setStopMarker = true, announceStop = true, reason = 'unspecified' } = options;
    if (this.intervalId) {
      clearInterval(this.intervalId);
      this.intervalId = null;
    }
    if (this.healthIntervalId) {
      clearInterval(this.healthIntervalId);
      this.healthIntervalId = null;
    }

    // Shutdown file manager gracefully
    if (this.fileManager) {
      await this.fileManager.shutdown();
      this.debug('📁 LSL File Manager shut down gracefully');
    }

    // Mark project as intentionally stopped BEFORE unregistering (closes race window)
    // Skip stop marker for idle timeout exits — PSM should be free to restart
    if (this.serviceRegistered && setStopMarker) {
      try {
        await this.processStateManager.stopProject(this.config.projectPath, {
          reason: 'graceful_shutdown',
          stoppedBy: 'enhanced-transcript-monitor',
          pid: process.pid
        });
        this.debug('🛑 Project marked as intentionally stopped in PSM');
      } catch (error) {
        this.debug(`Failed to set stop marker: ${error.message}`);
      }
    } else if (!setStopMarker) {
      // `reason` is REQUIRED reading before trusting this line. It used to read
      // "⏰ Idle timeout exit" unconditionally, but this branch is taken by every
      // setStopMarker:false caller — idle timeout, SIGTERM/SIGINT, and the
      // auto-restart-on-code-change watcher. A SIGTERM shutdown therefore logged
      // an idle timeout that never happened, and the genuine idle path's own
      // "Idle timeout reached: no transcript activity" line (written to stderr
      // just before it calls stop) is the only way to tell them apart. That cost
      // real time during the 2026-08-27 crash-loop investigation: the log said
      // "idle", launchd said "exit code 0", and the two only reconcile once you
      // notice the idle path exits 70, not 0.
      this.debug(`⏸ Stop (${reason}) — skipping stop marker so PSM can restart`);
    }

    // Unregister service from Process State Manager
    if (this.serviceRegistered) {
      try {
        await this.processStateManager.unregisterService('enhanced-transcript-monitor', 'per-project', { projectPath: this.config.projectPath });
        this.serviceRegistered = false;
        this.debug('✅ Service unregistered from Process State Manager');
      } catch (error) {
        this.debug(`Failed to unregister service: ${error.message}`);
      }
    }

    if (announceStop) {
      // AWAITED: the caller runs process.exit() the instant this resolves, so a
      // fire-and-forget POST loses the race and the clean-stop signal never
      // reaches the coordinator — the entry then falls through to the 15s
      // staleness path and sits 'degraded' for the full 5-minute eviction
      // window. Measured before this was awaited: stoppedAt landed 19s after
      // the last heartbeat (i.e. inferred), never at the same ts as the goodbye.
      // Bounded so an unreachable coordinator cannot hang shutdown into a SIGKILL.
      await this.cleanupHealthFile();
    }
    console.log('📋 Enhanced transcript monitor stopped');
  }

  /**
   * Debug logging
   */
  debug(message) {
    if (this.config.debug) {
      console.error(`[EnhancedTranscriptMonitor] ${new Date().toISOString()} ${message}`);
    }
  }

  /**
   * Phase 33: POST an lsl_heartbeat signal to the coordinator on each poll
   * cycle. Replaces the legacy .health/<projectName>-transcript-monitor-health.json
   * file write — coordinator owns the SoT now (D-09).
   */
  async updateHealthFile() {
    try {
      // Generate user hash for multi-user collision prevention
      const userHash = UserHashGenerator.generateHash({ debug: false });

      // Get current process and system metrics
      const memUsage = process.memoryUsage();
      const cpuUsage = process.cpuUsage();
      const uptime = process.uptime();

      // CRITICAL FIX: Add suspicious activity detection
      const uptimeHours = uptime / 3600;
      const isSuspiciousActivity = this.exchangeCount === 0 && uptimeHours > 0.5; // No exchanges after 30+ minutes

      // Check if transcript file exists and get its info
      let transcriptStatus = 'unknown';
      let transcriptSize = 0;
      let transcriptAge = 0;

      if (this.transcriptPath) {
        try {
          const stats = fs.statSync(this.transcriptPath);
          transcriptSize = stats.size;
          transcriptAge = Date.now() - stats.mtime.getTime();
          transcriptStatus = transcriptAge > (this.config.sessionDuration * 2) ? 'stale' : 'active';
        } catch (error) {
          transcriptStatus = 'missing';
        }
      } else {
        transcriptStatus = 'not_found';
      }

      const healthData = {
        timestamp: Date.now(),
        userHash: userHash,
        metrics: {
          memoryMB: Math.round(memUsage.heapUsed / 1024 / 1024),
          memoryTotalMB: Math.round(memUsage.heapTotal / 1024 / 1024),
          cpuUser: cpuUsage.user,
          cpuSystem: cpuUsage.system,
          uptimeSeconds: Math.round(uptime),
          processId: process.pid,
          pollCount: this.pollCount || 0
        },
        transcriptInfo: {
          status: transcriptStatus,
          sizeBytes: transcriptSize,
          ageMs: transcriptAge,
          lastFileSize: this.lastFileSize
        },
        activity: {
          lastExchange: this.lastProcessedUuid || null,
          exchangeCount: this.exchangeCount || 0,
          isSuspicious: isSuspiciousActivity,
          suspicionReason: isSuspiciousActivity ? `No exchanges processed in ${uptimeHours.toFixed(1)} hours` : null
        },
        streamingActive: this.streamingReader !== null,
        errors: this.healthErrors || []
      };

      // Add warning if suspicious activity detected
      if (isSuspiciousActivity) {
        console.warn(`⚠️ HEALTH WARNING: Monitor has processed 0 exchanges in ${uptimeHours.toFixed(1)} hours`);
        console.warn(`   Current transcript: ${this.transcriptPath ? path.basename(this.transcriptPath) : 'none'}`);
        console.warn(`   Transcript status: ${transcriptStatus} (${transcriptSize} bytes, age: ${Math.round(transcriptAge/1000)}s)`);
      }

      // Observation-stall self-report (drives singleton STALL-DETECT reclaim).
      // Published in `status` so a fresh ETM can reclaim a holder that beats
      // fresh but has written no observation for >5min while the transcript is
      // still being appended. The transcript age is only trusted when we
      // actually statted a real file (active/stale); missing/not_found ⇒ null so
      // an idle holder with no transcript is never falsely flagged.
      const transcriptStatted = (transcriptStatus === 'active' || transcriptStatus === 'stale');
      const observationStalled = computeObservationStalled({
        msSinceLastObs: this.lastObservationWriteAt ? (Date.now() - this.lastObservationWriteAt) : 0,
        jsonlAgeMs: transcriptStatted ? transcriptAge : null,
        stallMs: STALL_DETECT_INTERVAL_MS,
      });

      // Phase 33 D-09: POST lsl_heartbeat signal to coordinator (replaces
      // the legacy file write). session_id comes from CLAUDE_SESSION_ID ||
      // SESSION_ID env vars set by bin/coding via launch-agent-common.sh.
      // tmux_pane: BEST-EFFORT, and frequently null. Read from TMUX_PANE in
      // this process's environment, which helps the statusline pin a heartbeat
      // to a pane when CLAUDE_SESSION_ID has leaked across panes (env
      // inheritance from a common parent shell makes session-id-only matching
      // unreliable). Two limits, both by construction — do not "fix" the null:
      //
      //   * Null for every coordinator-spawned ETM. The coordinator is a
      //     launchd job and launchd passes no tmux environment at all
      //     (`/bin/ps -Eww -p <pid> | grep '^TMUX'` is empty), so there is
      //     nothing to inherit.
      //   * The ETM is a PROJECT SINGLETON on both spawn paths — the launcher
      //     pkills by project path before spawning (agent-common-setup.sh:490)
      //     and the coordinator dedups on projectName — so even when this IS
      //     set it names the pane that happened to launch the monitor, not a
      //     pane the monitor is specific to. A project with three panes has one
      //     ETM and one health signal.
      //
      // So a consumer must treat a pane match as a hint and fall back to the
      // project level, which combined-status-line.js does. Stamping a pane onto
      // a project-level singleton would make the field look authoritative while
      // being arbitrary among siblings.
      await this._postSignal({
        kind: 'lsl_heartbeat',
        session_id: this.sessionId,
        source: 'enhanced-transcript-monitor',
        // Precedence: stalled (actionable wedge) > degraded (suspicious) > running.
        status: observationStalled ? 'stalled' : (isSuspiciousActivity ? 'degraded' : 'running'),
        payload: {
          projectPath: this.config.projectPath,
          // The session id is the LAUNCHER's (`opencode-<launcherPid>-<ts>`), so
          // the pid it embeds is not ours. Report our own for anyone who kills us.
          pid: process.pid,
          transcriptPath: this.transcriptPath,
          exchangeCount: this.exchangeCount,
          tmux_pane: process.env.TMUX_PANE || null,
          // Real-time activity timestamp: set only on observed transcript growth
          // (OpenCode message-count / file-size increase), NOT on spawn or laptop
          // wake. The statusline uses this — not the sparse specstory mtime — to
          // decide 🟢 promotion, so a genuinely-active long turn stays green.
          lastContentActivityTs: this.lastContentActivityTs,
          ...healthData
        },
        ts: Date.now()
      });
    } catch (error) {
      this.debug(`Failed to update health signal: ${error.message}`);
    }
  }

  /**
   * Log health error for monitoring
   */
  logHealthError(errorMessage) {
    if (!this.healthErrors) {
      this.healthErrors = [];
    }
    
    const error = {
      timestamp: Date.now(),
      message: errorMessage,
      isoTime: new Date().toISOString()
    };
    
    this.healthErrors.push(error);
    
    // Keep only last 10 errors to avoid bloating
    if (this.healthErrors.length > 10) {
      this.healthErrors = this.healthErrors.slice(-10);
    }
    
    // Immediately update health file to reflect error
    this.updateHealthFile();
    
    console.error(`🚨 HEALTH ERROR LOGGED: ${errorMessage}`);
  }

  /**
   * Phase 33: POST a 'stopped' lsl_heartbeat signal on graceful shutdown.
   * Replaces the legacy file write at this position.
   *
   * The coordinator evicts on THIS signal immediately — it does not serve the
   * 5-minute EVICT_AFTER_STOPPED_MS window, which now applies only to stops it
   * INFERS from a missing heartbeat (crash / kill -9 / sleep). So landing this
   * signal is the difference between a closed project vanishing from the
   * statusline at once and it rendering amber ('degraded') for five minutes.
   * That is why the caller awaits it and why it is bounded rather than
   * fire-and-forget.
   */
  async cleanupHealthFile() {
    try {
      await this._postSignal({
        kind: 'lsl_heartbeat',
        session_id: this.sessionId,
        source: 'enhanced-transcript-monitor',
        status: 'stopped',
        payload: {
          reason: 'graceful_shutdown',
          projectPath: this.config.projectPath,
          finalExchangeCount: this.exchangeCount || 0,
          uptimeSeconds: Math.round(process.uptime())
        },
        ts: Date.now()
      }, { timeoutMs: 2000 });
      this.debug('Stopped signal posted');
    } catch (error) {
      this.debug(`Failed to post stopped signal: ${error.message}`);
    }
  }
}

/**
 * Batch reprocess all historical transcripts with current format
 */
async function reprocessHistoricalTranscripts(projectPath = null) {
  try {
    const targetProject = projectPath || process.env.TRANSCRIPT_SOURCE_PROJECT || process.cwd();
    const monitor = new EnhancedTranscriptMonitor({ projectPath: targetProject });
    
    console.log('🔄 Starting historical transcript reprocessing...');
    console.log(`📁 Target project: ${targetProject}`);

    // Declared HERE, not inside the DISABLED block below. Both of these used to
    // live inside that /* ... */ comment, while the summary code at the end of
    // this function still referenced them — so `--reprocess` / `--batch` threw
    // `ReferenceError: historyDir is not defined` before printing its summary.
    // Commenting out a span silently takes its declarations with it; eslint
    // no-undef is what catches it (the daemon path never touches this function,
    // so nothing else would).
    const historyDir = repoHistoryDir(targetProject);
    const codingPath = HOST_CODING_PATH;
    
    // CRITICAL FIX: NEVER delete existing LSL files from CLOSED sessions!
    // LSL files are immutable historical records once the session window closes.
    // The "window closed --> don't touch" principle must be respected.
    //
    // PREVIOUS BUGGY BEHAVIOR (now disabled):
    // - Deleted ALL files matching patterns regardless of whether session was closed
    // - Changed timestamps on historical records (INVALID!)
    // - Violated immutability principle for completed sessions
    //
    // If you need to regenerate specific files, manually delete them first
    // (and ONLY if the session is still open/current).

    console.log('⚠️  SKIPPING deletion of existing LSL files - they are immutable historical records!');
    console.log('   LSL files from closed sessions must NEVER be modified or deleted.');
    console.log('   To regenerate specific files, manually delete them first (only if session still open).');

    /* DISABLED - DANGEROUS CODE THAT VIOLATED IMMUTABILITY:
    // Clear existing session files for clean regeneration
    // (historyDir / codingPath are declared live above)
    if (fs.existsSync(historyDir)) {
      const sessionFiles = fs.readdirSync(historyDir).filter(file =>
        file.includes('-session') && file.endsWith('.md')
      );

      console.log(`🗑️ Removing ${sessionFiles.length} existing session files for clean regeneration...`);
      for (const file of sessionFiles) {
        fs.unlinkSync(path.join(historyDir, file));
      }
    }

    // Also clear redirected session files in coding project if different
    if (targetProject !== codingPath) {
      const codingHistoryDir = repoHistoryDir(codingPath);
      if (fs.existsSync(codingHistoryDir)) {
        const redirectedFiles = fs.readdirSync(codingHistoryDir).filter(file =>
          file.includes('from-' + path.basename(targetProject)) && file.endsWith('.md')
        );

        console.log(`🗑️ Removing ${redirectedFiles.length} redirected session files in coding project...`);
        for (const file of redirectedFiles) {
          fs.unlinkSync(path.join(codingHistoryDir, file));
        }
      }
    }
    */
    
    // Reset processing state to reprocess everything
    monitor.lastProcessedUuid = null;
    
    // Find and process all transcript files
    const transcriptFiles = monitor.findAllTranscripts();
    if (transcriptFiles.length === 0) {
      console.log('❌ No transcript files found for this project');
      return;
    }
    
    console.log(`📊 Found ${transcriptFiles.length} transcript files to process`);
    
    // Check if parallel processing is requested via environment variable
    const useParallel = process.env.LSL_PARALLEL_PROCESSING !== 'false';
    const maxConcurrency = parseInt(process.env.LSL_MAX_CONCURRENCY || '3');
    
    if (useParallel && transcriptFiles.length > 1) {
      console.log(`🚀 Using parallel processing with max concurrency: ${maxConcurrency}`);
      await monitor.processTranscriptsInParallel(transcriptFiles, maxConcurrency);
    } else {
      console.log(`🔄 Using sequential processing...`);
      
      // Fallback to sequential processing for single files or when disabled
      let totalProcessed = 0;
      for (let i = 0; i < transcriptFiles.length; i++) {
        const transcriptFile = transcriptFiles[i];
        console.log(`📊 Processing transcript ${i + 1}/${transcriptFiles.length}: ${transcriptFile.filename}`);
        
        const result = await monitor.processSingleTranscript(transcriptFile);
        totalProcessed += result.processed;
        
        console.log(`✅ Processed ${result.processed} exchanges from ${result.file} in ${(result.duration / 1000).toFixed(1)}s`);
      }
      
      console.log(`⚡ Total processed exchanges: ${totalProcessed}`);
    }
    
    console.log('✅ Historical transcript reprocessing completed!');
    console.log(`📋 Generated detailed LSL files with current format`);
    
    // Show summary of created files (recurse YYYY/MM subdirs)
    if (fs.existsSync(historyDir)) {
      const newFiles = lslListAll(historyDir, (name) =>
        name.includes('-session') && isLslFile(name)
      );
      process.stderr.write(`📁 Created ${newFiles.length} session files in ${path.basename(targetProject)}\n`);
    }

    if (targetProject !== codingPath && fs.existsSync(repoHistoryDir(codingPath))) {
      const projectBase = path.basename(targetProject);
      const codingFiles = lslListAll(
        repoHistoryDir(codingPath),
        (name) => name.includes('from-' + projectBase) && isLslFile(name)
      );
      process.stderr.write(`📁 Created ${codingFiles.length} redirected session files in coding project\n`);
    }
    
  } catch (error) {
    console.error('❌ Failed to reprocess historical transcripts:', error.message);
    process.exit(1);
  }
}

// CLI interface
async function main() {
  // CRITICAL DEBUGGING: Log spawn source with full stack trace
  const spawnLogFile = join(logsDir(), 'monitor-spawn-debug.log');
  try {
    const logEntry = {
      timestamp: new Date().toISOString(),
      pid: process.pid,
      ppid: process.ppid,
      argv: process.argv,
      cwd: process.cwd(),
      env: {
        TRANSCRIPT_SOURCE_PROJECT: process.env.TRANSCRIPT_SOURCE_PROJECT,
        CODING_REPO: process.env.CODING_REPO,
        CODING_TOOLS_PATH: process.env.CODING_TOOLS_PATH,
        PROJECT_PATH: process.env.PROJECT_PATH
      },
      // Capture stack trace to see what called spawn()
      spawnStack: new Error('SPAWN TRACE').stack
    };

    fs.appendFileSync(spawnLogFile, '\n=== MONITOR SPAWN ===\n' + JSON.stringify(logEntry, null, 2) + '\n');
    console.error('🔍 SPAWN DEBUG: Logged to', spawnLogFile);
  } catch (logError) {
    console.error('Failed to log spawn debug:', logError.message);
  }

  try {
    const args = process.argv.slice(2);

    // Check for reprocessing mode
    if (args.includes('--reprocess') || args.includes('--batch')) {
      const projectArg = args.find(arg => arg.startsWith('--project='));
      const projectPath = projectArg ? projectArg.split('=')[1] : null;
      
      // Set environment variables for parallel processing options
      if (args.includes('--parallel')) {
        process.env.LSL_PARALLEL_PROCESSING = 'true';
      }
      if (args.includes('--no-parallel')) {
        process.env.LSL_PARALLEL_PROCESSING = 'false';
      }
      
      const concurrencyArg = args.find(arg => arg.startsWith('--concurrency='));
      if (concurrencyArg) {
        process.env.LSL_MAX_CONCURRENCY = concurrencyArg.split('=')[1];
      }
      
      await reprocessHistoricalTranscripts(projectPath);
      return;
    }
    
    // Normal monitoring mode
    // First non-flag argument is the project path (passed by start-services-robust.js)
    const projectPath = args.find(arg => !arg.startsWith('-') && !arg.startsWith('--'));
    const config = { debug: true };
    if (projectPath) {
      config.projectPath = projectPath;
    }
    // Session logging switched off for this one project (~/.coding/features.yaml
    // `projects: { <id>: { lsl: off } }`): no ETM at all — nothing of it is logged,
    // redirected or learned. The coordinator skips it too, so this does not loop.
    const ownProject = projectIdFor(projectPath || process.env.TRANSCRIPT_SOURCE_PROJECT || process.cwd());
    if (!featureEnabledFor('lsl', ownProject)) {
      console.error(`[LSL] session logging is off for project ${ownProject} — not monitoring`);
      process.exit(0);
    }
    const monitor = new EnhancedTranscriptMonitor(config);
    await monitor.start();

    // Watch for code changes and auto-restart (supervisor will restart us)
    enableAutoRestart({
      scriptUrl: import.meta.url,
      dependencies: [
        './process-state-manager.js',
        './timezone-utils.js',
        './classification-logger.js'
      ],
      cleanupFn: () => monitor.stop({ setStopMarker: false, announceStop: false, reason: 'auto-restart:code-change' }),
      logger: (msg) => monitor.debug(msg)
    });
  } catch (error) {
    console.error('❌ Failed to start transcript monitor:', error.message);
    console.error('Stack:', error.stack);
    process.exit(1);
  }
}

// Run if called directly
runIfMain(import.meta.url, () => {
  main().catch(console.error);
});

export default EnhancedTranscriptMonitor;
// Pure helpers behind _extractFileChanges, exported so the artifact tests can
// drive them directly rather than through a stubbed monitor instance.
export { toolCallArgs, bashWriteTargets, scriptWriteTargets, patchTargets, extractFileChanges, subagentFileChanges, relativizeArtifact, simpleCommands, scriptArgv, isRunningClaudeExchange };