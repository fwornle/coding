#!/usr/bin/env node
/**
 * retag-worktree-projects — fold knowledge stamped with a git WORKTREE's
 * directory name back into the project the worktree belongs to.
 *
 * WHY. Until lib/teams/config.cjs `projectIdFor` learned that a linked worktree
 * is its main checkout (2026-12-17), a turn worked in `coding-wt-history/` was
 * stamped `project: coding-wt-history` — by the ETM for the session's own
 * directory, and by the repo router for a turn whose files lay in a worktree.
 * Consolidation then minted a Project entity per worktree name
 * (`CodingWtHistory`, …) and hung the rows off it. Those rows are invisible to
 * every `coding` team filter, and the fake projects clutter the System root.
 *
 * WHAT IT DOES (dry run unless --apply):
 *   1. Candidates: every project key `<main>-*` on a row that names no
 *      discovered repo and no declared team. Each is shown with its evidence
 *      (a live worktree of <main>, or gone from disk) so a human can veto it
 *      with --exclude before anything is written.
 *   2. Rows tagged with a candidate get `metadata.project` / `metadata.team`
 *      set to <main>, with `retaggedFrom` recording the old value. The PUT
 *      sends FULL metadata: km-core's mergeAttributes replaces `metadata`
 *      shallowly, so a partial object would erase the rest.
 *   3. Each candidate's Project entity has its outgoing edges re-created from
 *      the real <main> Project (same type, skipped when already present), and
 *      is then deleted — DELETE takes its incident edges with it. Re-pointing
 *      first means no row is an orphan in between.
 *
 * Writes go through obs-api, the graph's single writer. Dolt keeps every
 * earlier commit, so the pre-cleanup graph stays recoverable.
 *
 * Usage:
 *   node scripts/retag-worktree-projects.mjs                 # dry run
 *   node scripts/retag-worktree-projects.mjs --exclude a,b   # veto candidates
 *   node scripts/retag-worktree-projects.mjs --main integrations/semantic-analysis
 *   node scripts/retag-worktree-projects.mjs --map homebrew=glass,ft-slidefix=fine-tuning
 *   node scripts/retag-worktree-projects.mjs --apply
 *
 * --map old=new[,…] folds names the prefix rule cannot see: a worktree under
 * ~/Agentic/_work/wt/<name> carries the branch name, not the repo's, and the
 * repo router once filed a turn under ANY git root it touched (/opt/homebrew).
 * Each mapped name goes to its own target, which must be a known project with
 * a Project entity. Choose the target from the files the rows touched.
 *   then: node scripts/anchor-unstructured-entities.mjs --check
 */

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { classOf, projectSlug, resolveProjectKey } from '../lib/knowledge/structural-anchors.mjs';
import { discoveredProjects } from '../lib/teams/discover.mjs';

const require = createRequire(import.meta.url);
const teamsConfig = require('../lib/teams/config.cjs');
const { mainCheckout } = require('../lib/paths/main-checkout.cjs');

const OBS_API = process.env.OBS_API_URL || 'http://localhost:12436';
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const APPLY = process.argv.includes('--apply');
const argList = (flag) => {
  const i = process.argv.indexOf(flag);
  return i < 0 ? [] : String(process.argv[i + 1] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
};
const EXCLUDE = new Set(argList('--exclude'));
// --map old=new: explicit folds, each to its own target project.
const MAP = new Map(argList('--map').map((pair) => {
  const [from, to] = pair.split('=').map((x) => x.trim());
  if (!from || !to) { process.stderr.write(`--map: expected old=new, got "${pair}"\n`); process.exit(2); }
  return [from, to];
}));
// --main <dir>: fold another repo's worktrees (a submodule such as
// integrations/semantic-analysis has worktrees of its own). Default: this one.
const MAIN_ARG = argList('--main')[0];
const MAIN_DIR = mainCheckout(MAIN_ARG ? path.resolve(MAIN_ARG) : REPO_ROOT);
const MAIN = teamsConfig.projectIdFor(MAIN_DIR);

const out = (m = '') => process.stdout.write(`${m}\n`);

const get = async (p) => {
  const r = await fetch(`${OBS_API}${p}`, { signal: AbortSignal.timeout(300_000) });
  if (!r.ok) throw new Error(`GET ${p} -> ${r.status}`);
  return (await r.json()).data;
};
const send = async (method, p, body) => {
  const r = await fetch(`${OBS_API}${p}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(60_000),
  });
  if (!r.ok) throw new Error(`${method} ${p} -> ${r.status} ${(await r.text()).slice(0, 140)}`);
  return r.json();
};

const entities = await get('/api/v1/entities?limit=100000');
const relations = await get('/api/v1/relations?limit=200000');
const byId = new Map(entities.map((e) => [e.id, e]));
const relType = (r) => r.attributes?.type ?? r.type;

// ── 1. candidates ────────────────────────────────────────────────────────────
const known = new Set([MAIN]);
try {
  for (const r of discoveredProjects({ codingRoot: MAIN_DIR })) {
    try { known.add(teamsConfig.projectIdFor(r.hostPath || r.path)); } catch { known.add(path.basename(r.path)); }
  }
} catch { /* no discovery cache: the prefix rule and the review below still apply */ }
try { for (const id of Object.keys(teamsConfig.loadTeams().teams)) known.add(id); } catch { /* no teams config */ }

const keyOf = (e) => {
  const m = e.metadata ?? {};
  return resolveProjectKey(e) ?? m.metadata?.project ?? null;
};
const prefix = `${MAIN}-`;
const counts = new Map();
for (const e of entities) {
  const k = keyOf(e);
  if (typeof k !== 'string') continue;
  if (!MAP.has(k) && (!k.startsWith(prefix) || known.has(k))) continue;
  counts.set(k, (counts.get(k) ?? 0) + 1);
}

const targetOf = (name) => MAP.get(name) ?? MAIN;
const evidence = (name) => {
  if (MAP.has(name)) return `--map → ${MAP.get(name)}`;
  for (const dir of [path.join(path.dirname(MAIN_DIR), name), path.join(MAIN_DIR, '.claude', 'worktrees', name.slice(prefix.length))]) {
    if (!fs.existsSync(dir)) continue;
    return mainCheckout(dir) === MAIN_DIR ? `live worktree of ${MAIN} (${dir})` : `EXISTS and is NOT a worktree of ${MAIN} (${dir})`;
  }
  return 'gone from disk';
};

const candidates = new Set();
out(`main project: ${MAIN} (${MAIN_DIR})    mode: ${APPLY ? 'APPLY' : 'DRY RUN'}`);
out('');
out('candidate worktree project names:');
for (const [k, n] of [...counts].sort()) {
  const ev = evidence(k);
  const vetoed = EXCLUDE.has(k) || ev.startsWith('EXISTS and is NOT');
  if (!vetoed) candidates.add(k);
  out(`  ${vetoed ? 'SKIP' : '    '} ${k.padEnd(34)} ${String(n).padStart(3)} row(s)  ${ev}${EXCLUDE.has(k) ? '  [--exclude]' : ''}`);
}
if (!candidates.size) { out('  (none)'); process.exit(0); }
const candSlugs = new Map([...candidates].map((k) => [projectSlug(k), k]));

// The Project entity of every target. Oldest wins when a slug has several
// (a closed duplicate is not served by /api/v1/entities, so normally one).
const projectEntityOf = new Map();
for (const target of new Set([...candidates].map(targetOf))) {
  const p = entities
    .filter((e) => classOf(e) === 'Project' && projectSlug(e.name) === projectSlug(target) && !candSlugs.has(projectSlug(e.name)))
    .sort((a, b) => String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')))[0];
  if (!p) { out(`\nno Project entity for ${target} — refusing to re-point edges into nothing`); process.exit(1); }
  projectEntityOf.set(target, p);
}
const targetProjectOf = (fake) => projectEntityOf.get(targetOf(candSlugs.get(projectSlug(fake.name)) ?? keyOf(fake)));

// ── 2. rows ──────────────────────────────────────────────────────────────────
const isFakeProject = (e) => classOf(e) === 'Project'
  && (candidates.has(keyOf(e)) || candSlugs.has(projectSlug(e.name)));
const rows = entities.filter((e) => !isFakeProject(e) && candidates.has(keyOf(e)));

out('');
out(`rows to re-tag: ${rows.length}`);
const byClass = {};
for (const e of rows) byClass[classOf(e)] = (byClass[classOf(e)] ?? 0) + 1;
out(`  by class: ${JSON.stringify(byClass)}`);
for (const e of rows) out(`  ${classOf(e).padEnd(11)} ${keyOf(e).padEnd(30)} → ${targetOf(keyOf(e)).padEnd(20)} ${String(e.name ?? '').slice(0, 60)}`);

// ── 3. fake Project entities ─────────────────────────────────────────────────
const fakes = entities.filter(isFakeProject);
const hasEdge = new Set(relations.map((r) => `${r.source}\u0000${relType(r)}\u0000${r.target}`));
const repoint = [];
const dropped = [];
for (const p of fakes) {
  const to = targetProjectOf(p);
  for (const r of relations) {
    if (r.source === p.id && !isFakeProject(byId.get(r.target) ?? {})) {
      repoint.push({ project: p, to, rel: r, dup: hasEdge.has(`${to.id}\u0000${relType(r)}\u0000${r.target}`) });
    } else if (r.target === p.id) {
      dropped.push({ project: p, rel: r });
    }
  }
}
out('');
out(`fake Project entities to delete: ${fakes.length}`);
for (const p of fakes) {
  const n = repoint.filter((x) => x.project === p).length;
  out(`  ${String(p.name).padEnd(34)} ${keyOf(p) ?? '-'}  (${n} outgoing edge(s) → ${targetProjectOf(p).name})`);
}
out(`edges re-pointed: ${repoint.filter((x) => !x.dup).length}` +
  ` (+${repoint.filter((x) => x.dup).length} already present there)`);
for (const x of repoint) {
  const t = byId.get(x.rel.target);
  out(`  ${x.dup ? '(exists) ' : ''}${x.to.name} -${relType(x.rel)}-> ${classOf(t ?? {})}: ${String(t?.name ?? x.rel.target).slice(0, 60)}`);
}
const droppedTypes = {};
for (const x of dropped) {
  const s = byId.get(x.rel.source);
  const k = `${relType(x.rel)} from ${classOf(s ?? {})} ${s?.name ?? x.rel.source}`;
  droppedTypes[k] = (droppedTypes[k] ?? 0) + 1;
}
out(`incoming edges deleted with them: ${dropped.length}  ${JSON.stringify(droppedTypes)}`);

// Other repos' names that look like worktrees too — reported, never touched.
const others = entities.filter((e) => classOf(e) === 'Project' && /wt|worktree/i.test(String(e.name)) && !isFakeProject(e));
if (others.length) {
  out('');
  out(`not touched (look like worktrees of OTHER repos; out of scope): ${others.map((e) => e.name).join(', ')}`);
}

if (!APPLY) {
  out('');
  out('dry run — nothing written. Re-run with --apply (add --exclude a,b to veto names).');
  process.exit(0);
}

// ── apply ────────────────────────────────────────────────────────────────────
const now = new Date().toISOString();
let ok = 0;
let failed = 0;
const attempt = async (label, fn) => {
  try { await fn(); ok++; } catch (err) { failed++; out(`  FAILED ${label}: ${err.message}`); }
};

for (const e of rows) {
  const m = { ...(e.metadata ?? {}) };
  const old = keyOf(e);
  const to = targetOf(old);
  if (candidates.has(m.project)) m.project = to;
  if (candidates.has(m.team)) m.team = to;
  if (m.metadata && typeof m.metadata === 'object' && candidates.has(m.metadata.project)) m.metadata = { ...m.metadata, project: to };
  if (!m.project && !m.team) m.project = to;
  m.retaggedFrom = old;
  m.retaggedAt = now;
  await attempt(`re-tag ${e.id}`, () => send('PUT', `/api/v1/entities/${encodeURIComponent(e.id)}`, { metadata: m }));
}
for (const x of repoint) {
  if (x.dup) continue;
  await attempt(`edge → ${x.rel.target}`, () => send('POST', '/api/v1/relations', {
    from: x.to.id, to: x.rel.target, type: relType(x.rel),
    metadata: { ...(x.rel.attributes?.metadata ?? {}), source: 'retag-worktree-projects', repointedFrom: x.project.name },
  }));
}
for (const p of fakes) {
  await attempt(`delete ${p.name}`, () => send('DELETE', `/api/v1/entities/${encodeURIComponent(p.id)}`));
}
out('');
out(`applied: ${ok} write(s)${failed ? `, FAILED: ${failed}` : ''}`);
out('next: node scripts/anchor-unstructured-entities.mjs --check');
process.exit(failed ? 1 : 0);
