/**
 * The agent's own copy of the coding repo.
 *
 * This machine runs code straight from the coding checkout: the host services,
 * the status line, the `coding` command itself. An agent that works on coding in
 * the box must therefore not write there, or its next edit runs on the host.
 * So when the project IS the coding repo, the box gets a separate copy, mounted
 * at the usual path. Every other project is mounted as it is.
 *
 *   openCheckout()   before the box: a fresh copy of the checkout, uncommitted work
 *                included. If the last session's changes were not applied yet, or
 *                another box is using the copy, that copy is kept and used again.
 *   pending()    what the agent changed since then.
 *   apply()      brings it into the checkout, after you have seen it:
 *                · checkout untouched meanwhile (other files may have changed):
 *                  same commits, branch and working tree as in the copy;
 *                · otherwise nothing in the checkout moves: the agent's branches
 *                  arrive as `box/<name>`, uncommitted work as `box/uncommitted`.
 *
 * The host never runs git in a copy an agent has had: checkout-export.mjs does that in
 * a container without network and hands over git bundles.
 */

import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { safeGitEnv } from '../history/host-git-env.mjs';

const EXPORTER = path.join(path.dirname(fileURLToPath(import.meta.url)), 'checkout-export.mjs');
const REF = 'refs/coding-box';
const SHA = /^[0-9a-f]{40}$/;
const BRANCH = /^(?!-)(?!.*\.\.)(?!.*\/\/)(?!.*@\{)(?!.*\.lock(\/|$))(?!\.)(?!.*\/\.)[A-Za-z0-9._/@+#-]{1,200}$/;
/** Build output git ignores but sessions need: copied. Dependencies are mounted read-only instead (sharedMounts). */
const BUILT = /(^|\/)(dist|build)\/$/;
const DEPS = /(^|\/)node_modules\/$/;
/** Data of the checkout a session reads: transcripts and learned knowledge, never code. Read-only. */
const DATA = ['.coding', '.data/knowledge-graph', '.data/knowledge-export', '.data/exports'];

/** Ignored files a session needs all the same: your permission rules. Read-only in the box, and never applied back. */
const LOCAL = ['.claude/settings.local.json'];
const textOf = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return null; } };

const isDir = (p) => { try { return fs.lstatSync(p).isDirectory(); } catch { return false; } };

function git(cwd, args, { env = {}, input, raw = false } = {}) {
  const out = execFileSync('git', args, {
    cwd, input, encoding: raw ? 'buffer' : 'utf8', maxBuffer: 1 << 30, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    env: safeGitEnv({ ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_AUTHOR_NAME: 'agent box', GIT_AUTHOR_EMAIL: 'box@localhost', GIT_COMMITTER_NAME: 'agent box', GIT_COMMITTER_EMAIL: 'box@localhost', ...env }),
  });
  return raw ? out : out.trim();
}
const maybe = (cwd, args) => { try { return git(cwd, args); } catch { return null; } };

export function checkoutPaths(repo, { home = os.homedir() } = {}) {
  const full = path.resolve(repo);
  const key = `${path.basename(full).toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${createHash('sha256').update(full).digest('hex').slice(0, 10)}`;
  const root = path.join(home, '.coding', 'box', 'copies');
  return { root, key, dir: path.join(root, key), state: path.join(root, `${key}.json`) };
}

/** Does a box on `workspace` need the copy? Only where it would otherwise write into the checkout itself. */
export function needsCheckout(workspace, repo, env = process.env) {
  if (/^(off|false|0|no)$/i.test(String(env.CODING_BOX_CHECKOUT || ''))) return false;
  if (!isDir(path.join(repo, '.git'))) return false; // a release install: not a project anyone works on
  const real = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
  const rel = path.relative(real(repo), real(workspace));
  if (rel === '') return true;
  if (rel.startsWith('..') || path.isAbsolute(rel)) return false;
  // A subfolder: only if it is part of the repo (a worktree under .claude/ is not).
  return maybe(repo, ['check-ignore', '-q', '--', rel]) === null;
}

/** The repo and its checked-out submodules, relative to the repo. */
function repos(root) {
  const subs = git(root, ['submodule', 'status']).split('\n').filter((l) => l && !l.startsWith('-')).map((l) => l.trim().replace(/^[+U]/, '').split(' ')[1]);
  return ['', ...subs];
}

/** The working tree of `dir` as a commit on top of HEAD, without touching its index. */
function snapshotCommit(dir) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'coding-copy-'));
  const env = { GIT_INDEX_FILE: path.join(tmp, 'index') };
  try {
    const index = path.resolve(dir, git(dir, ['rev-parse', '--git-path', 'index']));
    if (fs.existsSync(index)) fs.copyFileSync(index, env.GIT_INDEX_FILE);
    git(dir, ['add', '-A', '--ignore-errors'], { env });
    return git(dir, ['commit-tree', git(dir, ['write-tree'], { env }), '-p', 'HEAD', '-m', 'working tree']);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

const headsOf = (dir) => Object.fromEntries(git(dir, ['for-each-ref', '--format=%(objectname) %(refname:lstrip=2)', 'refs/heads']).split('\n').filter(Boolean).map((l) => [l.slice(41), l.slice(0, 40)]));

/** Clone one repository, working tree included, as its own files (no hard links: the agent could write through them). */
function cloneRepo(from, to) {
  const base = snapshotCommit(from);
  git(from, ['update-ref', `${REF}/base`, base]);
  const head = git(from, ['rev-parse', 'HEAD']);
  const branch = maybe(from, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  fs.mkdirSync(to, { recursive: true });
  git(path.dirname(to), ['clone', '-q', '--no-hardlinks', '--no-checkout', '--', from, to]);
  // The real remote, so `git push` in the box goes where it always went (through the guard).
  // Before the fetch: a partial clone (--filter=blob:none) lacks old blobs, and only its
  // promisor settings tell git that is fine. Without them the fetch asks the checkout for
  // blobs it does not have, and fails.
  const settings = (maybe(from, ['config', '--local', '--null', '--get-regexp', '^(remote\\..*\\.(url|pushurl|fetch|promisor|partialclonefilter)|branch\\..*\\.(remote|merge|rebase)|user\\.(name|email)|pull\\.rebase)$']) || '').split('\0').filter(Boolean);
  maybe(to, ['config', '--remove-section', 'remote.origin']);
  for (const s of settings) { const i = s.indexOf('\n'); git(to, ['config', '--add', s.slice(0, i), s.slice(i + 1)]); }
  git(to, ['fetch', '-q', '--no-recurse-submodules', '--no-tags', '--update-head-ok', '--no-write-fetch-head', '--prune', from,
    '+refs/heads/*:refs/heads/*', '+refs/remotes/*:refs/remotes/*', '+refs/tags/*:refs/tags/*', `+${REF}/base:${REF}/base`]);
  // The box sees the files through a VM: other inode numbers and ctimes. Size and mtime decide.
  git(to, ['config', 'core.checkStat', 'minimal']);
  git(to, ['config', 'core.trustctime', 'false']);
  if (branch) git(to, ['symbolic-ref', 'HEAD', `refs/heads/${branch}`]); else git(to, ['update-ref', '--no-deref', 'HEAD', head]);
  git(to, ['read-tree', '--reset', '-u', base]);
  git(to, ['read-tree', 'HEAD']); // what was uncommitted is uncommitted again
  return { head, branch, base, heads: headsOf(from) };
}

const ignoredDirs = (dir) => git(dir, ['ls-files', '-z', '-o', '-i', '--exclude-standard', '--directory']).split('\0').filter(Boolean);

function create(repo, dir) {
  const partial = `${dir}.partial`;
  fs.rmSync(partial, { recursive: true, force: true });
  const base = [];
  const deps = [];
  for (const rel of repos(repo)) {
    const from = path.join(repo, rel);
    const to = path.join(partial, rel);
    base.push({ path: rel, ...cloneRepo(from, to) });
    for (const d of ignoredDirs(from)) {
      if (DEPS.test(d)) deps.push(path.join(rel, d).replace(/[\\/]$/, ''));
      else if (BUILT.test(d) && !d.includes('node_modules/')) fs.cpSync(path.join(from, d), path.join(to, d), { recursive: true, verbatimSymlinks: true });
    }
  }
  if (base.length > 1) {
    git(partial, ['submodule', 'init', '-q', '--', ...base.slice(1).map((b) => b.path)]);
    git(partial, ['submodule', 'absorbgitdirs']);
    // init copied .gitmodules' urls; the submodules keep the remotes they really have.
  }
  for (const d of [...deps, ...DATA]) fs.mkdirSync(path.join(partial, d), { recursive: true }); // mount points
  for (const f of LOCAL) if (textOf(path.join(repo, f)) !== null) fs.copyFileSync(path.join(repo, f), path.join(partial, f));
  // Fill git's stat cache, or every git call in the box, the guard's check of each
  // tool call included, reads all files again.
  for (const b of base) maybe(path.join(partial, b.path), ['update-index', '-q', '--refresh']);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.renameSync(partial, dir);
  return { repo, created: new Date().toISOString(), untouched: newestChange(dir), base, deps };
}

/** The latest ctime below `dir`. The kernel sets it on every change; no program can set it back. */
function newestChange(dir) {
  let newest = fs.lstatSync(dir).ctimeMs;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    newest = Math.max(newest, e.isDirectory() ? newestChange(p) : fs.lstatSync(p).ctimeMs);
  }
  return newest;
}

/** Is the checkout still what the copy was made from? */
function sameAsCheckout(state, dir) {
  if (LOCAL.some((f) => textOf(path.join(state.repo, f)) !== textOf(path.join(dir, f)))) return false;
  const now = repos(state.repo);
  return now.length === state.base.length && state.base.every((b, i) => {
    const live = path.join(state.repo, b.path);
    return now[i] === b.path && git(live, ['rev-parse', 'HEAD']) === b.head && maybe(live, ['symbolic-ref', '--quiet', '--short', 'HEAD']) === b.branch
      && JSON.stringify(headsOf(live)) === JSON.stringify(b.heads)
      && git(live, ['rev-parse', `${snapshotCommit(live)}^{tree}`]) === git(live, ['rev-parse', `${b.base}^{tree}`]);
  });
}

const readState = (p) => { try { return JSON.parse(fs.readFileSync(p.state, 'utf8')); } catch { return null; } };
function writeState(p, state) {
  const tmp = `${p.state}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, p.state);
}

/** One launch, apply or discard at a time. */
function locked(p, fn) {
  const lock = `${p.dir}.lock`;
  fs.mkdirSync(p.root, { recursive: true, mode: 0o700 });
  for (let i = 0; ; i++) {
    try { fs.mkdirSync(lock); break; } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      const age = Date.now() - fs.statSync(lock, { throwIfNoEntry: false })?.mtimeMs;
      if (age > 10 * 60_000) { fs.rmSync(lock, { recursive: true, force: true }); continue; }
      if (i > 240) throw new Error(`the agent copy is in use by another command (${lock})`);
      spawnSync('sleep', ['0.5']);
    }
  }
  try { return fn(); } finally { fs.rmSync(lock, { recursive: true, force: true }); }
}

/**
 * The copy for a new box. `engine`: { bin, image, args } to run the exporter and to
 * see whether a box is using the copy. Returns { dir, deps, kept } — kept: why an
 * existing copy was used again ('changes' | 'in use'), or null for a fresh one.
 */
export function openCheckout(repo, engine, opts = {}) {
  const p = checkoutPaths(repo, opts);
  return locked(p, () => {
    const state = readState(p);
    if (state && isDir(p.dir)) {
      const kept = inUse(p, engine) ? 'in use' : state.untouched !== newestChange(p.dir) && compare(p, state, engine).any ? 'changes' : null;
      if (kept || (state.untouched && sameAsCheckout(state, p.dir))) { lease(p); return { dir: p.dir, key: p.key, deps: state.deps, kept: kept || null }; }
    } else if (isDir(p.dir)) {
      throw new Error(`${p.dir} has no record of what it was made from. Look at it, then remove it: it may hold an agent's work`);
    }
    const fresh = create(repo, p.dir);
    writeState(p, fresh);
    lease(p);
    return { dir: p.dir, key: p.key, deps: fresh.deps, kept: null, fresh: true };
  });
}

/** A launcher holds the copy from before its box exists until it exits. */
const leaseFile = (p, pid) => `${p.dir}.lease.${pid}`;
const lease = (p) => fs.writeFileSync(leaseFile(p, process.pid), '');
export function closeCheckout(repo, opts = {}) {
  fs.rmSync(leaseFile(checkoutPaths(repo, opts), process.pid), { force: true });
}

/**
 * A VM-backed engine looks up each file of a new folder slowly the first time (some
 * 20 s for coding), and the agent's first tool call would wait for it. Do it in the
 * background while the box starts; the engine keeps what it learned for every container.
 */
export function warmUp(dir, engine) {
  const child = spawn(engine.bin, ['run', '--rm', '--network', 'none', ...engine.args, '--entrypoint', 'sh', '-v', `${dir}:/copy:ro`, engine.image,
    '-c', 'find /copy -name objects -prune -o -print0 | xargs -0 -n 100 -P 16 stat >/dev/null'], { stdio: 'ignore', detached: true });
  child.on('error', () => {});
  child.unref();
  return child;
}

function inUse(p, engine) {
  const prefix = path.basename(leaseFile(p, ''));
  for (const name of fs.readdirSync(p.root).filter((n) => n.startsWith(prefix))) {
    const pid = Number(name.slice(prefix.length));
    if (pid === process.pid) continue;
    try { process.kill(pid, 0); return true; } catch (err) {
      if (err.code === 'EPERM') return true;
      fs.rmSync(path.join(p.root, name), { force: true });
    }
  }
  const res = spawnSync(engine.bin, ['ps', '-q', '--filter', `label=coding.box.checkout=${p.key}`], { encoding: 'utf8' });
  if (res.status !== 0) throw new Error(`cannot tell whether a box uses the agent copy: ${(res.stderr || '').trim()}`);
  return Boolean(res.stdout.trim());
}

/** Folders of the checkout mounted read-only into the copy: dependencies and data. */
export function sharedMounts(repo, deps) {
  return [...deps, ...DATA].map((d) => path.join(repo, d)).filter(isDir);
}

/** Export the copy and fetch it into the checkout under refs/coding-box/. The data is the agent's: checked, never trusted. */
function importWork(p, state, engine) {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'coding-checkout-export-'));
  try {
    const spec = state.base.map((b) => ({ path: b.path, heads: [...new Set([b.head, b.base, ...Object.values(b.heads)])] }));
    const res = spawnSync(engine.bin, ['run', '--rm', '--network', 'none', ...engine.args, '--entrypoint', 'node',
      '-v', `${p.dir}:/copy`, '-v', `${out}:/out`, '-v', `${EXPORTER}:/export.mjs:ro`, engine.image, '/export.mjs', '/copy', '/out', JSON.stringify(spec)], { encoding: 'utf8' });
    if (res.status !== 0) throw new Error(`reading the agent copy failed: ${(res.stderr || res.error?.message || '').split('\n').map((l) => l.trim()).filter((l) => /^(fatal|error|Error)\b/.test(l)).slice(0, 4).join('; ') || 'no reason given'}`);
    const exported = JSON.parse(fs.readFileSync(path.join(out, 'export.json'), 'utf8'));
    return state.base.map((b, i) => {
      const e = exported[i];
      const heads = Object.entries(e?.heads || {});
      if (e?.path !== b.path || !SHA.test(e.head) || !SHA.test(e.work) || (e.branch !== null && !BRANCH.test(e.branch))
        || heads.some(([n, s]) => !BRANCH.test(n) || !SHA.test(s))) throw new Error(`the agent copy of ${b.path || 'coding'} reported something unexpected`);
      const live = path.join(state.repo, b.path);
      for (const old of git(live, ['for-each-ref', '--format=%(refname)', `${REF}/heads`, `${REF}/work`]).split('\n').filter(Boolean)) git(live, ['update-ref', '-d', old]);
      // fsckObjects refuses trees that write into .git, whatever the spelling.
      git(live, ['-c', 'fetch.fsckObjects=true', 'fetch', '-q', '--no-recurse-submodules', '--no-tags', '--no-write-fetch-head', path.join(out, `${i}.bundle`), `+refs/heads/*:${REF}/heads/*`, `+${REF}/work:${REF}/work`]);
      if (git(live, ['rev-parse', `${REF}/work`]) !== e.work) throw new Error('the bundle does not hold what the export named');
      git(live, ['cat-file', '-e', `${e.head}^{commit}`]);
      return { path: b.path, head: e.head, branch: e.branch, work: e.work, heads: e.heads };
    });
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
}

/** [{ path, mode, removed }] between two commits' trees; mode is the new side's. */
function changedPaths(dir, a, b) {
  const f = git(dir, ['diff-tree', '-r', '-z', '--no-renames', '--raw', a, b], { raw: true }).toString('utf8').split('\0').filter(Boolean);
  const out = [];
  for (let i = 0; i + 1 < f.length; i += 2) {
    const [, mode, , , status] = f[i].slice(1).split(' ');
    out.push({ path: f[i + 1], mode, removed: status === 'D', link: mode === '160000' || f[i].startsWith(':160000') });
  }
  return out;
}

const isAncestor = (dir, a, b) => maybe(dir, ['merge-base', '--is-ancestor', a, b]) !== null;

/** What the agent changed, and whether the checkout can take it as it is. */
function compare(p, state, engine) {
  const work = importWork(p, state, engine);
  const reasons = [];
  const parts = state.base.map((b, i) => {
    const w = work[i];
    const live = path.join(state.repo, b.path);
    const name = b.path || 'coding';
    const files = changedPaths(live, b.base, w.work).filter((f) => !f.link || !state.base.some((x) => x.path === f.path));
    const branches = Object.entries(w.heads).filter(([n, sha]) => b.heads[n] !== sha).map(([n, sha]) => ({ name: n, sha }));
    const moved = w.head !== b.head || w.branch !== b.branch;
    if (files.length || branches.length || moved) {
      const now = { head: git(live, ['rev-parse', 'HEAD']), branch: maybe(live, ['symbolic-ref', '--quiet', '--short', 'HEAD']), heads: headsOf(live) };
      if (now.head !== b.head || now.branch !== b.branch) reasons.push(`${name}: the checkout has moved to ${now.branch ?? now.head.slice(0, 9)} (${now.head.slice(0, 9)}) since the copy was made`);
      const mine = new Set(changedPaths(live, b.base, snapshotCommit(live)).map((f) => f.path));
      const both = files.filter((f) => mine.has(f.path)).map((f) => f.path);
      if (both.length) reasons.push(`${name}: changed on both sides: ${both.slice(0, 5).join(', ')}${both.length > 5 ? ` and ${both.length - 5} more` : ''}`);
      if (!isAncestor(live, b.head, w.head)) reasons.push(`${name}: the agent's branch does not continue from yours`);
      for (const x of branches) if (now.heads[x.name] && now.heads[x.name] !== x.sha && !isAncestor(live, now.heads[x.name], x.sha)) reasons.push(`${name}: branch ${x.name} differs on both sides`);
      if (files.some((f) => f.link)) reasons.push(`${name}: a repository inside the project was added or removed`);
    }
    return { ...w, name, live, base: b, files, branches, moved };
  });
  return { parts, any: parts.some((x) => x.files.length || x.branches.length || x.moved), reasons };
}

export function pending(repo, engine, opts = {}) {
  const p = checkoutPaths(repo, opts);
  const state = readState(p);
  if (!state || !isDir(p.dir)) return null;
  const c = locked(p, () => compare(p, state, engine));
  return c.any ? c : null;
}

/** Text an agent wrote, for your terminal: no control characters. */
export const printable = (s) => String(s).replace(/[^\n\t\x20-\x7e\u00a0-\uffff]/g, '?').replace(/[\u202a-\u202e\u2066-\u2069]/g, '?');

export function describe(c, { diff = false } = {}) {
  const lines = [];
  for (const x of c.parts) {
    if (!x.files.length && !x.branches.length && !x.moved) continue;
    lines.push(`${x.name}${x.branch ? ` (${x.branch})` : ''}`);
    const log = git(x.live, ['log', '--no-color', '--format=  %h %s', '-n', '30', ...x.branches.map((b) => b.sha), x.head, '--not', ...Object.values(x.base.heads), x.base.head]);
    if (log) lines.push(log);
    if (x.files.length) lines.push(git(x.live, ['diff', '--no-color', '--no-ext-diff', '--no-textconv', diff ? '-p' : '--stat=100', x.base.base, x.work]).split('\n').map((l) => (diff ? l : `  ${l.trim()}`)).join('\n'));
  }
  return printable(lines.join('\n'));
}

/** Write the changed files into the checkout. git refuses paths that lead through a symlink. */
function writeFiles(x) {
  for (const f of x.files.filter((y) => y.removed)) {
    const full = path.join(x.live, f.path);
    const parent = path.dirname(full);
    if (!fs.existsSync(parent) || path.relative(fs.realpathSync(x.live), fs.realpathSync(parent)) !== path.relative(x.live, parent)) continue;
    fs.rmSync(full, { force: true });
    for (let d = parent; d !== x.live; d = path.dirname(d)) { try { fs.rmdirSync(d); } catch { break; } }
  }
  const put = x.files.filter((y) => !y.removed && !y.link);
  if (!put.length) return;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'coding-copy-'));
  try {
    const env = { GIT_INDEX_FILE: path.join(tmp, 'index') };
    git(x.live, ['read-tree', x.work], { env });
    git(x.live, ['checkout-index', '-f', '-z', '--stdin'], { env, input: `${put.map((f) => f.path).join('\0')}\0` });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * Bring the agent's work into the checkout. `seen`: the result you showed the user;
 * if the copy changed since, nothing is applied. Returns { mode: 'applied' |
 * 'branches', branches, parts }.
 */
export function apply(repo, engine, { seen = null, ...opts } = {}) {
  const p = checkoutPaths(repo, opts);
  return locked(p, () => {
    const state = readState(p);
    if (!state) throw new Error('there is no agent copy');
    const c = compare(p, state, engine);
    if (seen && c.parts.some((x, i) => git(x.live, ['rev-parse', `${x.work}^{tree}`]) !== seen.trees[i] || JSON.stringify(x.heads) !== seen.heads[i])) {
      throw new Error('the agent changed something while you were looking; run the command again');
    }
    const parts = c.parts.filter((x) => x.files.length || x.branches.length || x.moved);
    const branches = [];
    if (!c.reasons.length) {
      for (const x of [...parts].reverse()) { // submodules before the repo that points at them
        git(x.live, ['update-ref', `${REF}/before`, snapshotCommit(x.live)]);
        writeFiles(x);
        for (const b of x.branches) git(x.live, ['update-ref', '-m', 'agent box', `refs/heads/${b.name}`, b.sha]);
        if (x.branch) { if (x.branch !== x.base.branch) git(x.live, ['symbolic-ref', '-m', 'agent box', 'HEAD', `refs/heads/${x.branch}`]); } else git(x.live, ['update-ref', '--no-deref', '-m', 'agent box', 'HEAD', x.head]);
        if (x.moved) git(x.live, ['read-tree', 'HEAD']);
        maybe(x.live, ['update-index', '-q', '--refresh']);
      }
    } else {
      for (const x of parts) {
        const give = (name, sha) => {
          let n = `box/${name}`;
          for (let i = 2; maybe(x.live, ['rev-parse', '--verify', '--quiet', `refs/heads/${n}`]) && !isAncestor(x.live, `refs/heads/${n}`, sha); i++) n = `box/${name}-${i}`;
          git(x.live, ['update-ref', '-m', 'agent box', `refs/heads/${n}`, sha]);
          branches.push({ repo: x.name, name: n });
        };
        for (const b of x.branches) give(b.name, b.sha);
        if (!x.branch && x.head !== x.base.head) give('detached', x.head);
        if (changedPaths(x.live, x.head, x.work).length) give('uncommitted', x.work);
      }
    }
    // From here on, "changed" means changed after this.
    writeState(p, { ...state, untouched: null, base: c.parts.map((x) => { git(x.live, ['update-ref', `${REF}/base`, x.work]); return { path: x.path, head: x.head, branch: x.branch, base: x.work, heads: { ...x.base.heads, ...x.heads } }; }) });
    return { mode: c.reasons.length ? 'branches' : 'applied', reasons: c.reasons, branches, parts };
  });
}

/** For apply({ seen }). */
export const fingerprint = (c) => ({ trees: c.parts.map((x) => git(x.live, ['rev-parse', `${x.work}^{tree}`])), heads: c.parts.map((x) => JSON.stringify(x.heads)) });

/** Forget the agent's work: the next box starts from the checkout again. */
export function discard(repo, engine, opts = {}) {
  const p = checkoutPaths(repo, opts);
  return locked(p, () => {
    if (inUse(p, engine)) throw new Error('a box is using the agent copy; quit it first');
    fs.rmSync(p.dir, { recursive: true, force: true });
    fs.rmSync(p.state, { force: true });
  });
}
