#!/usr/bin/env node
// scripts/glass/extract.mjs — generate the glass tree from coding + rapid-llm-proxy.
//
//   --target bmw|public is required (glass/manifest.yaml targets:) with each of:
//   node scripts/glass/extract.mjs --out <dir>              extract + verify into an empty dir
//   node scripts/glass/extract.mjs --check <glass checkout> extract to a temp dir, diff (exit 1 on drift)
//   node scripts/glass/extract.mjs --publish <glass checkout, remote URL or host/owner/repo>
//        extract, then commit on a fresh branch from origin/main (in a temporary clone
//        of that checkout's origin — the checkout itself is untouched), push, open a PR;
//        when an extract PR is already open, update that one instead (one per target)
//   --check and --publish write the release notes into EXTRACTED.json as `release`:
//   what coding and the proxy changed since the previous release tag (see addReleaseNotes)
//   --node <path>   node binary for the build smoke (default: this one)
//
// Pipeline (glass/manifest.yaml drives every step): select → compile → rewrite →
// overlay → build (the UI bundle) → provenance → verify (closed imports, computed
// sites accounted for, no forbidden deps, builds: every module imports and the
// token DB round-trips with no node_modules). The glass repo is generated, never
// hand-edited.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { createRequire, isBuiltin } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { scanSource, stripComments, resolveRelative } from './import-graph.mjs';

/** This script's directory: vite-build.mjs sits beside it. */
const HERE = path.dirname(fileURLToPath(import.meta.url));

const require = createRequire(import.meta.url);
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DEFAULT_MANIFEST = path.join(REPO, 'glass', 'manifest.yaml');
const PROVENANCE = 'EXTRACTED.json';
const JS_FILE = /\.(?:mjs|cjs|js)$/;

const say = (line) => process.stdout.write(`${line}\n`);

export class ExtractError extends Error {
  constructor(errors) {
    super(`glass extract failed:\n  - ${errors.join('\n  - ')}`);
    this.errors = errors;
  }
}

export function loadManifest(file = DEFAULT_MANIFEST) {
  const yaml = require('../../lib/features/vendor/js-yaml.cjs');
  const m = yaml.load(fs.readFileSync(file, 'utf8')) || {};
  return {
    select: m.select || [],
    compile: m.compile || [],
    rewrite: m.rewrite || [],
    computed: m.computed || [],
    optional: m.optional || [],
    forbidden: { packages: m.forbidden?.packages || [], spawn: m.forbidden?.spawn || [] },
    overlay: m.overlay || null,
    build: m.build || [],
    copy: m.copy || [],
    sources: Object.keys(m.sources || {}),
    targets: m.targets || {},
  };
}

/**
 * One target of the manifest: where its tree is published, an overlay of its own,
 * rewrites applied after both overlays, and the deny scan its tree must pass.
 *
 * `private_overlay`: a directory OUTSIDE this repository (`~` expands) applied
 * after the target's own overlay. coding is public, so data that only one
 * target's users may see — an organisation's contract discount in
 * config/cost-defaults.json — cannot live in glass/targets/<t>; the manifest
 * names only where it is. Declared means required: a target whose private
 * overlay is missing does not extract, rather than publishing a build that
 * silently lacks it.
 *
 * `deny_values_from`: cost files (`~` expands) whose values this target's tree
 * must not contain — see billingValuePatterns. Required like a private overlay:
 * a public build is not published unchecked because the file is not here.
 */
export function targetOf(manifest, name) {
  const names = Object.keys(manifest.targets);
  if (!names.length) return null;
  if (!name) throw new ExtractError([`--target is required: ${names.join(' | ')}`]);
  const t = manifest.targets[name];
  if (!t) throw new ExtractError([`unknown target "${name}": ${names.join(' | ')}`]);
  return {
    name, remote: t.remote, overlay: t.overlay || null, rewrite: t.rewrite || [],
    privateOverlay: t.private_overlay ? t.private_overlay.replace(/^~(?=\/|$)/, os.homedir()) : null,
    deny: (t.deny || []).map((d) => new RegExp(d, 'i')), allow: t.allow || [],
    denyValuesFrom: (t.deny_values_from || []).map((f) => f.replace(/^~(?=\/|$)/, os.homedir())),
  };
}

/**
 * What a cost file knows that a public tree must not: its discount factors (by
 * account, family, model, per period), its measured Copilot rates and its
 * discount labels — as patterns. A rate is matched as a number, with or without
 * its leading zero (a minified bundle writes .0981), never inside a longer one.
 * Rates of fewer than three significant digits (25, 0.5) are everyday numbers and
 * left out; discount factors are not, whatever their length. FX is public.
 */
export function billingValuePatterns(cost) {
  const numbers = new Set();
  const labels = new Set();
  const factor = (v) => { if (Number.isFinite(Number(v)) && Number(v) > 0 && Number(v) !== 1) numbers.add(String(Number(v))); };
  const rate = (v) => {
    const n = Number(v);
    if (Number.isFinite(n) && String(n).replace(/^0\.0*|\./g, '').replace(/^0+/, '').length >= 3) numbers.add(String(n));
  };
  const rates = (table) => { for (const p of Object.values(table || {})) for (const v of Object.values(p || {})) rate(v); };
  for (const v of Object.values(cost?.discount || {})) factor(v);
  for (const v of Object.values(cost?.discountLabel || {})) if (typeof v === 'string' && v.trim().length >= 4) labels.add(v.trim());
  rates(cost?.copilotPrices);
  for (const p of Array.isArray(cost?.periods) ? cost.periods : []) {
    factor(p?.discount);
    for (const k of ['families', 'models']) for (const v of Object.values(p?.[k] || {})) factor(v);
    rates(p?.prices);
  }
  const esc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return [
    ...[...numbers].map((n) => new RegExp(`(?<![\\d.])${n.startsWith('0.') ? `0?${esc(n.slice(1))}` : esc(n)}(?![\\d])`)),
    ...[...labels].map((l) => new RegExp(esc(l), 'i')),
  ];
}

/** The deny patterns of a target's deny_values_from files; a missing or unreadable file fails. */
function valuePatterns(target) {
  const out = [];
  for (const f of target.denyValuesFrom || []) {
    let cost;
    try { cost = JSON.parse(fs.readFileSync(f, 'utf8')); } catch (err) {
      throw new ExtractError([`target ${target.name}: deny_values_from ${f} is not readable (${err.code || err.message}) — the tree cannot be checked for the billing data it must not carry`]);
    }
    out.push(...billingValuePatterns(cost));
  }
  return out;
}

/** The checkout each manifest source names: coding = this checkout, proxy = proxy-paths' proxyDir(). */
export function defaultRoots() {
  const { proxyDir } = require('../../lib/proxy/proxy-paths.cjs');
  return { coding: REPO, proxy: proxyDir() };
}

function gitInfo(dir) {
  try {
    const sha = execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const status = execFileSync('git', ['-C', dir, 'status', '--porcelain'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    return { sha, dirty: status.trim() !== '' };
  } catch {
    return { sha: null, dirty: null };
  }
}

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const posix = (p) => p.split(path.sep).join('/');

/** Every file under dir (relative, posix, sorted), skipping .git. */
export function listTree(dir) {
  const out = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.name === '.git') continue;
      const abs = path.join(d, e.name);
      if (e.isDirectory()) walk(abs);
      else out.push(posix(path.relative(dir, abs)));
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return out.sort();
}

function copyInto(out, rel, srcAbs) {
  const dest = path.join(out, rel);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(srcAbs, dest);
}

function select(manifest, roots, out) {
  const errors = [];
  const placed = new Set();
  for (const group of manifest.select) {
    const root = roots[group.source];
    if (!root) { errors.push(`select: unknown source "${group.source}"`); continue; }
    for (const f of group.files || []) {
      const src = path.join(root, f);
      const rel = posix(path.join(group.to || '', f));
      if (!fs.existsSync(src)) { errors.push(`select: ${group.source}:${f} does not exist`); continue; }
      if (placed.has(rel)) { errors.push(`select: ${rel} listed twice`); continue; }
      placed.add(rel);
      copyInto(out, rel, src);
    }
  }
  // copy: a coding file placed under another name (the align skill → skills/align/SKILL.md).
  for (const c of manifest.copy) {
    const src = path.join(roots.coding, c.from);
    const rel = posix(c.to);
    if (!fs.existsSync(src)) { errors.push(`copy: coding:${c.from} does not exist`); continue; }
    if (placed.has(rel)) { errors.push(`copy: ${rel} listed twice`); continue; }
    placed.add(rel);
    copyInto(out, rel, src);
  }
  if (errors.length) throw new ExtractError(errors);
}

const COMPILE_OVERRIDES = new Set(['rootDir', 'outDir', 'declaration', 'declarationMap', 'sourceMap',
  'inlineSourceMap', 'composite', 'incremental', 'tsBuildInfoFile', 'noEmit']);

/** compilerOptions → tsc CLI flags (the proxy's own settings, minus outputs we fix). */
function tscFlags(compilerOptions) {
  const flags = [];
  for (const [k, v] of Object.entries(compilerOptions || {})) {
    if (COMPILE_OVERRIDES.has(k)) continue;
    if (Array.isArray(v)) flags.push(`--${k}`, v.join(','));
    else flags.push(`--${k}`, String(v));
  }
  return flags;
}

function compile(manifest, roots, out) {
  for (const step of manifest.compile) {
    const root = roots[step.source];
    const tsc = path.join(root, 'node_modules', 'typescript', 'bin', 'tsc');
    if (!fs.existsSync(tsc)) throw new ExtractError([`compile: ${tsc} missing — run npm install in ${root}`]);
    const tsconfig = JSON.parse(fs.readFileSync(path.join(root, 'tsconfig.json'), 'utf8'));
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'glass-tsc-'));
    try {
      const args = [tsc, ...tscFlags(tsconfig.compilerOptions),
        '--rootDir', path.join(root, step.rootDir), '--outDir', tmp,
        '--declaration', 'false', '--sourceMap', 'false', ...step.files];
      const r = spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8' });
      if (r.status !== 0) throw new ExtractError([`compile: tsc failed in ${root}:\n${r.stdout}${r.stderr}`]);
      const want = step.files.map((f) => posix(path.relative(step.rootDir, f)).replace(/\.ts$/, '.js')).sort();
      const got = listTree(tmp);
      if (JSON.stringify(want) !== JSON.stringify(got)) {
        throw new ExtractError([`compile: tsc emitted [${got.join(', ')}], expected [${want.join(', ')}]`]);
      }
      for (const f of got) copyInto(out, posix(path.join(step.to, f)), path.join(tmp, f));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
}

function rewrite(rules, out) {
  const errors = [];
  for (const rule of rules) {
    const file = path.join(out, rule.file);
    if (!fs.existsSync(file)) { errors.push(`rewrite: ${rule.file} is not in the tree`); continue; }
    const src = fs.readFileSync(file, 'utf8');
    const count = src.split(rule.find).length - 1;
    if (count !== rule.count) {
      errors.push(`rewrite: ${rule.file}: "${rule.find}" found ${count}×, expected ${rule.count}× — the upstream line changed`);
      continue;
    }
    fs.writeFileSync(file, src.split(rule.find).join(rule.replace));
  }
  if (errors.length) throw new ExtractError(errors);
}

function overlay(from, out, manifestDir) {
  if (!from) return;
  const dir = path.isAbsolute(from) ? from : path.resolve(manifestDir, '..', from);
  const errors = [];
  for (const rel of listTree(dir)) {
    if (fs.existsSync(path.join(out, rel))) {
      errors.push(`overlay: ${rel} would shadow a selected file — no parallel copies`);
      continue;
    }
    copyInto(out, rel, path.join(dir, rel));
  }
  if (errors.length) throw new ExtractError(errors);
}

/**
 * Browser bundles (Vite), built with the source checkout's own node_modules into
 * `<out>/<to>`. Their output is for the browser: verify and the smoke skip it.
 * Returns, per source, the files (relative to its root) the bundles were made
 * from — see vite-build.mjs; the release notes count commits touching them.
 */
function build(manifest, roots, out) {
  const errors = [];
  const sources = {};
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'glass-build-'));
  try {
    for (const step of manifest.build) {
      const root = roots[step.source] || '';
      const dir = path.join(root, step.dir);
      const vite = path.join(dir, 'node_modules', 'vite');
      if (!fs.existsSync(path.join(vite, 'package.json'))) { errors.push(`build: ${step.source}:${step.dir} has no node_modules/vite — install its dependencies first`); continue; }
      const dest = path.join(out, step.to);
      const list = path.join(tmp, `${posix(step.to).replace(/\W+/g, '-')}.json`);
      const r = spawnSync(process.execPath, [path.join(HERE, 'vite-build.mjs'), vite, step.config, dest, list], {
        cwd: dir, encoding: 'utf8', timeout: 600_000, env: { ...process.env, NODE_ENV: 'production', BROWSERSLIST_IGNORE_OLD_DATA: '1' },
      });
      if (r.status !== 0) { errors.push(`build: ${step.config} failed:\n${r.stdout || ''}${r.stderr || ''}`); continue; }
      if (fs.existsSync(list)) {
        const real = fs.realpathSync(root);
        const files = (sources[step.source] ??= new Set());
        for (const f of JSON.parse(fs.readFileSync(list, 'utf8'))) {
          const rel = path.relative(real, fs.existsSync(f) ? fs.realpathSync(f) : f);
          if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) files.add(posix(rel));
        }
      }
      buildChecks(step, dest, errors);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  if (errors.length) throw new ExtractError(errors);
  return Object.fromEntries(Object.entries(sources).map(([k, v]) => [k, [...v].sort()]));
}

/** A built page exists and every file its index.html references was built. */
function buildChecks(step, dest, errors) {
  const page = path.join(dest, 'index.html');
  if (!fs.existsSync(page)) { errors.push(`build: ${step.to}/index.html missing`); return; }
  for (const [, ref] of fs.readFileSync(page, 'utf8').matchAll(/(?:src|href)="\.\/([^"]+)"/g)) {
    if (!fs.existsSync(path.join(dest, ref))) errors.push(`build: ${step.to}/index.html references ${ref}, which was not built`);
  }
}

/** Paths under a build step's output — browser code, not node modules. */
const builtPrefixes = (manifest) => manifest.build.map((b) => `${posix(b.to).replace(/\/+$/, '')}/`);

/**
 * Every text file of the tree against the target's deny patterns (case-insensitive),
 * minus its allowlist ({file, pattern}). Returns the hits.
 */
const TEXT_EXT = /\.(m?js|cjs|ts|tsx|json|ya?ml|md|html|css|puml|txt|sh|svg)$/i;

export function denyScan(out, target) {
  const deny = [...(target?.deny || []), ...(target ? valuePatterns(target) : [])];
  if (!deny.length) return [];
  const hits = [];
  for (const rel of listTree(out)) {
    const buf = fs.readFileSync(path.join(out, rel));
    // A NUL marks a binary file — except in source and docs, where one stray byte
    // (a literal NUL in a string) would otherwise hide the whole file from the scan.
    if (!TEXT_EXT.test(rel) && buf.subarray(0, 8000).includes(0)) continue;
    buf.toString('utf8').split('\n').forEach((line, i) => {
      for (const re of deny) {
        if (!re.test(line)) continue;
        if (target.allow.some((a) => a.file === rel && new RegExp(a.pattern, 'i').test(line))) continue;
        hits.push(`deny: ${rel}:${i + 1} matches ${re}: ${line.trim().slice(0, 120)}`);
      }
    });
  }
  return hits;
}

function provenance(out, roots, manifestFile, target) {
  const sources = {};
  for (const [name, root] of Object.entries(roots)) sources[name] = gitInfo(root);
  const files = {};
  for (const rel of listTree(out)) files[rel] = sha256(fs.readFileSync(path.join(out, rel)));
  const doc = {
    generator: 'coding/scripts/glass/extract.mjs',
    ...(target ? { target: target.name } : {}),
    sources,
    manifest: sha256(fs.readFileSync(manifestFile)),
    files,
  };
  fs.writeFileSync(path.join(out, PROVENANCE), JSON.stringify(doc, null, 2) + '\n');
  return doc;
}

const CHILD_PROCESS = new Set(['child_process', 'node:child_process']);

/**
 * Check the generated tree: imports closed, computed sites accounted for, no
 * forbidden packages or shells. Returns {errors, report}; never throws.
 */
export function verify(out, manifest) {
  const errors = [];
  const files = listTree(out);
  const inTree = new Set(files);
  const pkgPath = path.join(out, 'package.json');
  const pkg = fs.existsSync(pkgPath) ? JSON.parse(fs.readFileSync(pkgPath, 'utf8')) : {};
  const declared = new Set();
  for (const k of ['dependencies', 'optionalDependencies', 'peerDependencies', 'devDependencies']) {
    for (const name of Object.keys(pkg[k] || {})) {
      declared.add(name);
      if (manifest.forbidden.packages.includes(name)) errors.push(`forbidden: package.json ${k} has ${name}`);
    }
  }
  const optional = new Map(manifest.optional.map((o) => [`${o.file}\0${o.package}`, o]));
  const usedOptional = new Set();
  const computedSeen = new Map();
  const childProcess = [];
  const spawnRe = manifest.forbidden.spawn.length
    ? new RegExp(String.raw`\b(?:spawn|spawnSync|exec|execSync|execFile|execFileSync)\s*\(\s*(['"\x60])(?:${manifest.forbidden.spawn.join('|')})(?=[\s'"\x60])`, 'g')
    : null;
  let lines = 0;
  const built = builtPrefixes(manifest);

  for (const rel of files) {
    if (rel.endsWith('.sh')) errors.push(`forbidden: shell script ${rel}`);
    if (!JS_FILE.test(rel) || built.some((b) => rel.startsWith(b))) continue;
    const abs = path.join(out, rel);
    const src = fs.readFileSync(abs, 'utf8');
    lines += src.split('\n').length;
    for (const ref of scanSource(src)) {
      const at = `${rel}:${ref.line}`;
      if (ref.computed) { computedSeen.set(rel, (computedSeen.get(rel) || 0) + 1); continue; }
      const { spec } = ref;
      if (spec.startsWith('.')) {
        const target = resolveRelative(abs, spec);
        const targetRel = target && posix(path.relative(out, target));
        if (!target || targetRel.startsWith('../')) {
          const want = posix(path.relative(out, path.resolve(path.dirname(abs), spec)));
          errors.push(`not closed: ${at} imports ${spec} → add ${want} to the manifest`);
        }
        continue;
      }
      if (CHILD_PROCESS.has(spec)) { childProcess.push(at); continue; }
      if (isBuiltin(spec)) continue;
      const name = spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0];
      const key = `${rel}\0${name}`;
      if (optional.has(key)) { usedOptional.add(key); continue; }
      if (manifest.forbidden.packages.includes(name)) errors.push(`forbidden: ${at} imports ${name}`);
      else if (!declared.has(name)) errors.push(`not closed: ${at} imports package ${name}, which package.json does not declare`);
    }
    if (spawnRe) {
      const code = stripComments(src);
      for (const m of code.matchAll(spawnRe)) errors.push(`forbidden: ${rel} spawns a shell/tmux/python: ${m[0]}`);
    }
  }

  for (const [key, o] of optional) {
    if (!usedOptional.has(key)) errors.push(`stale manifest: optional ${o.file} → ${o.package} is no longer imported there`);
  }
  const computedListed = new Map(manifest.computed.map((c) => [c.file, c]));
  for (const [rel, n] of computedSeen) {
    const c = computedListed.get(rel);
    if (!c) errors.push(`computed import: ${rel} has ${n} non-literal import()/require() site(s) not listed under computed:`);
    else if (c.sites !== n) errors.push(`computed import: ${rel} has ${n} site(s), the manifest lists ${c.sites}`);
  }
  for (const c of manifest.computed) {
    if (!computedSeen.has(c.file)) errors.push(`stale manifest: computed ${c.file} has no non-literal site any more`);
    if (!c.targets && !c.unreached) errors.push(`computed import: ${c.file} needs targets: or unreached:`);
    for (const t of c.targets || []) if (!inTree.has(t)) errors.push(`computed import: ${c.file} reaches ${t}, which is not in the tree`);
  }

  return { errors, report: { files: files.length, jsLines: lines, childProcess } };
}

// Runs inside the copied tree: import every module, then round-trip the token DB
// through the proxy writer (node:sqlite) and coding's adapter writer.
const SMOKE = String.raw`
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const pkg = process.env.GLASS_SMOKE_PKG;
const at = (rel) => pathToFileURL(path.join(pkg, rel)).href;
const emit = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const failed = [];
for (const rel of JSON.parse(process.env.GLASS_SMOKE_FILES)) {
  try { await import(at(rel)); } catch (e) { failed.push(rel + ': ' + e.message); }
}
if (failed.length) { emit({ ok: false, failed }); process.exit(1); }
const dataDir = process.env.LLM_PROXY_DATA_DIR;
const tu = await import(at('proxy/dist/token-usage.js'));
const td = await import(at('lib/lsl/token/token-db.mjs'));
const now = new Date().toISOString();
const handle = tu.initTokenDb(dataDir);
tu.logCall(handle, { timestamp: now, provider: 'anthropic', model: 'smoke', process: 'smoke', subscription: '',
  input_tokens: 10, output_tokens: 5, total_tokens: 15, latency_ms: 1, prompt_preview: '', tokens_estimated: 0 });
const db = td.openTokenDb(tu.resolveTokenDbPath(dataDir));
const inserted = td.insertTokenRowDeduped(db, { user_hash: td.ADAPTER_USER_HASH_CLAUDE, timestamp: now, provider: 'anthropic',
  model: 'smoke', process: 'smoke', subscription: '', input_tokens: 7, output_tokens: 3, total_tokens: 10, latency_ms: 0,
  prompt_preview: '', tokens_estimated: 0, tool_call_id: 'smoke-1' });
const s = tu.getSummary(handle, { hours: 1, scope: 'both' });
const ok = inserted === true && s.total_calls === 2 && s.total_tokens === 25;
emit({ ok, imported: JSON.parse(process.env.GLASS_SMOKE_FILES).length, node: process.version,
  inserted, total_calls: s.total_calls, total_tokens: s.total_tokens });
process.exit(ok ? 0 : 1);
`;

/** npm, as a command this platform can spawn. */
const NPM = process.platform === 'win32' ? 'npm.cmd' : 'npm';

/**
 * Copy the tree somewhere with no node_modules above it, install the declared
 * runtime dependencies the way `npm i -g` would (no scripts, no dev deps), then
 * run SMOKE there and the bin entry points with --version.
 * @returns {{ok: boolean, result: object|null, output: string}}
 */
export function smoke(out, { node = process.execPath, skip = [] } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'glass-smoke-'));
  try {
    const pkg = path.join(tmp, 'glass');
    fs.cpSync(out, pkg, { recursive: true });
    for (const d of ['home', 'data']) fs.mkdirSync(path.join(tmp, d));
    const manifest = JSON.parse(fs.readFileSync(path.join(pkg, 'package.json'), 'utf8'));
    if (Object.keys(manifest.dependencies || {}).length) {
      const i = spawnSync(NPM, ['install', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund', '--no-package-lock'], {
        cwd: pkg, encoding: 'utf8', timeout: 300_000, shell: process.platform === 'win32',
      });
      if (i.status !== 0) return { ok: false, result: null, output: `npm install failed:\n${i.stdout || ''}${i.stderr || ''}` };
    }
    const env = {
      PATH: process.env.PATH,
      HOME: path.join(tmp, 'home'),
      USERPROFILE: path.join(tmp, 'home'),
      CODING_SQLITE_BACKEND: 'node',
      LLM_PROXY_DATA_DIR: path.join(tmp, 'data'),
      CODING_DATA_HOME: path.join(tmp, 'data'),
      HEALTH_COORDINATOR_URL: 'off',
      NODE_NO_WARNINGS: '1',
    };
    // Entry points run when imported — they are exercised with --version instead.
    const files = listTree(pkg).filter((f) => JS_FILE.test(f)
      && !['bin/', 'tests/', 'node_modules/', ...skip].some((p) => f.startsWith(p)));
    const r = spawnSync(node, ['--input-type=module', '-e', SMOKE], {
      cwd: tmp, encoding: 'utf8', timeout: 60_000,
      env: { ...env, GLASS_SMOKE_PKG: pkg, GLASS_SMOKE_FILES: JSON.stringify(files) },
    });
    let output = `${r.stdout || ''}${r.stderr || ''}`;
    const last = (r.stdout || '').trim().split('\n').pop();
    let result = null;
    try { result = JSON.parse(last); } catch { /* not JSON */ }
    let ok = r.status === 0 && result?.ok === true;
    for (const bin of Object.values(manifest.bin || {})) {
      // A shell bin (bin/glass-exec) passes its arguments to the agent, so --version
      // is not glass's to answer: its syntax is what is checked (POSIX only).
      if (!JS_FILE.test(bin)) {
        if (process.platform === 'win32') continue;
        const s = spawnSync('sh', ['-n', path.join(pkg, bin)], { encoding: 'utf8', timeout: 30_000 });
        if (s.status !== 0) { ok = false; output += `\n${bin} is not valid sh:\n${s.stderr || ''}`; }
        continue;
      }
      const b = spawnSync(node, [path.join(pkg, bin), '--version'], { cwd: tmp, encoding: 'utf8', timeout: 30_000, env });
      if (b.status !== 0) { ok = false; output += `\n${bin} --version failed:\n${b.stdout || ''}${b.stderr || ''}`; }
      else if (result) (result.bins ||= {})[bin] = b.stdout.trim();
    }
    return { ok, result, output };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * Generate the glass tree into `out` (must be empty or absent).
 * @returns {{provenance: object, report: object}}
 * @throws {ExtractError} on any failed step
 */
export function extract({ out, manifestFile = DEFAULT_MANIFEST, roots = defaultRoots(), smokeNode, skipSmoke = false, target: targetName } = {}) {
  if (fs.existsSync(out) && fs.readdirSync(out).length) throw new ExtractError([`--out ${out} is not empty`]);
  const manifest = loadManifest(manifestFile);
  const target = targetOf(manifest, targetName);
  fs.mkdirSync(out, { recursive: true });
  for (const s of manifest.sources) if (!roots[s]) throw new ExtractError([`no root for source "${s}"`]);
  select(manifest, roots, out);
  compile(manifest, roots, out);
  rewrite(manifest.rewrite, out);
  overlay(manifest.overlay, out, path.dirname(manifestFile));
  if (target) {
    overlay(target.overlay, out, path.dirname(manifestFile));
    if (target.privateOverlay) {
      if (!fs.existsSync(target.privateOverlay)) {
        throw new ExtractError([`target ${target.name}: private overlay ${target.privateOverlay} is missing — it holds the files this target's build must carry that coding cannot (see glass/manifest.yaml)`]);
      }
      overlay(target.privateOverlay, out, path.dirname(manifestFile));
    }
    rewrite(target.rewrite, out);
  }
  const builtSources = build(manifest, roots, out);
  const prov = provenance(out, roots, manifestFile, target);
  const { errors, report } = verify(out, manifest);
  report.builtSources = builtSources;
  errors.push(...denyScan(out, target));
  if (errors.length) throw new ExtractError(errors);
  if (!skipSmoke) {
    const s = smoke(out, { node: smokeNode, skip: builtPrefixes(manifest) });
    if (!s.ok) throw new ExtractError([`build smoke failed:\n${s.output}`]);
    report.smoke = s.result;
  }
  return { provenance: prov, report };
}

/**
 * Differences between two trees (relative paths), ignoring .git. A git checkout as
 * `b` contributes only its tracked files — its node_modules and other ignored or
 * untracked files are not drift.
 */
export function diffTrees(a, b) {
  const fa = new Set(listTree(a));
  const fb = new Set(fs.existsSync(path.join(b, '.git'))
    ? git(b, ['ls-files']).split('\n').filter(Boolean)
    : listTree(b));
  const added = [...fa].filter((f) => !fb.has(f));
  const removed = [...fb].filter((f) => !fa.has(f));
  const changed = [...fa].filter((f) => fb.has(f)
    && !fs.readFileSync(path.join(a, f)).equals(fs.readFileSync(path.join(b, f))));
  return { added, removed, changed, equal: !added.length && !removed.length && !changed.length };
}

function git(dir, args) {
  return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();
}

/** {host, repo} of a remote URL: scp-style `<user>@host:owner/repo.git` or a URL. */
export function parseRemote(url) {
  const m = /^(?:[a-z+]+:\/\/)?(?:[^@/]+@)?([^/:]+)(?::\d+)?[/:](.+?)(?:\.git)?\/?$/.exec(url.trim());
  return m ? { host: m[1], repo: m[2] } : null;
}

/**
 * `host/owner/repo` with no scheme and no `user@host:` — the form the manifest
 * names targets in. git cannot clone it; `gh repo clone` can, with the protocol
 * and login gh holds for that host (github.com: ssh, bmw.ghe.com: https here).
 */
export function isShortRemote(url) {
  const u = url.trim();
  return !/^[a-z+]+:\/\//.test(u) && !/^[^@/]+@[^:/]+:/.test(u) && parseRemote(u) != null;
}

/**
 * A tree goes only to its own target's repository: never a BMW tree to the public
 * repository, or the other way round. Throws when `remote` is not `target.remote`.
 */
export function checkTargetRemote(remote, target) {
  if (!target) return;
  const r = parseRemote(remote);
  if (!r || `${r.host}/${r.repo}` !== target.remote) {
    throw new ExtractError([`publish: target ${target.name} publishes to ${target.remote}, not ${r ? `${r.host}/${r.repo}` : remote}`]);
  }
}

/**
 * Commit `tree` in `dir` (a clone of the glass remote, on main) for publishing.
 * With no open extract PR (`onto` unset): a fresh `branch` from origin/main.
 * With one (`onto` = its branch): a commit on top of that branch whose tree is
 * `tree`, with origin/main as a second parent when main has moved past the branch —
 * so the push is a fast-forward and the PR cannot conflict with main, however many
 * releases landed since it was opened. Two PRs racing from the same main conflict on
 * EXTRACTED.json, package.json and the UI bundle hash as soon as one merges.
 * @returns {{branch: string, sha: string} | null} null when there is nothing new to push
 */
export function commitExtract(dir, tree, { branch, subject, body, onto }) {
  for (const rel of listTree(dir)) fs.rmSync(path.join(dir, rel));
  for (const rel of listTree(tree)) copyInto(dir, rel, path.join(tree, rel));
  git(dir, ['add', '-A']);
  if (!onto) {
    if (!git(dir, ['status', '--porcelain'])) return null;
    git(dir, ['checkout', '--quiet', '-b', branch]);
    git(dir, ['commit', '--quiet', '-m', subject, '-m', body]);
    return { branch, sha: git(dir, ['rev-parse', 'HEAD']) };
  }
  git(dir, ['fetch', '--quiet', 'origin', `+refs/heads/${onto}:refs/remotes/origin/${onto}`]);
  const head = git(dir, ['rev-parse', `origin/${onto}`]);
  const treeSha = git(dir, ['write-tree']);
  if (treeSha === git(dir, ['rev-parse', `${head}^{tree}`])) return null;
  const parents = ['-p', head];
  try { git(dir, ['merge-base', '--is-ancestor', 'origin/main', head]); } catch { parents.push('-p', 'origin/main'); }
  const sha = git(dir, ['commit-tree', treeSha, ...parents, '-m', subject, '-m', body]);
  return { branch: onto, sha };
}

/** x.y.z ordering of two versions (an optional leading v): <0, 0, >0. */
export function compareVersions(a, b) {
  const p = (v) => (/^v?(\d+)\.(\d+)\.(\d+)/.exec(v || '') || [0, 0, 0, 0]).slice(1, 4).map(Number);
  const x = p(a); const y = p(b);
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
}

/**
 * coding's paths whose history is glass's history: what the manifest selects from
 * coding, each UI bundle's config dir, the files those bundles were built from
 * (`built`, from build() — shared dashboard code outside the config dir ships
 * too), and glass/ (manifest, overlays) plus this script.
 */
export function codingPaths(manifest, built = []) {
  const paths = new Set(['glass', 'scripts/glass']);
  for (const s of manifest.select || []) if (s.source === 'coding') for (const f of s.files || []) paths.add(f);
  for (const c of manifest.copy || []) paths.add(c.from);
  for (const b of manifest.build || []) {
    if (b.source === 'coding') paths.add(posix(path.join(b.dir, path.dirname(b.config || '.'))));
  }
  for (const f of built) paths.add(f);
  return [...paths];
}

/**
 * The proxy's paths whose history is glass's history: what the manifest selects
 * or compiles from the proxy.
 */
export function proxyPaths(manifest) {
  const paths = new Set();
  for (const s of [...(manifest.select || []), ...(manifest.compile || [])]) {
    if (s.source === 'proxy') for (const f of s.files || []) paths.add(f);
  }
  return [...paths];
}

const RECORD = '\x1e';

/**
 * What a release changes: a source's commits in since..until that touch `paths`.
 * The first-parent line is walked; a merged PR is its title (GitHub writes it as
 * the merge body) and `<repo>#<n>` (`<name>#<n>` without a repo); a commit straight
 * on main is its subject and `<name>@<sha>`. Any other merge — a feature branch
 * merged locally, or `origin/main` merged into a local main — is not an entry
 * itself: the commits it brought in (merge^1..merge^2, less what `since` has) are
 * walked the same way, so work merged without a PR still shows up. A version bump
 * (`glass <x.y.z>: …`) is no entry: the bump to `version` is the release's summary.
 * Changes come oldest first.
 */
export function releaseChanges({ codingRoot, root = codingRoot, since, until, paths, version, repo = null, name = 'coding' }) {
  let summary = null;
  // Which commits touch `paths` is decided here from each commit's files against its
  // first parent, not by a git pathspec: history simplification hides a merge whose
  // tree equals an included parent's, which a PR merge onto an excluded base is.
  const touches = (files) => files.some((f) => paths.some((p) => f === p || f.startsWith(`${p.replace(/\/$/, '')}/`)));
  // A range is a tip plus what to leave out; `since` is always left out, so a merge's
  // walk never lists what the previous release already had.
  const walk = (tip, base) => {
    const raw = git(root, ['log', '--first-parent', '--diff-merges=first-parent', '--name-only', `--format=${RECORD}%h%x00%P%x00%s%x00%b%x00`, tip, `^${base}`, `^${since}`]);
    const out = [];
    for (const rec of raw.split(RECORD)) {
      const [sha, parents = '', subject = '', body = '', names = ''] = rec.replace(/^\s+/, '').split('\0');
      if (!sha || !touches(names.split('\n').map((l) => l.trim()).filter(Boolean))) continue;
      const pr = /^Merge pull request #(\d+) from /.exec(subject);
      const [p1, p2] = parents.trim().split(/\s+/);
      if (!pr && p2) {
        out.push(...walk(p2, p1));
        continue;
      }
      const title = (pr ? body.split('\n').find((l) => l.trim()) || subject : subject).trim();
      const bump = /^glass (\d+\.\d+\.\d+): (.+)$/.exec(title);
      if (bump) {
        if (bump[1] === version && !summary) summary = bump[2];
        continue;
      }
      out.push({ title, ref: pr ? `${repo || name}#${pr[1]}` : `${name}@${sha}` });
    }
    return out;
  };
  const changes = walk(until, since);
  return { summary, changes: changes.reverse() };
}

/**
 * The release notes of the tree's version, written into its EXTRACTED.json as
 * `release`: the changes since the newest release tag below that version in
 * `glassDir` — coding's, then the proxy's (that tag's EXTRACTED.json names the
 * commit of each source it came from). Titles the target's deny scan would refuse
 * are left out. Returns the notes plus `dropped`, or {skipped: reason} when there
 * is no earlier release to count from. The proxy's part is left out, with
 * `proxySkipped` saying why, when its history cannot be read.
 */
export function addReleaseNotes(tree, glassDir, { codingRoot, proxyRoot = null, manifest, target, builtSources = {} }) {
  const provFile = path.join(tree, PROVENANCE);
  const prov = JSON.parse(fs.readFileSync(provFile, 'utf8'));
  const { version } = JSON.parse(fs.readFileSync(path.join(tree, 'package.json'), 'utf8'));
  const prev = git(glassDir, ['tag', '-l', 'v*']).split('\n').filter(Boolean)
    .filter((t) => compareVersions(t, version) < 0)
    .sort((a, b) => compareVersions(b, a))[0];
  if (!prev) return { skipped: `no release before ${version} in ${glassDir}` };
  let prevSources;
  try {
    prevSources = JSON.parse(git(glassDir, ['show', `${prev}:${PROVENANCE}`])).sources;
  } catch {
    return { skipped: `${prev} has no ${PROVENANCE} naming its coding commit` };
  }
  const since = prevSources?.coding?.sha;
  if (!since) return { skipped: `${prev} has no ${PROVENANCE} naming its coding commit` };
  const gh = parseRemote(git(codingRoot, ['remote', 'get-url', 'origin']) || '');
  let notes;
  try {
    notes = releaseChanges({
      root: codingRoot, since, until: prov.sources.coding.sha, paths: codingPaths(manifest, builtSources.coding), version,
      repo: gh?.host === 'github.com' ? gh.repo : null,
    });
  } catch (e) {
    return { skipped: `coding history ${since.slice(0, 8)}..: ${String(e.message).split('\n')[0]}` };
  }
  // The proxy is an internal repository: its changes are `proxy#<n>` / `proxy@<sha>`,
  // never its remote's name.
  const proxySince = prevSources?.proxy?.sha;
  const proxyUntil = prov.sources?.proxy?.sha;
  const pPaths = proxyPaths(manifest);
  let proxySkipped = null;
  if (!proxyRoot || !proxySince || !proxyUntil || !pPaths.length) {
    proxySkipped = !pPaths.length ? null : !proxyRoot ? 'no proxy checkout' : `${!proxySince ? prev : 'the tree'} names no proxy commit`;
  } else if (proxySince !== proxyUntil) {
    try {
      const p = releaseChanges({ root: proxyRoot, since: proxySince, until: proxyUntil, paths: pPaths, version, name: 'proxy' });
      notes.changes.push(...p.changes);
    } catch (e) {
      proxySkipped = `proxy history ${proxySince.slice(0, 8)}..: ${String(e.message).split('\n')[0]}`;
    }
  }
  const deny = [...(target?.deny || []), ...(target ? valuePatterns(target) : [])];
  const clean = (t) => !deny.some((re) => re.test(t));
  const changes = notes.changes.filter((c) => clean(c.title));
  prov.release = {
    version,
    since: { version: prev.replace(/^v/, ''), coding: since, ...(proxySince ? { proxy: proxySince } : {}) },
    ...(notes.summary && clean(notes.summary) ? { summary: notes.summary } : {}),
    changes,
  };
  fs.writeFileSync(provFile, JSON.stringify(prov, null, 2) + '\n');
  return { ...prov.release, dropped: notes.changes.length - changes.length, ...(proxySkipped ? { proxySkipped } : {}) };
}

/**
 * Publish the tree as a PR — in a temporary clone of the glass remote, so the user's
 * own glass checkout is never touched. One open extract PR per target: a newer
 * extract updates the newest open one (see commitExtract) and closes any older ones.
 * @param {string} target a glass checkout (its origin is used) or a remote URL
 */
function publish(target, tree, prov, t, notesFrom) {
  for (const [name, s] of Object.entries(prov.sources)) {
    if (!s.sha || s.dirty) throw new ExtractError([`publish: source ${name} is ${s.sha ? 'dirty' : 'not a git checkout'} — commit first`]);
  }
  const remote = fs.existsSync(target) ? git(target, ['remote', 'get-url', 'origin']) : target;
  checkTargetRemote(remote, t);
  const gh = parseRemote(remote);
  if (!gh) throw new ExtractError([`publish: cannot parse remote ${remote}`]);
  const repo = `${gh.host}/${gh.repo}`;
  const ghRun = (args) => execFileSync('gh', [...args, '--repo', repo], {
    encoding: 'utf8', env: { ...process.env, GH_HOST: gh.host },
  }).trim();
  const short = (s) => s.slice(0, 7);
  const subject = `extracted from coding@${short(prov.sources.coding.sha)}, rapid-llm-proxy@${short(prov.sources.proxy.sha)}`;
  const body = 'Generated by coding/scripts/glass/extract.mjs from glass/manifest.yaml — do not edit by hand.';
  const prBody = `Generated tree. Provenance and per-file checksums: \`${PROVENANCE}\`.`;
  const open = JSON.parse(ghRun(['pr', 'list', '--state', 'open', '--base', 'main', '--json', 'number,headRefName,url', '--limit', '100']))
    .filter((p) => p.headRefName.startsWith('extract/'))
    .sort((a, b) => b.number - a.number);
  const [current, ...older] = open;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'glass-publish-'));
  try {
    const dir = path.join(tmp, 'glass');
    if (isShortRemote(remote)) {
      execFileSync('gh', ['repo', 'clone', repo, dir, '--', '--quiet', '--branch', 'main'], {
        encoding: 'utf8', env: { ...process.env, GH_HOST: gh.host },
      });
    } else {
      execFileSync('git', ['clone', '--quiet', '--branch', 'main', remote, dir], { encoding: 'utf8' });
    }
    const notes = addReleaseNotes(tree, dir, notesFrom);
    const c = commitExtract(dir, tree, {
      branch: `extract/${short(prov.sources.coding.sha)}-${short(prov.sources.proxy.sha)}`,
      subject, body, onto: current?.headRefName,
    });
    // The branch is named for the shas it holds. An open PR whose branch names an
    // older extract is SUPERSEDED, not updated in place: its title would say
    // "coding@8b46555" over "from extract/6e1d1cd-…". Renaming the branch is no
    // way out — GitHub closes a PR whose HEAD branch is renamed (it only
    // retargets PRs that use it as their base); that is how fwornle/glass#29 died.
    const fresh = `extract/${short(prov.sources.coding.sha)}-${short(prov.sources.proxy.sha)}`;
    const inPlace = Boolean(c && current && current.headRefName === fresh);
    const superseded = c && current && !inPlace ? [current, ...older] : current ? older : [];
    let pr = current?.url ?? null;
    if (inPlace) {
      git(dir, ['push', '--quiet', 'origin', `${c.sha}:refs/heads/${fresh}`]);
      ghRun(['pr', 'edit', String(current.number), '--title', subject, '--body', prBody]);
    } else if (c) {
      git(dir, ['push', '--quiet', 'origin', `${c.sha}:refs/heads/${fresh}`]);
      pr = ghRun(['pr', 'create', '--base', 'main', '--head', fresh, '--title', subject, '--body', prBody]);
    }
    const prNumber = pr ? pr.split('/').pop() : null;
    for (const o of superseded) {
      ghRun(['pr', 'close', String(o.number), '--delete-branch', '--comment', `Superseded by #${prNumber} — one open extract PR per target.`]);
    }
    const branch = c ? fresh : current?.headRefName ?? null;
    return { branch, pr, unchanged: !c, updated: inPlace, closed: superseded.map((o) => o.number), notes };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function parseArgs(argv) {
  const a = {};
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (['--out', '--check', '--publish', '--node', '--manifest', '--target'].includes(k)) a[k.slice(2)] = argv[++i];
    else throw new Error(`unknown argument ${k}`);
  }
  return a;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const manifestFile = args.manifest ? path.resolve(args.manifest) : DEFAULT_MANIFEST;
  if ([args.out, args.check, args.publish].filter(Boolean).length !== 1) {
    process.stderr.write('usage: extract.mjs --target <name> --out <dir> | --check <glass checkout> | --publish <glass checkout|remote URL|host/owner/repo> [--node <bin>]\n');
    process.exit(2);
  }
  const tmp = args.out ? null : fs.mkdtempSync(path.join(os.tmpdir(), 'glass-extract-'));
  const out = args.out ? path.resolve(args.out) : path.join(tmp, 'tree');
  try {
    const { provenance: prov, report } = extract({ out, manifestFile, smokeNode: args.node, target: args.target });
    for (const [name, s] of Object.entries(prov.sources)) say(`source ${name}: ${s.sha}${s.dirty ? ' (dirty)' : ''}`);
    say(`tree: ${report.files} files, ${report.jsLines} JS lines — imports closed, no forbidden deps`);
    say(`smoke: ${JSON.stringify(report.smoke)}`);
    if (report.childProcess.length) say(`child_process (reported, allowed): ${report.childProcess.join(', ')}`);
    const manifest = loadManifest(manifestFile);
    const roots = defaultRoots();
    const notesFrom = { codingRoot: roots.coding, proxyRoot: roots.proxy, manifest, target: targetOf(manifest, args.target), builtSources: report.builtSources };
    const sayNotes = (n) => say(n.skipped ? `release notes: none (${n.skipped})`
      : `release notes ${n.version} since ${n.since.version}: ${n.changes.length} change(s)${n.dropped ? `, ${n.dropped} left out by the deny scan` : ''}${n.proxySkipped ? ` (proxy left out: ${n.proxySkipped})` : ''}`);
    if (args.check) {
      sayNotes(addReleaseNotes(out, path.resolve(args.check), notesFrom));
      const d = diffTrees(out, path.resolve(args.check));
      if (d.equal) {
        say('no drift');
      } else {
        say(`DRIFT: +${d.added.length} -${d.removed.length} ~${d.changed.length}`);
        for (const f of d.added) say(`  + ${f}`);
        for (const f of d.removed) say(`  - ${f}`);
        for (const f of d.changed) say(`  ~ ${f}`);
        process.exitCode = 1;
      }
    }
    if (args.publish) {
      const { target } = notesFrom;
      const dest = fs.existsSync(args.publish) ? path.resolve(args.publish) : args.publish;
      const r = publish(dest, out, prov, target, notesFrom);
      sayNotes(r.notes);
      if (r.unchanged) say(r.pr ? `no changes against the open PR ${r.pr}` : 'no changes against origin/main');
      else say(`${r.updated ? 'updated' : 'published'} ${r.branch}: ${r.pr}`);
      if (r.closed.length) say(`closed as superseded: ${r.closed.map((n) => `#${n}`).join(', ')}`);
    }
  } catch (err) {
    process.stderr.write(`${err instanceof ExtractError ? err.message : err.stack}\n`);
    process.exitCode = 1;
  } finally {
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) main();
