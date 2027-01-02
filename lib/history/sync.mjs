#!/usr/bin/env node
/**
 * Sync of the per-repo learning checkouts (`<repo>/.coding/`, T3) and of the
 * shared clones of teammates' repos (`<data home>/var/shared/<X>/`, T5).
 *
 * D3, the whole rule:
 *   - PULL automatically at session start (the launcher);
 *   - COMMIT automatically, locally only (session end + the coordinator's
 *     periodic sweep);
 *   - PUSH only on confirmation: `coding sync --push` asks first (`--yes` to
 *     skip the question). Nothing else ever pushes content. The one exception
 *     sends none: scripts/kb-snapshot.mjs pushes its snapshot tags, but only
 *     tags whose commit origin already has (pushSnapshotTags).
 *
 * Shared clones are pull-only: they are someone else's data, nothing here
 * commits to or pushes them.
 *
 * Conflicts: `kb/**.json` merges through lib/kb/merge-driver.mjs (by entity
 * id, newest wins) — registered in each checkout on every sync. Anything else
 * that still conflicts (two machines editing the same transcript, which the
 * per-session file names make unlikely) aborts the merge and is reported; the
 * checkout is left exactly as it was before the pull.
 *
 * Every git call is non-interactive (GIT_TERMINAL_PROMPT=0) and bounded by a
 * timeout. Nothing throws: each checkout gets a result row, and the summary is
 * cached in `<data home>/var/sync-state.json` for the status line.
 *
 * CLI:
 *   sync.mjs [status]                  table of every checkout (ahead/behind/dirty)
 *   sync.mjs pull   [--repo <dir>]     commit local changes, then pull (+ shared clones)
 *   sync.mjs commit [--repo <dir>]     local commit only
 *   sync.mjs push   [--repo <dir>] [--yes]
 *   --json  machine-readable output
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import { CODING_DIR, defaultRun, readRegistry } from './repo-link.mjs';
import { obsApiPort } from '../kb/obs-api-endpoint.mjs';
import { isMainModule as isMainEntry } from '../utils/esm-cli.js';

const require = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const CODING_ROOT = path.resolve(HERE, '..', '..');

export const MERGE_DRIVER = 'coding-kb';
const ATTRIBUTES_LINE = `kb/**/*.json merge=${MERGE_DRIVER}`;
const NET_TIMEOUT = 60000;
// A first or long-overdue push carries whole transcripts (up to ~70 MB each).
const PUSH_TIMEOUT = 600000;

function git(run, cwd, args, timeout) {
  return run('git', args, { cwd, timeout });
}

function isDir(p) {
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
}

// ── what to sync ─────────────────────────────────────────────────────────────

/**
 * Is the `teams` feature on? Teammates' shared clones and the gate counts
 * published to a team are its sharing layer; your own learning checkout is
 * not. `opts.teams` (true/false) decides in tests. Resolves closed on a broken
 * config — this acts (pulls, publishes), so sharing nothing is the safe side.
 */
export function teamsEnabled(opts = {}) {
  if (typeof opts.teams === 'boolean') return opts.teams;
  try { return require('../features/resolve.cjs').isEnabled('teams'); } catch { return false; }
}

/**
 * Every learning checkout on this machine.
 * @returns {Array<{dir: string, project: string, kind: 'linked'|'shared'}>}
 */
export function checkouts(opts = {}) {
  const out = [];
  const seen = new Set();
  const add = (dir, project, kind) => {
    const real = (() => { try { return fs.realpathSync(dir); } catch { return dir; } })();
    if (seen.has(real) || !isDir(path.join(dir, '.git'))) return;
    seen.add(real);
    out.push({ dir, project, kind });
  };
  const reg = readRegistry(opts);
  for (const [repo, entry] of Object.entries(reg.repos || {})) {
    if (entry && entry.remote) add(path.join(repo, CODING_DIR), path.basename(repo), 'linked');
    if (entry && entry.knowledge) add(path.join(repo, CODING_DIR, 'knowledge'), `${path.basename(repo)} (knowledge)`, 'linked');
  }
  let sharedRoot = teamsEnabled(opts) ? opts.sharedRoot : null;
  if (!sharedRoot && teamsEnabled(opts)) {
    try { sharedRoot = path.join(require('../paths/data-home.cjs').varDir(opts), 'shared'); } catch { sharedRoot = null; }
  }
  if (sharedRoot) {
    let names = [];
    try { names = fs.readdirSync(sharedRoot); } catch { /* none */ }
    for (const n of names.sort()) add(path.join(sharedRoot, n), n, 'shared');
  }
  return out;
}

/** The checkout a project dir (or a `.coding` dir itself) stands for. */
export function checkoutFor(dir, opts = {}) {
  const abs = path.resolve(dir);
  const candidates = [abs, path.join(abs, CODING_DIR)];
  const real = (p) => { try { return fs.realpathSync(p); } catch { return p; } };
  return checkouts(opts).find((c) => candidates.some((p) => real(p) === real(c.dir))) || null;
}

// ── per-checkout operations ──────────────────────────────────────────────────

/**
 * Register the kb merge driver, locally: the attribute in git's own
 * `info/attributes` (never in the work tree, so a checkout — a team's classes
 * clone too — is not left with an untracked `.gitattributes`, and `git add -A`
 * never commits one), and the driver command in local config (it names this
 * machine's path to coding). Every machine registers it on its own first sync.
 *
 * Before 2026-11-24 the attribute went into `.gitattributes`. A copy that is
 * untracked and holds nothing but that line is ours and is removed; a tracked
 * one (committed to a learning repo by an earlier sync) is left alone — removing
 * it would be a commit every teammate pulls, and it does no harm.
 */
export function ensureMergeDriver(dir, opts = {}) {
  const run = opts.run || defaultRun;
  const gp = git(run, dir, ['rev-parse', '--git-path', 'info/attributes']);
  if (gp.code === 0 && gp.stdout.trim()) {
    const attrs = path.resolve(dir, gp.stdout.trim());
    let text = '';
    try { text = fs.readFileSync(attrs, 'utf8'); } catch { /* new */ }
    if (!text.split('\n').includes(ATTRIBUTES_LINE)) {
      fs.mkdirSync(path.dirname(attrs), { recursive: true });
      fs.writeFileSync(attrs, `${text}${text && !text.endsWith('\n') ? '\n' : ''}${ATTRIBUTES_LINE}\n`);
    }
  }
  const old = path.join(dir, '.gitattributes');
  try {
    if (fs.readFileSync(old, 'utf8').trim() === ATTRIBUTES_LINE
      && git(run, dir, ['ls-files', '--error-unmatch', '--', '.gitattributes']).code !== 0) fs.rmSync(old);
  } catch { /* none */ }
  const driver = `node "${path.join(opts.codingRoot || CODING_ROOT, 'lib', 'kb', 'merge-driver.mjs')}" %O %A %B`;
  git(run, dir, ['config', `merge.${MERGE_DRIVER}.name`, 'coding knowledge export (merge by entity id)']);
  git(run, dir, ['config', `merge.${MERGE_DRIVER}.driver`, driver]);
}

function hasHead(run, dir) {
  return git(run, dir, ['rev-parse', '-q', '--verify', 'HEAD']).code === 0;
}

function upstream(run, dir) {
  const r = git(run, dir, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']);
  return r.code === 0 ? r.stdout.trim() : null;
}

function hasOrigin(run, dir) {
  return git(run, dir, ['remote', 'get-url', 'origin']).code === 0;
}

/** Commit whatever changed in the checkout, locally. */
export function commit(dir, opts = {}) {
  const run = opts.run || defaultRun;
  ensureMergeDriver(dir, opts);
  const add = git(run, dir, ['add', '-A']);
  if (add.code !== 0) return { committed: false, error: `git add failed: ${(add.stderr || add.stdout || `exit ${add.code}`).trim().split('\n')[0]}` };
  if (git(run, dir, ['diff', '--cached', '--quiet']).code === 0) return { committed: false };
  const host = os.hostname().split('.')[0];
  const msg = opts.message || `coding: learned data from ${host} (${new Date().toISOString().slice(0, 16).replace('T', ' ')})`;
  const r = git(run, dir, ['commit', '-q', '--no-verify', '-m', msg]);
  return r.code === 0 ? { committed: true } : { committed: false, error: (r.stderr || r.stdout).trim().split('\n')[0] };
}

/** Ahead/behind (as of the last fetch) and whether the tree is dirty. */
export function status(dir, opts = {}) {
  const run = opts.run || defaultRun;
  const u = upstream(run, dir);
  let ahead = 0;
  let behind = 0;
  if (u) {
    const r = git(run, dir, ['rev-list', '--left-right', '--count', `HEAD...${u}`]);
    if (r.code === 0) [ahead, behind] = r.stdout.trim().split(/\s+/).map((n) => Number(n) || 0);
  } else if (hasHead(run, dir) && hasOrigin(run, dir)) {
    // Never pushed: every local commit is "ahead".
    const r = git(run, dir, ['rev-list', '--count', 'HEAD']);
    ahead = Number(r.stdout.trim()) || 0;
  }
  const dirty = git(run, dir, ['status', '--porcelain']).stdout.trim() !== '';
  return { upstream: u, ahead, behind, dirty };
}

/**
 * Pull. A linked checkout commits its own changes first (a merge needs a
 * clean tree, and they are worth keeping anyway); a shared clone throws its
 * local changes away (it has none of its own — only stray rewrites).
 *
 * @returns {{pulled: boolean, changed: boolean, error?: string}}
 */
export function pull(dir, opts = {}) {
  const run = opts.run || defaultRun;
  if (!hasOrigin(run, dir)) return { pulled: false, changed: false, error: 'no origin' };
  if (opts.kind === 'shared') {
    git(run, dir, ['reset', '-q', '--hard']);
    git(run, dir, ['clean', '-q', '-fd']);
  } else {
    const c = commit(dir, opts);
    if (c.error) return { pulled: false, changed: false, error: c.error };
  }
  ensureMergeDriver(dir, opts);
  const before = git(run, dir, ['rev-parse', '-q', '--verify', 'HEAD']).stdout.trim();
  const fetch = git(run, dir, ['fetch', '-q', 'origin'], opts.timeout ?? NET_TIMEOUT);
  if (fetch.code !== 0) return { pulled: false, changed: false, error: `fetch: ${(fetch.stderr || '').trim().split('\n')[0] || fetch.code}` };

  let u = upstream(run, dir);
  if (!u) {
    // First pull after `git init` + push without -u, or a fresh clone of an
    // empty remote: track origin/<current branch> if it exists.
    const branch = git(run, dir, ['symbolic-ref', '--short', 'HEAD']).stdout.trim();
    if (branch && git(run, dir, ['rev-parse', '-q', '--verify', `origin/${branch}`]).code === 0) {
      git(run, dir, ['branch', '-q', `--set-upstream-to=origin/${branch}`]);
      u = `origin/${branch}`;
    }
  }
  if (!u) return { pulled: true, changed: false }; // nothing upstream yet

  const m = before
    ? git(run, dir, ['merge', '-q', '--no-edit', '-m', `coding: merge ${u}`, u])
    : git(run, dir, ['reset', '-q', '--hard', u]);
  if (m.code !== 0) {
    const conflicted = git(run, dir, ['diff', '--name-only', '--diff-filter=U']).stdout.trim();
    git(run, dir, ['merge', '--abort']);
    return { pulled: false, changed: false, error: `merge conflict: ${conflicted.split('\n').join(', ') || (m.stderr || '').trim()}` };
  }
  const after = git(run, dir, ['rev-parse', '-q', '--verify', 'HEAD']).stdout.trim();
  return { pulled: true, changed: before !== after };
}

/** Push (sets the upstream on first push). Only `coding sync --push` calls this. */
export function push(dir, opts = {}) {
  const run = opts.run || defaultRun;
  if (!hasOrigin(run, dir)) return { pushed: false, error: 'no origin' };
  const args = upstream(run, dir) ? ['push', '-q'] : ['push', '-q', '-u', 'origin', 'HEAD'];
  const r = git(run, dir, args, opts.timeout ?? PUSH_TIMEOUT);
  return r.code === 0 ? { pushed: true } : { pushed: false, error: (r.stderr || '').trim().split('\n')[0] || `exit ${r.code}` };
}

/**
 * Push the KB snapshot tags (`snapshot/*`, scripts/kb-snapshot.mjs) origin
 * lacks — only those whose commit origin already has on a branch. A tag
 * uploads every commit under it, and those can be transcripts that only a
 * confirmed `coding sync --push` may send; the others wait for that push
 * (which calls this again). A remote branch tip this clone has not fetched
 * counts as "not on origin": held, never guessed.
 *
 * @returns {{tagsPushed: string[], tagsHeld: string[], tagsError?: string}}
 */
export function pushSnapshotTags(dir, opts = {}) {
  const run = opts.run || defaultRun;
  const out = { tagsPushed: [], tagsHeld: [] };
  if (!hasOrigin(run, dir)) return out;
  const local = git(run, dir, ['tag', '-l', 'snapshot/*']).stdout.split('\n').map((s) => s.trim()).filter(Boolean);
  if (!local.length) return out;
  const ls = git(run, dir, ['ls-remote', '--refs', 'origin', 'refs/heads/*', 'refs/tags/snapshot/*'], opts.timeout ?? NET_TIMEOUT);
  if (ls.code !== 0) return { ...out, tagsError: `ls-remote: ${(ls.stderr || '').trim().split('\n')[0] || ls.code}` };
  const remoteTags = new Set();
  const heads = [];
  for (const line of ls.stdout.split('\n')) {
    const [sha, ref] = line.trim().split(/\s+/);
    if (!ref) continue;
    if (ref.startsWith('refs/tags/')) remoteTags.add(ref.slice('refs/tags/'.length));
    else heads.push(sha);
  }
  const toPush = [];
  for (const tag of local.filter((t) => !remoteTags.has(t))) {
    const onOrigin = heads.some((h) => git(run, dir, ['merge-base', '--is-ancestor', `${tag}^{commit}`, h]).code === 0);
    (onOrigin ? toPush : out.tagsHeld).push(tag);
  }
  if (!toPush.length) return out;
  const r = git(run, dir, ['push', '-q', 'origin', ...toPush.map((t) => `refs/tags/${t}`)], opts.timeout ?? NET_TIMEOUT);
  if (r.code !== 0) return { ...out, tagsHeld: [...out.tagsHeld, ...toPush], tagsError: (r.stderr || '').trim().split('\n')[0] || `exit ${r.code}` };
  return { ...out, tagsPushed: toPush };
}

// ── state cache (the status line reads this, never git) ──────────────────────

export function stateFile(opts = {}) {
  if (opts.stateFile) return opts.stateFile;
  return path.join(require('../paths/data-home.cjs').varDir(opts), 'sync-state.json');
}

/** Refresh `sync-state.json` from the checkouts' current status. */
export function writeState(rows, opts = {}) {
  const doc = {
    updatedAt: new Date().toISOString(),
    ahead: rows.filter((r) => r.kind !== 'shared' && r.ahead > 0).length,
    repos: rows,
  };
  try {
    const file = stateFile(opts);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(doc, null, 2));
    fs.renameSync(tmp, file);
  } catch { /* the cache is a convenience */ }
  return doc;
}

/**
 * Run one action over the selected checkouts and refresh the state cache.
 * @param {'status'|'pull'|'commit'|'push'} action
 * @param {{repo?: string}} opts  `repo` = one project dir (pull also refreshes shared clones)
 */
export function syncAll(action, opts = {}) {
  const all = checkouts(opts);
  let selected = all;
  if (opts.repo) {
    const one = checkoutFor(opts.repo, opts);
    // The project's own checkout, and its shared knowledge inside it.
    const own = path.join(path.resolve(opts.repo), CODING_DIR, 'knowledge');
    selected = all.filter((c) => (one && c.dir === one.dir) || path.resolve(c.dir) === own || (action === 'pull' && c.kind === 'shared'));
  }
  const rows = [];
  for (const c of all) {
    const row = { ...c };
    if (selected.includes(c)) {
      try {
        if (action === 'pull') Object.assign(row, pull(c.dir, { ...opts, kind: c.kind }));
        else if (action === 'commit' && c.kind !== 'shared') Object.assign(row, commit(c.dir, opts));
        else if (action === 'push' && c.kind !== 'shared') {
          Object.assign(row, commit(c.dir, opts));
          Object.assign(row, push(c.dir, opts));
          if (row.pushed) Object.assign(row, pushSnapshotTags(c.dir, opts));
        }
      } catch (err) {
        row.error = err.message;
      }
      row.selected = true;
    }
    Object.assign(row, status(c.dir, opts));
    rows.push(row);
  }
  const doc = writeState(rows, opts);
  return { action, ...doc };
}

/**
 * After the job-class gate step: it ran after syncAll read each checkout's
 * status, so the rows still showed what it then pushed as "to push". Re-read
 * the checkouts it wrote to, say what it did there (committed, pushed), and
 * rewrite sync-state.json so the status line agrees with the table.
 * @param {{repos: object[]}} doc  syncAll's result
 * @param {Array<{file?: string, committed?: boolean, pushed?: boolean, error?: string}>} gateRows
 */
export function refreshAfterGates(doc, gateRows, opts = {}) {
  let touched = false;
  for (const row of doc.repos) {
    const mine = gateRows.filter((g) => g.file && !g.error && (g.committed || g.pushed) && g.file.startsWith(row.dir + path.sep));
    if (!mine.length) continue;
    touched = true;
    if (mine.some((g) => g.pushed)) row.pushed = true;
    if (mine.some((g) => g.committed)) row.committed = true;
    Object.assign(row, status(row.dir, opts));
  }
  if (touched) Object.assign(doc, writeState(doc.repos, opts));
  return doc;
}

/**
 * Tell obs-api to merge what a pull brought in (fails open: it may be down).
 * The obs-api of THIS data home (lib/kb/obs-api-endpoint.mjs), not whichever
 * one listens on the default port.
 */
export async function notifyReload(opts = {}) {
  const port = opts.port || obsApiPort(opts);
  try {
    const r = await fetch(`http://127.0.0.1:${port}/api/kb/reload`, { method: 'POST', signal: AbortSignal.timeout(opts.timeoutMs ?? 30000) });
    return r.ok ? await r.json() : { error: `HTTP ${r.status}` };
  } catch (err) {
    return { error: err.message };
  }
}

// ── CLI ──────────────────────────────────────────────────────────────────────

function table(doc) {
  const lines = [];
  for (const r of doc.repos) {
    const flags = [
      r.kind === 'shared' ? 'shared' : null,
      r.ahead ? `${r.ahead} to push` : null,
      r.behind ? `${r.behind} behind` : null,
      r.dirty ? 'uncommitted' : null,
      r.committed ? 'committed' : null,
      r.changed ? 'pulled changes' : null,
      r.pushed ? 'pushed' : null,
      r.tagsPushed?.length ? `${r.tagsPushed.length} snapshot tag(s) pushed` : null,
      r.tagsError ? `tags not pushed: ${r.tagsError}` : null,
      r.error ? `ERROR ${r.error}` : null,
    ].filter(Boolean);
    lines.push(`  ${r.project.padEnd(28)} ${flags.join(', ') || 'up to date'}`);
  }
  return lines.length ? lines.join('\n') : '  (no learning checkouts with a remote on this machine)';
}

/**
 * Which checkouts a failed `sync.mjs … --json` run failed in, and why, from the
 * JSON it printed — or null when stdout is not that JSON (killed, crashed). The
 * exit code only says "some checkout failed"; callers that run this as a child
 * (the coordinator's 30-minute commit) otherwise log a bare "Command failed".
 */
export function failureSummary(stdout) {
  let doc;
  try { doc = JSON.parse(stdout || ''); } catch { return null; }
  const bad = [
    ...(doc?.repos || []).filter((r) => r.error).map((r) => `${r.project}: ${r.error}`),
    ...(doc?.jobClassGates || []).filter((g) => g.error).map((g) => `job-class gate ${g.team}: ${g.error}`),
  ];
  return bad.length ? bad.join('; ') : null;
}

async function confirm(question) {
  if (!process.stdin.isTTY) return false;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const answer = await new Promise((resolve) => rl.question(question, resolve));
  rl.close();
  return /^y(es)?$/i.test(answer.trim());
}

/**
 * The CLI. `base` is for tests: the sandbox (home, repos, shared root, token DB…)
 * every step below reads instead of this machine's.
 */
export async function main(argv, base = {}) {
  const args = argv.slice(2);
  const flag = (n) => args.includes(n);
  const val = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
  let action = args.find((a) => ['status', 'pull', 'commit', 'push'].includes(a)) || 'status';
  if (flag('--push')) action = 'push';
  if (flag('--pull')) action = 'pull';
  const opts = { ...base, repo: val('--repo') };
  const json = flag('--json');

  // P6: re-publish this member's job-class gate counts for teams it already
  // publishes to (lib/job-classes/gate.mjs) on every sync — the launch pull, the
  // session-end and 30-minute commits, and --push — so teammates (and glass on
  // this machine) see current counts without anyone running publish. The first
  // publish, by hand, stays the opt-in. A team's SHARED clone holds counts only,
  // so it is pushed on any of them; a member's own learning checkout carries
  // transcripts, so there the file is only committed and goes out with --push.
  // pull publishes after the pull (onto the team's latest); commit and push
  // before, so the commit (and the confirmation below) include it. Never fails the sync.
  const gates = !opts.repo && ['pull', 'commit', 'push'].includes(action) && teamsEnabled(opts)
    ? await import('../job-classes/gate.mjs') : null;
  let gateRows = gates && action !== 'pull' ? await gates.republishGates(base) : [];
  const pushSharedGates = async () => {
    if (!gateRows.some((r) => r.state === 'shared' && !r.error)) return;
    const pushed = await gates.republishGates({ ...base, push: true });
    gateRows = gateRows.map((r) => {
      const p = pushed.find((x) => x.team === r.team);
      return p ? { ...r, pushed: !!p.pushed, ...(p.error ? { error: p.error } : {}) } : r;
    });
  };

  if (action === 'push' && !flag('--yes')) {
    syncAll('commit', opts);
    const pending = syncAll('status', opts).repos.filter((r) => r.kind !== 'shared' && r.ahead > 0 && (!opts.repo || r.selected));
    if (!pending.length) {
      await pushSharedGates(); // counts only: no confirmation needed, and nothing else to push
      process.stdout.write('Nothing to push.\n');
      return 0;
    }
    process.stdout.write(`Push learned data (transcripts + knowledge) to:\n${pending.map((r) => `  ${r.project.padEnd(28)} ${r.ahead} commit(s) → ${r.upstream || 'origin (first push)'}`).join('\n')}\n`);
    if (!(await confirm('Push now? [y/N] '))) {
      process.stdout.write('Not pushed.\n');
      return 0;
    }
  }

  // A team's project launched here for the first time: join its knowledge
  // before the pull, so the first session already has it.
  let joined = null;
  if (action === 'pull' && opts.repo && teamsEnabled(opts)) {
    try { joined = await (await import('../teams/membership.mjs')).attach(opts.repo, base); } catch (err) { joined = { error: err.message }; }
  }

  const doc = syncAll(action, opts);
  if (joined) doc.teamJoined = joined;
  if (gates && action === 'pull') gateRows = await gates.republishGates({ ...base, push: true });
  else if (gates) await pushSharedGates();
  if (gateRows.length) {
    refreshAfterGates(doc, gateRows, opts);
    doc.jobClassGates = gateRows;
  }
  if (action === 'pull' && (joined?.project || doc.repos.some((r) => r.changed))) doc.reload = await notifyReload(base);
  // A pull may have brought a team's job-class taxonomy (or a new version of
  // it): the proxy reads which project uses which from this index.
  if (action === 'pull') {
    try { (await import('../job-classes/package.mjs')).writeBindingsIndex(base); } catch (err) { doc.jobClassesError = err.message; }
  }
  if (json) process.stdout.write(JSON.stringify(doc, null, 2) + '\n');
  else process.stdout.write(`coding sync ${action}\n${table(doc)}\n${joined ? `  team: ${joined.error ? `could not join this project's knowledge (${joined.error})` : `joined the knowledge of ${joined.project} (team ${joined.team})`}\n` : ''}${doc.jobClassesError ? `  job classes: ${doc.jobClassesError}\n` : ''}${(doc.jobClassGates || []).map((g) => `  job-class gate ${g.team}: ${g.error ? `not published (${g.error})` : `${g.changed ? 'updated' : 'unchanged'}${g.pushed ? ', pushed' : g.state === 'linked' ? ' (in your learning repo)' : ''}`}\n`).join('')}${doc.reload ? `  obs-api reload: ${doc.reload.error ? `failed (${doc.reload.error})` : `+${doc.reload.added} -${doc.reload.removed} ~${doc.reload.replaced}`}\n` : ''}`);
  return doc.repos.some((r) => r.error && r.selected) ? 1 : 0;
}

if (isMainEntry(import.meta.url)) {
  main(process.argv).then((code) => process.exit(code), (err) => {
    process.stderr.write(`coding sync: ${err.message}\n`);
    process.exit(1);
  });
}
