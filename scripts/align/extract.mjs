#!/usr/bin/env node
// scripts/align/extract.mjs — generate the standalone align package from coding
// (source alignment A5). Driven by align/manifest.yaml.
//
//   node scripts/align/extract.mjs --out <dir>     extract + verify into a new or empty dir
//   node scripts/align/extract.mjs --check <dir>   extract to a temp dir, diff with <dir> (exit 1 on drift)
//   --pack           also build the npm tarball into the tree's parent dir (--out only)
//   --no-smoke       skip the install check (tests, npm pack, global install, align doctor)
//
// Pipeline: select (files, tests, copy) → overlay → build (the review page → ui/) (must not shadow) → provenance
// (EXTRACTED.json: coding commit + a hash per file, no timestamps, so two
// extractions of one commit are identical) → verify (closed imports, no packages,
// computed sites accounted for, no unreached code) → smoke (the shipped tests,
// `npm pack`, a global install into a temp prefix, `align help` and `align doctor`).
// The import scanner is glass's (scripts/glass/import-graph.mjs).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { createRequire, isBuiltin } from 'node:module';
import { fileURLToPath } from 'node:url';

import { scanSource, resolveRelative } from '../glass/import-graph.mjs';

const require = createRequire(import.meta.url);
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DEFAULT_MANIFEST = path.join(REPO, 'align', 'manifest.yaml');
const PROVENANCE = 'EXTRACTED.json';
const isCode = (rel) => /\.(?:mjs|cjs|js)$/.test(rel) || rel.startsWith('bin/');

export class ExtractError extends Error {
  constructor(errors) {
    super(`align extract failed:\n  - ${errors.join('\n  - ')}`);
    this.errors = errors;
  }
}

export function loadManifest(file = DEFAULT_MANIFEST) {
  const yaml = require('../../lib/features/vendor/js-yaml.cjs');
  const m = yaml.load(fs.readFileSync(file, 'utf8')) || {};
  return {
    roots: m.roots || [],
    files: m.files || [],
    tests: m.tests || [],
    copy: m.copy || [],
    computed: m.computed || [],
    overlay: m.overlay ? path.resolve(path.dirname(file), '..', m.overlay) : null,
    build: m.build || [],
  };
}

function walk(dir, base = dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === '.git' || e.name === 'node_modules') continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p, base));
    else out.push(path.relative(base, p).split(path.sep).join('/'));
  }
  return out.sort();
}

function copyFile(from, to) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(from, to);
  fs.chmodSync(to, fs.statSync(from).mode & 0o777);
}

const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

function codingCommit(repo) {
  try {
    return execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  } catch {
    return 'unknown';
  }
}

/** Copy everything the manifest names into `out` (new or empty). Returns the file list. */
export function select(manifest, out, { repo = REPO } = {}) {
  const errors = [];
  const placed = new Map(); // rel path in tree → where it came from
  const put = (fromRel, toRel) => {
    const from = path.join(repo, fromRel);
    if (!fs.existsSync(from)) { errors.push(`${fromRel}: listed in the manifest but not in coding`); return; }
    if (placed.has(toRel)) { errors.push(`${toRel}: listed twice`); return; }
    copyFile(from, path.join(out, toRel));
    placed.set(toRel, fromRel);
  };
  for (const f of [...manifest.files, ...manifest.tests]) put(f, f);
  for (const c of manifest.copy) put(c.from, c.to);
  if (manifest.overlay) {
    for (const rel of walk(manifest.overlay)) {
      if (placed.has(rel)) { errors.push(`overlay ${rel} would shadow ${placed.get(rel)}`); continue; }
      copyFile(path.join(manifest.overlay, rel), path.join(out, rel));
      placed.set(rel, `overlay:${rel}`);
    }
  }
  for (const b of manifest.build ?? []) {
    const dir = path.join(repo, b.dir);
    const r = spawnSync('npm', ['run', '--silent', b.script], { cwd: dir, encoding: 'utf8' });
    if (r.status !== 0) { errors.push(`build ${b.dir} ${b.script}: ${(r.stderr || r.stdout).trim().split('\n').slice(-5).join(' / ')}`); continue; }
    const from = path.join(dir, b.from);
    for (const rel of walk(from)) {
      const to = `${b.to}/${rel}`;
      if (placed.has(to)) { errors.push(`build output ${to} would shadow ${placed.get(to)}`); continue; }
      copyFile(path.join(from, rel), path.join(out, to));
      placed.set(to, `build:${b.dir}/${b.from}/${rel}`);
    }
  }
  if (errors.length) throw new ExtractError(errors);
  return [...placed.keys()].sort();
}

export function writeProvenance(out, { repo = REPO } = {}) {
  const files = {};
  for (const rel of walk(out)) if (rel !== PROVENANCE) files[rel] = sha256(path.join(out, rel));
  const pkg = JSON.parse(fs.readFileSync(path.join(out, 'package.json'), 'utf8'));
  const doc = { name: pkg.name, version: pkg.version, from: { coding: codingCommit(repo) }, generator: 'coding/scripts/align/extract.mjs', files };
  fs.writeFileSync(path.join(out, PROVENANCE), `${JSON.stringify(doc, null, 2)}\n`);
  return doc;
}

/** Closed imports, no packages, computed sites as declared, no unreached code. */
export function verify(manifest, out) {
  const errors = [];
  const inTree = new Set(walk(out));
  const seen = new Set();
  const computedAt = new Map();
  const drain = (queue) => {
    while (queue.length) {
      const rel = queue.shift();
      if (seen.has(rel) || !inTree.has(rel)) continue;
      seen.add(rel);
      if (!isCode(rel)) continue;
      const file = path.join(out, rel);
      for (const ref of scanSource(fs.readFileSync(file, 'utf8'))) {
        if (ref.computed) { computedAt.set(rel, (computedAt.get(rel) ?? 0) + 1); continue; }
        if (ref.spec.startsWith('.')) {
          const target = resolveRelative(file, ref.spec);
          const t = target && path.relative(out, target).split(path.sep).join('/');
          if (!t || t.startsWith('..')) errors.push(`${rel}:${ref.line} imports ${ref.spec}, which is not in the package — add it to align/manifest.yaml`);
          else queue.push(t);
        } else if (!isBuiltin(ref.spec)) {
          errors.push(`${rel}:${ref.line} imports the package ${ref.spec}: align has no dependencies`);
        }
      }
    }
  };
  for (const r of [...manifest.roots, ...manifest.tests]) if (!inTree.has(r)) errors.push(`root ${r} is not in the tree`);
  drain([...manifest.roots, ...manifest.tests]);
  // what the computed sites reach is reached too
  const targets = [];
  for (const c of manifest.computed) {
    for (const t of c.targets || []) {
      if (!inTree.has(t)) errors.push(`computed import: ${c.file} reaches ${t}, which is not in the tree`);
      else targets.push(t);
    }
  }
  drain(targets);
  for (const c of manifest.computed) {
    const n = computedAt.get(c.file) ?? 0;
    if (n !== c.sites) errors.push(`computed import: ${c.file} has ${n} site(s), the manifest says ${c.sites}`);
    computedAt.delete(c.file);
  }
  for (const [file, n] of computedAt) errors.push(`computed import: ${file} has ${n} site(s) the manifest does not account for`);
  const built = (rel) => (manifest.build ?? []).some((b) => rel.startsWith(`${b.to}/`));
  for (const b of manifest.build ?? []) if (!inTree.has(`${b.to}/index.html`)) errors.push(`build ${b.dir}: ${b.to}/index.html is missing`);
  for (const rel of inTree) if (isCode(rel) && !built(rel) && !seen.has(rel)) errors.push(`${rel} is in the package but nothing imports it`);
  if (errors.length) throw new ExtractError(errors);
  return { reached: [...seen].sort() };
}

/** The install check: shipped tests, npm pack, a global install into a temp prefix, align help + doctor. */
export function smoke(out, { node = process.execPath, packTo = null } = {}) {
  const errors = [];
  const tests = spawnSync(node, ['--test', ...walk(out).filter((f) => /^tests\/.*\.test\.mjs$/.test(f))], { cwd: out, encoding: 'utf8' });
  if (tests.status !== 0) errors.push(`the shipped tests fail:\n${(tests.stdout + tests.stderr).split('\n').filter((l) => /✖|not ok|Error/.test(l)).slice(0, 20).join('\n')}`);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'align-smoke-'));
  try {
    const packDir = packTo ?? tmp;
    const pack = spawnSync('npm', ['pack', '--json', '--pack-destination', packDir], { cwd: out, encoding: 'utf8' });
    if (pack.status !== 0) throw new ExtractError([...errors, `npm pack: ${pack.stderr.trim()}`]);
    const tgz = path.join(packDir, JSON.parse(pack.stdout)[0].filename);
    const prefix = path.join(tmp, 'prefix');
    const inst = spawnSync('npm', ['install', '-g', '--offline', '--no-audit', '--no-fund', '--prefix', prefix, tgz], { encoding: 'utf8' });
    if (inst.status !== 0) throw new ExtractError([...errors, `npm install -g ${tgz}: ${inst.stderr.trim()}`]);
    const bin = path.join(prefix, process.platform === 'win32' ? 'align.cmd' : 'bin/align');
    const help = spawnSync(bin, ['help'], { encoding: 'utf8', cwd: tmp });
    if (help.status !== 0 || !/usage: align/.test(help.stdout)) errors.push(`installed align help: exit ${help.status} ${help.stderr}`);
    const doc = spawnSync(bin, ['doctor'], { encoding: 'utf8', cwd: tmp, env: { ...process.env, RAPID_LLM_PROXY_URL: 'http://127.0.0.1:9' } });
    if (!/✓ node/.test(doc.stdout)) errors.push(`installed align doctor did not run:\n${doc.stdout}${doc.stderr}`);
    if (errors.length) throw new ExtractError(errors);
    return { tgz: packTo ? tgz : null, tests: (tests.stdout.match(/^ℹ pass (\d+)/m) ?? [])[1] };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

export function extract(out, { manifestFile = DEFAULT_MANIFEST, repo = REPO } = {}) {
  if (fs.existsSync(out) && fs.readdirSync(out).length) throw new ExtractError([`${out} is not empty`]);
  fs.mkdirSync(out, { recursive: true });
  const manifest = loadManifest(manifestFile);
  select(manifest, out, { repo });
  const provenance = writeProvenance(out, { repo });
  verify(manifest, out);
  return { manifest, provenance };
}

/**
 * Differences between two trees (ignoring .git): stray, missing, changed.
 * EXTRACTED.json is left out: it names the coding commit, which moves with every
 * commit; the files it lists are compared one by one.
 */
export function diffTrees(want, have) {
  const a = new Set(walk(want).filter((f) => f !== PROVENANCE));
  const b = new Set(walk(have).filter((f) => f !== PROVENANCE));
  const out = [];
  for (const f of a) if (!b.has(f)) out.push(`missing: ${f}`);
  for (const f of b) if (!a.has(f)) out.push(`stray: ${f}`);
  for (const f of a) if (b.has(f) && sha256(path.join(want, f)) !== sha256(path.join(have, f))) out.push(`changed: ${f}`);
  return out.sort();
}

async function main(argv) {
  const arg = (k) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; };
  const say = (s) => process.stdout.write(`${s}\n`);
  try {
    if (arg('--out')) {
      const out = path.resolve(arg('--out'));
      const { provenance } = extract(out);
      say(`extracted ${Object.keys(provenance.files).length} files from coding@${provenance.from.coding.slice(0, 9)} → ${out} (align ${provenance.version}; imports closed)`);
      if (!argv.includes('--no-smoke')) {
        const s = smoke(out, { packTo: argv.includes('--pack') ? path.dirname(out) : null });
        say(`install check: ${s.tests} shipped tests pass; npm pack, global install, align help and doctor ok${s.tgz ? ` → ${s.tgz}` : ''}`);
      }
      return 0;
    }
    if (arg('--check')) {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'align-check-'));
      try {
        extract(path.join(tmp, 'align'));
        const d = diffTrees(path.join(tmp, 'align'), path.resolve(arg('--check')));
        if (d.length) { say(`drift (${d.length}):\n  ${d.join('\n  ')}`); return 1; }
        say('no drift');
        return 0;
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    }
    say('usage: node scripts/align/extract.mjs --out <dir> [--pack] [--no-smoke] | --check <dir>');
    return 1;
  } catch (err) {
    process.stderr.write(`${err.message}\n`);
    return 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
