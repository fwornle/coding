/**
 * What the HOST runs or obeys in a project a boxed agent can write to.
 *
 * The box contains the agent, not the files it leaves behind: a git hook, a git
 * setting that names a command, an editor task or an agent's settings file is
 * executed later by a trusted program outside. Three measures:
 *
 *   projectMounts()  the known ones, mounted read-only over the writable project.
 *                    A mount point cannot be renamed, but its parent can, so
 *                    `.git` (and `.claude`, `.coding`) is mounted again, writable,
 *                    to pin it in place.
 *   watchGitDirs()   `.git/commondir` sends git to ANOTHER directory for config
 *                    and hooks, and an absent file cannot be mounted over. It is
 *                    never legitimate in a main git directory: removed on sight.
 *   snapshot()/changes()  everything else is reported when the box exits.
 *
 * Runs on the host and never starts git there. Symlinks are never followed.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const SKIP = new Set(['node_modules', '.git', 'dist', '.data', 'site', '.venv']);
const NESTED_DEPTH = 4;
const MAX_FILE = 1024 * 1024;

const lstat = (p) => { try { return fs.lstatSync(p); } catch { return null; } };
const isDir = (p) => Boolean(lstat(p)?.isDirectory());
const isFile = (p) => Boolean(lstat(p)?.isFile());
const list = (d) => { try { return fs.readdirSync(d, { withFileTypes: true }); } catch { return []; } };

/** Submodule git directories under `<gitDir>/modules`, at any nesting. */
function moduleGitDirs(gitDir) {
  const found = [];
  const walk = (dir, depth) => {
    if (depth > 6) return;
    for (const e of list(dir)) {
      if (!e.isDirectory()) continue;
      const p = path.join(dir, e.name);
      if (isFile(path.join(p, 'HEAD')) && isDir(path.join(p, 'objects'))) {
        found.push(p);
        if (isDir(path.join(p, 'modules'))) walk(path.join(p, 'modules'), depth + 1);
      } else walk(p, depth + 1);
    }
  };
  walk(path.join(gitDir, 'modules'), 0);
  return found;
}

/** The project's git directory, its submodules' and the learning repo's (`.coding`). */
export function gitDirs(workspace) {
  const dirs = [];
  for (const d of [path.join(workspace, '.git'), path.join(workspace, '.coding', '.git')]) {
    if (isDir(path.dirname(d)) && isDir(d)) dirs.push(d, ...moduleGitDirs(d));
  }
  return dirs;
}

/** Tool settings a host program obeys: read-only in the box when they exist. */
const LOCKED = ['.vscode', '.idea', '.devcontainer', '.husky', '.envrc', '.mcp.json',
  '.claude/settings.json', '.claude/settings.local.json'];

/**
 * [{ path, mode }] to mount over the project, parents first. Creates a missing
 * hooks directory (empty, as `git init` does): without one there is nothing to lock.
 */
export function projectMounts(workspace) {
  const out = new Map();
  const add = (p, mode) => { if (!out.has(p)) out.set(p, mode); };
  const pinParents = (p) => {
    const parts = path.relative(workspace, path.dirname(p)).split(path.sep).filter(Boolean);
    let dir = workspace;
    for (const part of parts) { dir = path.join(dir, part); add(dir, 'rw'); }
  };
  for (const dir of gitDirs(workspace)) {
    pinParents(dir);
    add(dir, 'rw');
    const hooks = path.join(dir, 'hooks');
    if (!lstat(hooks)) { try { fs.mkdirSync(hooks); } catch { /* reported by changes() if one appears */ } }
    if (isDir(hooks)) add(hooks, 'ro');
    for (const f of ['config', 'config.worktree']) if (isFile(path.join(dir, f))) add(path.join(dir, f), 'ro');
  }
  for (const rel of LOCKED) {
    const p = path.join(workspace, rel);
    if (!isDir(path.dirname(p)) || !(isDir(p) || isFile(p))) continue;
    pinParents(p);
    add(p, 'ro');
  }
  return [...out].map(([p, mode]) => ({ path: p, mode }));
}

/** The coding repo's env files with secrets (never the committed examples and port lists). */
export function secretEnvFiles(codingRepo) {
  return list(codingRepo)
    .filter((e) => e.isFile() && /^\.env(\.|$)/.test(e.name) && !/\.(example|sample|template|ports)$/.test(e.name))
    .map((e) => path.join(codingRepo, e.name));
}

/** Remove a planted `commondir`; returns the paths removed. */
export function removeRedirects(dirs) {
  const removed = [];
  for (const dir of dirs) {
    const f = path.join(dir, 'commondir');
    if (!lstat(f)) continue;
    try { fs.rmSync(f, { recursive: true, force: true }); removed.push(f); } catch { /* next tick */ }
  }
  return removed;
}

/** Check every `everyMs` while the box runs. Returns { stop() }; stop() checks once more. */
export function watchGitDirs(dirs, { onRemoved = () => {}, everyMs = 1000 } = {}) {
  const tick = () => { const r = removeRedirects(dirs); if (r.length) onRemoved(r); };
  tick();
  const timer = setInterval(tick, everyMs);
  timer.unref?.();
  return { stop() { clearInterval(timer); tick(); } };
}

const digest = (text) => createHash('sha256').update(text).digest('hex').slice(0, 16);

function fingerprint(p) {
  const st = lstat(p);
  if (!st) return null;
  if (st.isSymbolicLink()) { try { return `link:${fs.readlinkSync(p)}`; } catch { return 'link'; } }
  if (!st.isFile()) return null;
  if (st.size > MAX_FILE) return `size:${st.size}:${st.mtimeMs}`;
  try { return digest(fs.readFileSync(p)); } catch { return `size:${st.size}`; }
}

const REPORTED_FILES = ['.envrc', '.mcp.json', '.npmrc', '.yarnrc.yml', '.pre-commit-config.yaml', '.gitattributes', '.gitmodules',
  'Makefile', '.claude/settings.json', '.claude/settings.local.json'];
const REPORTED_DIRS = ['.vscode', '.idea', '.devcontainer', '.husky', '.cursor', '.claude/hooks', '.github/workflows', '.opencode', '.pi'];
/** Folders of the coding repo that host services run from. */
const SERVICE_DIRS = ['bin', 'lib', 'scripts', 'src'];

/** { files: Map(relative path → fingerprint), service: Map(relative path → size:mtime) } */
export function snapshot(workspace, { codingRepo = null } = {}) {
  const files = new Map();
  const rel = (p) => path.relative(workspace, p).split(path.sep).join('/');
  const put = (p) => { const f = fingerprint(p); if (f) files.set(rel(p), f); };
  const tree = (dir, depth = 0) => {
    if (lstat(dir)?.isSymbolicLink()) { put(dir); return; }
    for (const e of list(dir)) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { if (depth < 4 && e.name !== 'node_modules') tree(p, depth + 1); } else put(p);
    }
  };
  REPORTED_FILES.forEach((f) => put(path.join(workspace, f)));
  REPORTED_DIRS.forEach((d) => tree(path.join(workspace, d)));
  const gitState = (dir) => { ['config', 'config.worktree', 'commondir'].forEach((f) => put(path.join(dir, f))); tree(path.join(dir, 'hooks')); };
  gitDirs(workspace).forEach(gitState);
  // Any repository in the project: git enters nested ones by itself (submodules), and a
  // `.git` FILE names the directory whose config and hooks apply.
  const walk = (dir, depth) => {
    for (const e of list(dir)) {
      const p = path.join(dir, e.name);
      if (e.name === '.git') { if (e.isDirectory()) gitState(p); else put(p); continue; }
      if (e.name === 'package.json' && e.isFile()) {
        try { files.set(`${rel(p)} (scripts)`, digest(JSON.stringify(JSON.parse(fs.readFileSync(p, 'utf8')).scripts ?? {}))); } catch { /* not JSON */ }
      }
      if (e.isDirectory() && depth < NESTED_DEPTH && !SKIP.has(e.name)) walk(p, depth + 1);
    }
  };
  walk(workspace, 0);

  const service = new Map();
  if (codingRepo && path.resolve(codingRepo) === path.resolve(workspace)) {
    const code = (dir) => {
      for (const e of list(dir)) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) { if (e.name !== 'node_modules') code(p); continue; }
        const st = lstat(p);
        if (st) service.set(rel(p), `${st.size}:${st.mtimeMs}`);
      }
    };
    SERVICE_DIRS.forEach((d) => code(path.join(workspace, d)));
  }
  return { files, service };
}

const diff = (a, b) => [
  ...[...b].filter(([k, v]) => a.get(k) !== v).map(([k]) => ({ path: k, what: a.has(k) ? 'changed' : 'new' })),
  ...[...a.keys()].filter((k) => !b.has(k)).map((k) => ({ path: k, what: 'removed' })),
];

/** What changed between two snapshots: { files: [{ path, what }], service: number }. */
export function changes(before, after) {
  return { files: diff(before.files, after.files).sort((x, y) => x.path.localeCompare(y.path)), service: diff(before.service, after.service).length };
}

/** The exit report, or '' when there is nothing to say. */
export function report({ files, service }, max = 12) {
  const lines = [];
  // Agent-chosen names go to your terminal: printable ASCII only.
  const clean = (s) => s.replace(/[^\x20-\x7e]/g, '?').slice(0, 200);
  if (files.length) {
    lines.push('files your host tools act on changed while the box ran. Look at them before you use git, your editor or npm here:');
    for (const f of files.slice(0, max)) lines.push(`  ${f.what.padEnd(8)}${clean(f.path)}`);
    if (files.length > max) lines.push(`  … ${files.length - max} more`);
  }
  if (service) lines.push(`${service} file(s) in bin, lib, scripts or src changed: coding's host services run them after their next restart.`);
  return lines.join('\n');
}
