#!/usr/bin/env node
// scripts/align/extract.mjs — generate the standalone align package from coding
// (source alignment A5). Driven by align/manifest.yaml.
//
//   node scripts/align/extract.mjs --out <dir>     extract + verify into a new or empty dir
//   node scripts/align/extract.mjs --check <dir>   extract to a temp dir, diff with <dir> (exit 1 on drift)
//   node scripts/align/extract.mjs --target <name> --publish <checkout> [--dry-run]
//        extract, then a fresh branch from the target repo's base (a worktree of
//        that checkout; the checkout is untouched), the target's files, push, PR
//   node scripts/align/extract.mjs --target <name> --check <checkout>   drift of the generated files
//   --pack           also build the npm tarball into the tree's parent dir (--out only)
//   --no-smoke       skip the install check (tests, npm pack, global install, align doctor)
//
// Pipeline: select (files, tests, copy) → overlay (must not shadow) → build (the review page → align-ui/) → provenance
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
import { isMainModule } from '../../lib/utils/esm-cli.js';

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

// ── targets: where a published tree goes in another repo ─────────────────────

const TARGETS = path.join(REPO, 'align', 'targets');

export function loadTarget(name, root = TARGETS) {
  const dir = path.join(root, name);
  const file = path.join(dir, 'target.yaml');
  if (!fs.existsSync(file)) throw new ExtractError([`no target ${name} (align/targets/${name}/target.yaml)`]);
  const yaml = require('../../lib/features/vendor/js-yaml.cjs');
  return { name, dir, ...yaml.load(fs.readFileSync(file, 'utf8')) };
}

/** The skill with the target's frontmatter: name, version (the package's), description, then the target's keys. */
export function targetSkill(skillText, target, version) {
  const yaml = require('../../lib/features/vendor/js-yaml.cjs');
  const m = skillText.match(/^---\n([\s\S]*?)\n---\n?/);
  if (!m) throw new ExtractError(['the skill has no frontmatter']);
  const fm = yaml.load(m[1]) || {};
  const out = { name: fm.name, version, description: fm.description, ...(target.frontmatter ?? {}) };
  return `---\n${yaml.dump(out, { lineWidth: -1, quotingType: '"', forceQuotes: false })}---\n${skillText.slice(m[0].length)}`;
}

/**
 * The files a target gets, as { 'path in the target repo': Buffer }, from an
 * extracted package tree. Seed files and links are returned apart: they are
 * written only where nothing exists yet.
 */
export function targetTree(target, pkg, { date = new Date().toISOString().slice(0, 10) } = {}) {
  const version = JSON.parse(fs.readFileSync(path.join(pkg, 'package.json'), 'utf8')).version;
  const files = {};
  const excluded = (rel) => (target.exclude ?? []).some((e) => rel === e || rel.startsWith(e.endsWith('/') ? e : `${e}/`));
  for (const rel of walk(pkg)) if (!excluded(rel)) files[`${target.package}/${rel}`] = fs.readFileSync(path.join(pkg, rel));
  files[target.skill] = Buffer.from(targetSkill(fs.readFileSync(path.join(pkg, 'skills/align/SKILL.md'), 'utf8'), target, version));
  if (target.wiki) {
    const tpl = fs.readFileSync(path.join(target.dir, 'wiki.md'), 'utf8');
    files[target.wiki] = Buffer.from(tpl.replaceAll('{{date}}', date).replaceAll('{{version}}', version));
  }
  const seed = {};
  const seedDir = path.join(target.dir, 'seed');
  if (fs.existsSync(seedDir)) for (const rel of walk(seedDir)) seed[rel] = fs.readFileSync(path.join(seedDir, rel));
  return { version, files, seed, links: target.links ?? {} };
}

const WIKI_DATE = /^last_updated: .*$/m;

/** Differences between a target tree and a checkout of the target repo (the generated part only). */
export function diffTarget(target, tree, checkout) {
  const out = [];
  const want = new Set(Object.keys(tree.files));
  const pkgRoot = path.join(checkout, target.package);
  if (fs.existsSync(pkgRoot)) for (const rel of walk(pkgRoot)) if (!want.has(`${target.package}/${rel}`)) out.push(`stray: ${target.package}/${rel}`);
  for (const [rel, buf] of Object.entries(tree.files)) {
    const file = path.join(checkout, rel);
    if (!fs.existsSync(file)) { out.push(`missing: ${rel}`); continue; }
    let a = buf.toString('utf8');
    let b = fs.readFileSync(file, 'utf8');
    if (rel === target.wiki) { a = a.replace(WIKI_DATE, ''); b = b.replace(WIKI_DATE, ''); }
    if (rel.endsWith('/EXTRACTED.json')) { a = a.replace(/"coding": "[^"]*"/, ''); b = b.replace(/"coding": "[^"]*"/, ''); }
    if (a !== b) out.push(`changed: ${rel}`);
  }
  return out.sort();
}

/** Write a target tree into a checkout: generated files replace, seed and links only where absent. */
export function writeTarget(target, tree, checkout) {
  const pkgRoot = path.join(checkout, target.package);
  fs.rmSync(pkgRoot, { recursive: true, force: true });
  for (const [rel, buf] of Object.entries(tree.files)) {
    const to = path.join(checkout, rel);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.writeFileSync(to, buf);
  }
  fs.chmodSync(path.join(pkgRoot, 'bin/align'), 0o755);
  const seeded = [];
  for (const [rel, buf] of Object.entries(tree.seed)) {
    const to = path.join(checkout, rel);
    if (fs.existsSync(to)) continue;
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.writeFileSync(to, buf);
    seeded.push(rel);
  }
  for (const [rel, link] of Object.entries(tree.links)) {
    const at = path.join(checkout, rel);
    try { fs.lstatSync(at); continue; } catch { /* absent */ }
    fs.mkdirSync(path.dirname(at), { recursive: true });
    fs.symlinkSync(link, at);
    seeded.push(rel);
  }
  return seeded;
}

const gitIn = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();

/**
 * Publish: a fresh branch from origin/<base> in a worktree of `checkout` (the
 * checkout itself is untouched), the target tree written, one commit, push, PR.
 * Refuses when the skill changed but the package version did not (the target's
 * marketplace check would fail), and when nothing changed.
 */
export function publishTarget(target, pkg, checkout, { dryRun = false, say = () => {} } = {}) {
  const remote = gitIn(checkout, 'remote', 'get-url', 'origin');
  if (!remote.replace(/\.git$/, '').endsWith(target.repo.split('/').slice(1).join('/'))) {
    throw new ExtractError([`${checkout}'s origin is ${remote}, not ${target.repo}`]);
  }
  gitIn(checkout, 'fetch', '-q', 'origin', target.base);
  const tree = targetTree(target, pkg);
  const wt = fs.mkdtempSync(path.join(os.tmpdir(), 'align-publish-'));
  const coding = JSON.parse(fs.readFileSync(path.join(pkg, PROVENANCE), 'utf8')).from.coding.slice(0, 9);
  const branch = `align/publish-${tree.version}-${coding}`;
  try {
    gitIn(checkout, 'worktree', 'add', '-q', '--detach', wt, `origin/${target.base}`);
    const diff = diffTarget(target, tree, wt);
    if (!diff.length) { say(`${target.repo}: no change (align ${tree.version})`); return { changed: false, diff }; }
    const oldSkill = path.join(wt, target.skill);
    if (fs.existsSync(oldSkill) && diff.includes(`changed: ${target.skill}`)) {
      const was = fs.readFileSync(oldSkill, 'utf8').match(/^version: "?([\d.]+)"?$/m)?.[1];
      if (was === tree.version) throw new ExtractError([`the skill changed but align is still ${tree.version} there: bump align/overlay/package.json's version`]);
    }
    say(`${target.repo}: ${diff.length} change(s)\n  ${diff.join('\n  ')}`);
    if (dryRun) return { changed: true, diff, dryRun: true };
    gitIn(wt, 'switch', '-q', '-c', branch);
    const seeded = writeTarget(target, tree, wt);
    gitIn(wt, 'add', '-A', '--', target.package, target.skill, ...(target.wiki ? [target.wiki] : []), ...seeded);
    gitIn(wt, 'commit', '-q', '-m', `feat(align): align ${tree.version} from coding@${coding}\n\nGenerated by coding/scripts/align/extract.mjs — do not edit tools/align or .agents/skills/align by hand.`);
    gitIn(wt, 'push', '-q', '-u', 'origin', branch);
    const body = [
      `align ${tree.version}, extracted from coding@${coding} by \`scripts/align/extract.mjs\` (\`align/manifest.yaml\`, target \`align/targets/${target.name}\`).`,
      '', 'Changes:', ...diff.map((d) => `- ${d}`),
      ...(seeded.length ? ['', 'Seeded once (owned by this repo from now on):', ...seeded.map((x) => `- ${x}`)] : []),
      '', '`tools/align/`, `.agents/skills/align/` and `.wiki/tools/align.md` are generated: changes go to coding.',
    ].join('\n');
    const pr = spawnSync('gh', ['pr', 'create', '--base', target.base, '--head', branch, '--title', `feat(align): align ${tree.version}`, '--body-file', '-'], { cwd: wt, input: body, encoding: 'utf8' });
    if (pr.status !== 0) throw new ExtractError([`gh pr create: ${pr.stderr.trim()}`]);
    return { changed: true, diff, branch, pr: pr.stdout.trim(), seeded };
  } finally {
    try { gitIn(checkout, 'worktree', 'remove', '--force', wt); } catch { fs.rmSync(wt, { recursive: true, force: true }); }
  }
}

async function main(argv) {
  const arg = (k) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; };
  const say = (s) => process.stdout.write(`${s}\n`);
  try {
    if (arg('--target')) {
      const target = loadTarget(arg('--target'));
      const checkout = path.resolve(arg('--publish') ?? arg('--check') ?? '');
      if (!arg('--publish') && !arg('--check')) { say('--target needs --publish <checkout> [--dry-run] or --check <checkout>'); return 1; }
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'align-target-'));
      try {
        const pkg = path.join(tmp, 'align');
        extract(pkg);
        if (!argv.includes('--no-smoke')) smoke(pkg);
        if (arg('--check')) {
          const d = diffTarget(target, targetTree(target, pkg), checkout);
          if (d.length) { say(`drift (${d.length}):\n  ${d.join('\n  ')}`); return 1; }
          say('no drift');
          return 0;
        }
        const r = publishTarget(target, pkg, checkout, { dryRun: argv.includes('--dry-run'), say });
        if (r.pr) say(`→ ${r.pr}`);
        return 0;
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    }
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
    say('usage: node scripts/align/extract.mjs --out <dir> [--pack] [--no-smoke] | --check <dir> | --target <name> --publish <checkout> [--dry-run] | --target <name> --check <checkout>');
    return 1;
  } catch (err) {
    process.stderr.write(`${err.message}\n`);
    return 1;
  }
}

if (isMainModule(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
