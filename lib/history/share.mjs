#!/usr/bin/env node
/**
 * `coding share` — join what two separately started machines or people learned
 * about one project.
 *
 * Two private repos per project, so access can differ:
 *   <project>-history     .coding/            transcripts (and, unshared, kb/)
 *   <project>-knowledge   .coding/knowledge/  observations, digests, insights, graph
 *
 * Once a project has a knowledge repo, obs-api writes its knowledge there
 * (lib/kb/layout.mjs repoKbDir) and `coding sync` pulls and pushes it like any
 * learning checkout. The history repo's own kb/ is left as it is: removing it
 * would delete it on every other machine that pulls.
 *
 * Joining merges both sides by entity id (lib/kb/merge-driver.mjs), after a
 * backup of the local side. It commits locally and never pushes; that stays
 * with `coding sync --push`. The one thing it creates remotely, when asked for
 * a repo that does not exist yet, is an empty PRIVATE repo.
 *
 *   coding share [status]                      what each project shares
 *   coding share check <url>                   can it be used, and what is in it
 *   coding share join [<url>] [--repo <dir>] [--summarise here|elsewhere] [--init-git]
 *                                              preview, ask, back up, merge; without a URL:
 *                                              <project>-knowledge on your private-repo host
 *   coding share summarise here|elsewhere [--repo <dir>]
 *   coding share leave [--repo <dir>]          stop sharing; keeps all data here
 *   --dry-run  preview only    --yes  do not ask    --json
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import {
  CODING_DIR, createRemote, defaultRun, excludeFromOuter, lookup, privateRepoUrl, readRegistry,
  record, remoteState, repoKey, writeRegistry,
} from './repo-link.mjs';
import { commit, ensureMergeDriver, notifyReload, status } from './sync.mjs';
import { mergeGraphFiles, mergeRows, serializeGraph } from '../kb/merge-driver.mjs';
import { KNOWLEDGE_SUBDIR } from '../kb/layout.mjs';
import { projectSlug } from '../knowledge/structural-anchors.mjs';
import { isMainModule } from '../utils/esm-cli.js';

const dataHome = createRequire(import.meta.url)('../paths/data-home.cjs');
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const FILTER = 'coding-share';
const FILTER_ATTRIBUTE = `kb/**/*.json filter=${FILTER}`;
const HISTORY_CLASSES = ['Observation', 'Digest', 'Insight'];

const codingDir = (repo) => path.join(repo, CODING_DIR);
const knowledgeDir = (repo) => path.join(repo, CODING_DIR, KNOWLEDGE_SUBDIR);

export class ShareError extends Error {}

// ── reading ──────────────────────────────────────────────────────────────────

function walk(dir, base = dir) {
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
  return entries.flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.name === '.git' || e.isSymbolicLink()) return [];
    return e.isDirectory() ? walk(p, base) : [path.relative(base, p)];
  });
}

const parse = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

/** Entity id → class, over every graph file below `<kb>/knowledge-graph`. */
export function inventory(kb) {
  const ids = new Map();
  const dir = path.join(kb, 'knowledge-graph');
  for (const rel of walk(dir).filter((f) => f.endsWith('.json'))) {
    for (const n of parse(path.join(dir, rel)).nodes || []) ids.set(n.key, n.attributes?.ontologyClass || 'other');
  }
  return ids;
}

function tally(ids) {
  const out = { total: ids.size };
  for (const c of HISTORY_CLASSES) out[c] = 0;
  for (const c of ids.values()) if (c in out) out[c] += 1;
  return out;
}

/** What joining would bring together. */
export function compare(localKb, remoteKb) {
  const a = inventory(localKb);
  const b = inventory(remoteKb);
  return {
    here: tally(a),
    there: tally(b),
    both: [...a.keys()].filter((k) => b.has(k)).length,
    newHere: [...b.keys()].filter((k) => !a.has(k)).length,
    newThere: [...a.keys()].filter((k) => !b.has(k)).length,
  };
}

// ── merging ──────────────────────────────────────────────────────────────────

/**
 * Bring every file of `from` into `into`. The same knowledge file on both
 * sides is merged by entity id; any other name clash keeps `into`'s file.
 */
export async function mergeInto(from, into) {
  const kept = [];
  for (const rel of walk(from)) {
    const src = path.join(from, rel);
    const dst = path.join(into, rel);
    if (!fs.existsSync(dst)) {
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst);
      continue;
    }
    if (fs.readFileSync(src).equals(fs.readFileSync(dst))) continue;
    if (rel.endsWith('.json')) {
      const ours = parse(dst);
      const theirs = parse(src);
      if (Array.isArray(ours?.nodes) && Array.isArray(theirs?.nodes)) {
        fs.writeFileSync(dst, serializeGraph(await mergeGraphFiles(ours, theirs)));
        continue;
      }
      if (Array.isArray(ours) && Array.isArray(theirs)) {
        fs.writeFileSync(dst, `${JSON.stringify(mergeRows(ours, theirs), null, 2)}\n`);
        continue;
      }
    }
    kept.push(rel);
  }
  return kept;
}

/**
 * Two setups that started separately each minted a Project entity for the same
 * project, under different ids. Keep the oldest, point the others' relations at
 * it and leave tombstones, so the running stores drop them too.
 * @returns {number} how many were folded
 */
export function foldProjects(kb) {
  const dir = path.join(kb, 'knowledge-graph');
  const files = walk(dir).filter((f) => f.endsWith('.json')).map((f) => ({ file: path.join(dir, f), graph: parse(path.join(dir, f)) })).filter((x) => Array.isArray(x.graph?.nodes));
  const byName = new Map();
  for (const { graph } of files) {
    for (const n of graph.nodes) {
      if (n.attributes?.ontologyClass !== 'Project') continue;
      const name = projectSlug(n.attributes.name);
      if (!byName.has(name)) byName.set(name, new Map());
      byName.get(name).set(n.key, n.attributes);
    }
  }
  const moved = new Map();
  for (const same of byName.values()) {
    const [keep, ...rest] = [...same.keys()].sort((a, b) => {
      const at = (k) => String(same.get(k).createdAt || '9');
      return at(a) < at(b) ? -1 : at(a) > at(b) ? 1 : a < b ? -1 : 1;
    });
    for (const k of rest) moved.set(k, keep);
  }
  if (!moved.size) return 0;
  const now = new Date().toISOString();
  for (const { file, graph } of files) {
    let hit = false;
    const stones = graph.attributes?.kmTombstones || {};
    const entities = { ...stones.entities };
    graph.nodes = graph.nodes.filter((n) => {
      if (!moved.has(n.key)) return true;
      const { project, team } = n.attributes.metadata || {};
      entities[n.key] = { at: now, meta: { ...(project ? { project } : {}), ...(team ? { team } : {}) } };
      hit = true;
      return false;
    });
    const seen = new Set();
    graph.edges = (graph.edges || []).map((e) => {
      const source = moved.get(e.source) || e.source;
      const target = moved.get(e.target) || e.target;
      if (source === e.source && target === e.target) return e;
      hit = true;
      const attributes = { ...e.attributes };
      if ('from' in attributes) attributes.from = source;
      if ('to' in attributes) attributes.to = target;
      return { ...e, key: `${source}\u0000${attributes.type ?? ''}\u0000${target}`, source, target, attributes };
    }).filter((e) => {
      const k = `${e.source}\u0000${e.attributes?.type ?? ''}\u0000${e.target}`;
      return !seen.has(k) && seen.add(k);
    });
    if (!hit) continue;
    graph.attributes = { ...graph.attributes, kmTombstones: { relations: {}, ...stones, entities } };
    fs.writeFileSync(file, serializeGraph(graph));
  }
  return moved.size;
}

// ── the checkout ─────────────────────────────────────────────────────────────

function must(r, what) {
  if (r.code !== 0) throw new ShareError(`${what}: ${(r.stderr || r.stdout || `exit ${r.code}`).trim().split('\n').pop()}`);
  return r.stdout;
}

/** The merge driver, and the filter that keeps raw messages out of commits. */
export function prepareCheckout(dir, opts = {}) {
  const run = opts.run || defaultRun;
  ensureMergeDriver(dir, opts);
  const attrs = path.join(dir, '.git', 'info', 'attributes');
  const text = fs.existsSync(attrs) ? fs.readFileSync(attrs, 'utf8') : '';
  if (!text.split('\n').includes(FILTER_ATTRIBUTE)) fs.appendFileSync(attrs, `${FILTER_ATTRIBUTE}\n`);
  const cmd = `node "${path.join(opts.codingRoot || ROOT, 'lib', 'kb', 'share-filter.mjs')}"`;
  must(run('git', ['config', `filter.${FILTER}.clean`, cmd], { cwd: dir }), 'git config');
  // Checking out changes nothing, but `required` fails a pull without a smudge command.
  must(run('git', ['config', `filter.${FILTER}.smudge`, 'cat'], { cwd: dir }), 'git config');
  must(run('git', ['config', `filter.${FILTER}.required`, 'true'], { cwd: dir }), 'git config');
}

function backup(repo, opts) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dir = path.join(dataHome.varDir(opts), 'share-backups', `${path.basename(repo)}-${stamp}`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

function projectDir(dir, opts) {
  const run = opts.run || defaultRun;
  const abs = path.resolve(dir || process.cwd());
  const top = run('git', ['rev-parse', '--show-toplevel'], { cwd: abs });
  if (top.code === 0) return repoKey(top.stdout.trim());
  if (!opts.initGit) {
    throw new ShareError(`${abs} is not a git repository, and only repositories have a place for shared data. Add --init-git to make it one.`);
  }
  if (abs === path.resolve(opts.home || os.homedir()) || abs === path.parse(abs).root) throw new ShareError(`${abs} is not a project folder`);
  if (!opts.dryRun) must(run('git', ['init', '-q', '-b', 'main'], { cwd: abs }), 'git init');
  return repoKey(abs);
}

const REFUSED = {
  public: 'is PUBLIC. Learned data only goes to private repos.',
  unknown: 'cannot be read, so it is not certain that it is private. Log in to its host (gh auth login) and try again.',
};

/** Can this URL be used, and what does it hold? */
export function check(url, opts = {}) {
  const state = remoteState(url, opts);
  return { url, state, usable: !REFUSED[state], reason: REFUSED[state] ? `${url} ${REFUSED[state]}` : null };
}

/**
 * Join `url` as the project's knowledge repo.
 * `opts.confirm(preview)` decides; without it nothing beyond the preview happens.
 */
export async function join(dir, url, opts = {}) {
  const run = opts.run || defaultRun;
  if (opts.summarise && !['here', 'elsewhere'].includes(opts.summarise)) throw new ShareError('--summarise takes here or elsewhere');
  const repo = projectDir(dir, opts);
  const target = knowledgeDir(repo);
  if (fs.existsSync(path.join(target, '.git'))) {
    throw new ShareError(`${path.basename(repo)} already shares its knowledge (${readRegistry(opts).repos[repo]?.knowledge || target}). Run \`coding share leave\` first.`);
  }
  if (lookup(repo, opts)?.remote === url) throw new ShareError('That is the project\'s history repo. Knowledge needs a repo of its own, e.g. <project>-knowledge.');
  const c = check(url, opts);
  if (!c.usable) throw new ShareError(c.reason);

  const staging = fs.mkdtempSync(path.join(opts.tmpDir || os.tmpdir(), 'coding-share-'));
  try {
    const clone = path.join(staging, 'repo');
    if (c.state === 'populated') {
      must(run('git', ['clone', '-q', url, clone], { timeout: 600000 }), `clone of ${url}`);
      if (!fs.existsSync(path.join(clone, 'kb'))) throw new ShareError(`${url} is not a knowledge repo: it has content but no kb/ folder`);
    }
    const localKb = path.join(codingDir(repo), 'kb');
    const summarise = opts.summarise || (c.state === 'populated' ? 'elsewhere' : 'here');
    const preview = { project: path.basename(repo), repo, url, state: c.state, summarise, ...compare(localKb, path.join(clone, 'kb')) };
    if (opts.dryRun || !opts.confirm || !(await opts.confirm(preview))) return { joined: false, preview };

    if (c.state === 'absent' && !createRemote(url, opts)) throw new ShareError(`could not create ${url} as a private repo`);
    if (c.state !== 'populated') {
      must(run('git', ['init', '-q', '-b', 'main', clone]), 'git init');
      must(run('git', ['remote', 'add', 'origin', url], { cwd: clone }), 'git remote');
      fs.writeFileSync(path.join(clone, 'README.md'), `# ${path.basename(repo)} — shared knowledge\n\nObservations, digests, insights and the knowledge graph \`coding\` built for this\nproject, without raw conversation text. Private: never make this repo public.\nChecked out at \`.coding/knowledge/\`.\n`);
    }
    fs.mkdirSync(path.join(clone, 'kb'), { recursive: true });

    const saved = backup(repo, opts);
    if (fs.existsSync(localKb)) fs.cpSync(localKb, path.join(saved, 'kb'), { recursive: true });
    prepareCheckout(clone, opts);
    const kept = await mergeInto(localKb, path.join(clone, 'kb'));
    foldProjects(path.join(clone, 'kb'));
    const committed = commit(clone, opts);
    if (committed.error) throw new ShareError(`commit: ${committed.error}`);

    // Nothing in the project changed until here.
    fs.mkdirSync(codingDir(repo), { recursive: true });
    if (fs.existsSync(target)) fs.rmdirSync(target); // the empty mount point; throws when it is not empty
    fs.cpSync(clone, target, { recursive: true });
    excludeFromOuter(repo, opts);
    excludeFromHistory(repo, opts);
    const { skip, ...entry } = lookup(repo, opts) || {};
    writeEntry(repo, { ...entry, ...(skip ? { skip } : {}), knowledge: url, summarise }, opts);
    const reload = opts.reload === false ? null : await notifyReload(opts);
    return { joined: true, preview, backup: saved, kept, ahead: status(target, opts).ahead, reload };
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

/** The history checkout around it must not commit the nested one. */
function excludeFromHistory(repo, opts) {
  const run = opts.run || defaultRun;
  const dir = codingDir(repo);
  if (!fs.existsSync(path.join(dir, '.git'))) return;
  const file = path.resolve(dir, must(run('git', ['rev-parse', '--git-path', 'info/exclude'], { cwd: dir }), 'git').trim());
  const line = `/${KNOWLEDGE_SUBDIR}/`;
  const have = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  if (have.split('\n').includes(line)) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${have}${have && !have.endsWith('\n') ? '\n' : ''}${line}\n`);
}

/** Replace a repo's registry entry; `record()` only ever adds fields. */
function writeEntry(repo, entry, opts) {
  const reg = readRegistry(opts);
  if (Object.keys(entry).length) reg.repos[repo] = entry; else delete reg.repos[repo];
  writeRegistry(reg, opts);
}

/** Say which machine digests this project's observations. */
export function setSummariser(dir, where, opts = {}) {
  if (!['here', 'elsewhere'].includes(where)) throw new ShareError('say here or elsewhere');
  const repo = projectDir(dir, opts);
  return { repo, ...record(repo, { summarise: where }, opts) };
}

/** Stop sharing. Everything learned stays on this machine; the remote is untouched. */
export async function leave(dir, opts = {}) {
  const repo = projectDir(dir, opts);
  const from = knowledgeDir(repo);
  if (!fs.existsSync(path.join(from, '.git'))) throw new ShareError(`${path.basename(repo)} does not share its knowledge`);
  const unpushed = status(from, opts);
  await mergeInto(path.join(from, 'kb'), path.join(codingDir(repo), 'kb'));
  const saved = backup(repo, opts);
  fs.cpSync(from, path.join(saved, KNOWLEDGE_SUBDIR), { recursive: true });
  fs.rmSync(from, { recursive: true });
  fs.mkdirSync(from); // stays as the container's mount point
  const { knowledge, summarise: _summarise, ...rest } = readRegistry(opts).repos[repo] || {};
  writeEntry(repo, rest, opts);
  const reload = opts.reload === false ? null : await notifyReload(opts);
  return { repo, url: knowledge, backup: saved, unpushed: unpushed.ahead > 0 || unpushed.dirty, reload };
}

/** Every known project and what it shares. */
export function shareStatus(opts = {}) {
  return Object.entries(readRegistry(opts).repos).map(([repo, e]) => {
    const dir = knowledgeDir(repo);
    const on = Boolean(e?.knowledge) && fs.existsSync(path.join(dir, '.git'));
    return {
      project: path.basename(repo), repo,
      transcripts: e?.remote || null,
      knowledge: e?.knowledge || (e?.remote ? `${e.remote} (with the transcripts)` : null),
      summarise: e?.summarise || 'here',
      ...(on ? status(dir, opts) : {}),
      ...(e?.knowledge && !on ? { error: `no checkout at ${dir}` } : {}),
    };
  });
}

// ── CLI ──────────────────────────────────────────────────────────────────────

const out = (s) => process.stdout.write(`${s}\n`);

function describe(p) {
  const n = (t) => `${t.total} items (${t.Observation} observations, ${t.Digest} digests, ${t.Insight} insights)`;
  return [
    `Share the knowledge of ${p.project} through ${p.url}${p.state === 'absent' ? ' (will be created, private)' : ''}`,
    `  here now       ${n(p.here)}`,
    `  there now      ${n(p.there)}`,
    `  on both sides  ${p.both}`,
    `  you receive    ${p.newHere}`,
    `  they receive   ${p.newThere}, once you run \`coding sync --push\``,
    '  not shared     transcripts, raw messages, local file paths, keys',
    `  summarised     ${p.summarise === 'here' ? 'on this machine' : 'on another machine; this one only records'}`,
  ].join('\n');
}

async function ask(question) {
  if (!process.stdin.isTTY) return false;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const a = await new Promise((r) => { rl.question(question, r); });
  rl.close();
  return /^y(es)?$/i.test(a.trim());
}

export async function main(argv, base = {}) {
  const args = argv.slice(2);
  const flag = (f) => args.includes(f);
  const val = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : undefined; };
  const words = args.filter((a, i) => !a.startsWith('--') && !['--repo', '--summarise'].includes(args[i - 1]));
  const [action = 'status', arg] = words;
  const json = flag('--json');
  const opts = { ...base, dryRun: flag('--dry-run'), initGit: flag('--init-git'), summarise: val('--summarise') };
  const repo = val('--repo') || process.cwd();
  const show = (doc, text) => out(json ? JSON.stringify(doc, null, 2) : text);

  if (flag('--help') || flag('-h') || action === 'help') {
    out('coding share [status]\ncoding share check <url>\ncoding share join [<url>] [--summarise here|elsewhere] [--init-git]\ncoding share summarise here|elsewhere\ncoding share leave\n  --repo <dir>   --dry-run   --yes   --json\nFor a whole team: coding team join <url>');
    return 0;
  }
  if (action === 'status') {
    const rows = shareStatus(opts);
    show(rows, rows.length ? rows.map((r) => `${r.project}\n  transcripts  ${r.transcripts || 'this machine only'}\n  knowledge    ${r.knowledge || 'this machine only'}${r.ahead ? ` — ${r.ahead} commit(s) to push` : ''}${r.error ? ` — ERROR ${r.error}` : ''}\n  summarised   ${r.summarise}`).join('\n') : 'No project shares anything yet.');
    return rows.some((r) => r.error) ? 1 : 0;
  }
  if (action === 'check') {
    if (!arg) throw new ShareError('coding share check <url>');
    const c = check(arg, opts);
    show(c, c.usable ? `${arg}: ${{ absent: 'does not exist yet; join creates it, private', empty: 'private and empty', populated: 'private, with content' }[c.state]}` : c.reason);
    return c.usable ? 0 : 1;
  }
  if (action === 'join') {
    // Without a URL: <project>-knowledge on the instance chosen at install time.
    const url = arg || privateRepoUrl(`${path.basename(projectDir(repo, { ...opts, dryRun: true }))}-knowledge`, opts);
    if (!url) throw new ShareError('coding share join <url>');
    opts.confirm = async (p) => {
      if (!json) out(describe(p));
      return flag('--yes') || ask('Join? [y/N] ');
    };
    const r = await join(repo, url, opts);
    show(r, r.joined
      ? `Joined. Nothing was uploaded: \`coding sync --push\` does that, after asking.\n  backup of the local side: ${r.backup}${r.kept.length ? `\n  kept the shared version of: ${r.kept.join(', ')}` : ''}${r.reload?.error ? `\n  the running store could not reload (${r.reload.error}); it does at its next start` : ''}`
      : opts.dryRun ? `${describe(r.preview)}\nDry run: nothing changed.` : 'Nothing changed.');
    return 0;
  }
  if (action === 'summarise') {
    const r = setSummariser(repo, arg, opts);
    show(r, `${path.basename(r.repo)} is summarised ${r.summarise === 'here' ? 'on this machine' : 'on another machine'}.`);
    return 0;
  }
  if (action === 'leave') {
    if (!flag('--yes') && !(await ask(`Stop sharing the knowledge of ${path.basename(path.resolve(repo))}? Everything stays on this machine. [y/N] `))) { out('Nothing changed.'); return 0; }
    const r = await leave(repo, opts);
    show(r, `Left ${r.url}. Everything learned stays here.${r.unpushed ? ' Some of it was never pushed there.' : ''}\n  the old checkout: ${r.backup}`);
    return 0;
  }
  throw new ShareError(`unknown command: ${action} (status, check, join, summarise, leave)`);
}

if (isMainModule(import.meta.url)) {
  main(process.argv).then((code) => { process.exitCode = code; }, (err) => {
    process.stderr.write(`coding share: ${err.message}\n`);
    process.exitCode = 1;
  });
}
