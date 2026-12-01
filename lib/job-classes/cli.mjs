#!/usr/bin/env node
/**
 * `coding job-classes …` — a team's shared job-class taxonomy
 * (lib/job-classes/package.mjs, .planning/shared-job-classes.md P2).
 *
 *   coding job-classes [status]                       bindings on this machine (and
 *                                                      rewrites the index, like `index`)
 *   coding job-classes init --team <id> [--repo <url>] create the team's package in
 *                                                      your learning checkout, commit
 *                                                      it locally, bind the team
 *   coding job-classes join --team <id> --repo <url>   use a teammate's package
 *   coding job-classes validate [<file or package dir>]
 *   coding job-classes index                           rewrite the proxy's bindings index
 *   coding job-classes propose --team <id> [--dry-run] the teacher drafts new classes from
 *                                                      the prompts this taxonomy cannot place
 *                                                      (P3; into your own learning repo)
 *   coding job-classes fold --team <id> [--dry-run] [--no-push]
 *                                                      maintainer: fold pending proposals
 *                                                      into a new version (lib/job-classes/evolve.mjs);
 *                                                      a package in a repo of its own is
 *                                                      pulled first and pushed after
 *   coding job-classes publish [--team <id>] [--push]  P6: this member's gate COUNTS (no prompts)
 *                                                      into the team package's gate/<pseudonym>.json;
 *                                                      --push pushes a shared clone (your own
 *                                                      learning checkout waits for coding sync --push)
 *   coding job-classes replay candidates|run|report|evidence
 *                                                      per-class replay trials (P4,
 *                                                      lib/job-classes/replay-cli.mjs)
 *   --json  machine-readable output
 *
 * Nothing here pushes, except `publish --push` and `fold` into a team's shared
 * clone (it carries the package only); `coding sync --push` pushes your own
 * checkout, after asking.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { cloneInto } from '../history/repo-link.mjs';
import { commit } from '../history/sync.mjs';
import {
  CODING_ROOT, DEFAULT_TAXONOMY, PACKAGE_DIR, TAXONOMY_FILE,
  bindingsFile, initPackage, joinTeam, validateTaxonomy, writeBindingsIndex,
} from './package.mjs';
import { fold, pendingProposals, propose, proxyTeacher, teamPackage } from './evolve.mjs';
import { boundTeams, publishTeamGate } from './gate.mjs';
import { isMainModule as isMainEntry } from '../utils/esm-cli.js';

const out = (s) => process.stdout.write(`${s}\n`);

function statusLines(doc) {
  const lines = [`job classes — default taxonomy: ${doc.default}`];
  const teams = Object.entries(doc.teams);
  if (!teams.length) lines.push('  no team is bound to a job-class repo (coding job-classes init --team <id>)');
  for (const [id, t] of teams) {
    lines.push(`  ${id.padEnd(16)} ${t.usable ? t.tag : 'NOT USED'}  ${t.repo}  (${t.state})`);
    if (t.usable) lines.push(`  ${''.padEnd(16)} projects: ${(t.projects || []).join(', ') || 'none found'}`);
    for (const e of t.errors) lines.push(`  ${''.padEnd(16)} ${e}`);
  }
  for (const c of doc.conflicts) lines.push(`  CONFLICT ${c.project}: in ${c.teams.join(' and ')}, bound to different repos — not labelled`);
  lines.push(`  index: ${bindingsFile()}`);
  return lines;
}

/** Where a written fold went: your own checkout waits for sync; a shared clone was pushed (or says why not). */
function foldWritten(r) {
  const committed = r.commit?.committed ? ' and committed' : '';
  if (r.state !== 'shared') return `written${committed} locally; coding sync --push shares it`;
  if (r.pushed) return `written${committed} and pushed`;
  return `written${committed} in the shared clone, NOT pushed${r.error ? `: ${r.error}` : ' (--no-push)'}`;
}

async function main(argv) {
  const args = argv.slice(2);
  const flag = (n) => args.includes(n);
  const val = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
  const action = args.find((a) => ['status', 'init', 'join', 'validate', 'index', 'propose', 'fold', 'publish', 'replay'].includes(a)) || 'status';
  const json = flag('--json');
  const print = (doc, lines) => out(json ? JSON.stringify(doc, null, 2) : lines.join('\n'));

  if (action === 'replay') {
    const { replayMain } = await import('./replay-cli.mjs');
    return replayMain(args, { print, commit: (dir, message) => commit(dir, { message }) });
  }

  if (action === 'validate') {
    const target = args[args.indexOf('validate') + 1];
    let file = target && !target.startsWith('--') ? path.resolve(target) : path.join(CODING_ROOT, DEFAULT_TAXONOMY);
    if (fs.existsSync(file) && fs.statSync(file).isDirectory()) {
      file = fs.existsSync(path.join(file, TAXONOMY_FILE)) ? path.join(file, TAXONOMY_FILE) : path.join(file, PACKAGE_DIR, TAXONOMY_FILE);
    }
    const shared = path.basename(file) === TAXONOMY_FILE;
    const v = validateTaxonomy(file, { requireName: shared });
    print({ file, ...v }, [v.errors.length ? `✗ ${file}` : `✓ ${file}: ${v.tag}, ${v.classes} classes`, ...v.errors.map((e) => `  ${e}`)]);
    return v.errors.length ? 1 : 0;
  }

  const clone = (dir, url) => cloneInto(dir, url, { log: (m) => process.stderr.write(`${m}\n`), legacy: 'restructure' });

  if (action === 'init') {
    const r = initPackage({ team: val('--team'), repo: val('--repo'), cwd: process.cwd(), commit: (dir, message) => commit(dir, { message }), clone });
    print(r, [
      r.created ? `✓ created ${r.file} (${r.tag})` : `✓ ${r.file} already exists (${r.tag}) — bound the team to it`,
      ...(r.commit ? [r.commit.committed ? '  committed locally in your learning checkout' : `  not committed${r.commit.error ? `: ${r.commit.error}` : ' (nothing changed)'}`] : []),
      '',
      ...statusLines(r.index),
      '',
      'Next:',
      '  coding sync --push                               share it (asks first)',
      `  coding job-classes join --team ${r.team} --repo ${r.repo}   what each teammate runs`,
      `  node scripts/measure-job-classes.mjs --team=${r.team} --taxonomy=${r.file} --students=<model>   measure it on the team's prompts`,
    ]);
    return 0;
  }

  if (action === 'propose') {
    const r = await propose({ team: val('--team'), cwd: process.cwd(), complete: proxyTeacher(), dryRun: flag('--dry-run'), commit: (dir, message) => commit(dir, { message }) });
    print(r, [
      `${r.taxonomy}: ${r.gapsSeen} of ${r.gapsAvailable} unplaced prompts shown to the teacher${r.note ? ` — ${r.note}` : ''}`,
      ...r.proposals.map((p) => `  + ${p.id}: ${p.test}  (holds ${p.support})\n      e.g. ${p.examples.join(' | ')}`),
      ...r.dropped.map((d) => `  - ${d.id || '?'}: dropped, ${d.reason}`),
      ...(r.file ? [`written to ${r.file}${r.commit?.committed ? ', committed locally' : ''}`, 'coding sync --push shares it; the maintainer folds it.'] : []),
      ...(!r.proposals.length && !r.note ? ['nothing to propose'] : []),
    ]);
    return 0;
  }

  if (action === 'publish') {
    const teams = val('--team') ? [String(val('--team')).toLowerCase()] : boundTeams();
    if (!teams.length) { out('no team is bound to a job-class package (coding job-classes join --team <id> --repo <url>)'); return 1; }
    const results = [];
    for (const team of teams) {
      try { results.push(await publishTeamGate({ team, push: flag('--push') })); } catch (err) { results.push({ team, error: err.message }); }
    }
    print(results, results.flatMap((r) => (r.error && !r.file ? [`${r.team}: ${r.error}`] : [
      `${r.team} (${r.tag}) as ${r.member}: ${r.pools} pool(s) → ${r.file}`,
      `  ${r.changed ? 'updated' : 'unchanged'}${r.committed ? ', committed' : ''}${r.pushed ? ', pushed' : ''}${r.pushLater ? ', pushed by: coding sync --push' : ''}${!r.pushed && !r.pushLater && r.committed && r.state === 'shared' ? ' (not pushed: --push)' : ''}`,
      ...(r.error ? [`  ${r.error}`] : []),
      'Counts only (labelled / checked / agreed per class, and which classes were confused); no prompt leaves this machine.',
    ])));
    return results.some((r) => r.error) ? 1 : 0;
  }

  if (action === 'fold') {
    const team = String(val('--team') || '').toLowerCase();
    if (flag('--pending')) {
      const list = pendingProposals(team, { pkg: teamPackage(team) });
      print(list, list.length ? list.map((p) => `  ${p.key}  ${p.id}: ${p.test}`) : ['no pending proposals']);
      return 0;
    }
    const r = await fold({ team, complete: proxyTeacher(), dryRun: flag('--dry-run'), push: !flag('--no-push'), sample: Number(val('--sample')) || undefined, commit: (dir, message) => commit(dir, { message }) });
    print(r, [
      `${r.from} → ${r.to ?? r.from}${r.note ? `: ${r.note}` : ''}`,
      ...r.decisions.map((d) => `  ${d.decision.padEnd(7)} ${d.decision === 'merge' ? `${d.retired} into ${d.into} (${d.reason})` : `${d.id}${d.into ? ` → ${d.into}` : ''}${d.reason ? ` — ${d.reason}` : ''}`}`),
      ...(r.stability ? [`  stability: kappa ${r.stability.kappa?.toFixed(2) ?? '—'} on ${r.stability.compared} of ${r.stability.sample} prompts (gate ${r.stability.gate})`] : []),
      ...(r.refused ? [`REFUSED: ${r.refused}`] : []),
      ...(r.written ? [foldWritten(r)] : r.decisions.length && !r.refused ? ['dry run: nothing written'] : []),
    ]);
    return r.refused ? 1 : 0;
  }

  if (action === 'join') {
    const r = joinTeam({ team: val('--team'), repo: val('--repo'), clone });
    print(r, [`✓ team ${r.team} uses the job classes in ${r.repo}${r.cloned ? ' (cloned)' : ''}`, '', ...statusLines(r.index)]);
    return Object.values(r.index.teams).some((t) => !t.usable) ? 1 : 0;
  }

  const doc = writeBindingsIndex();
  print(doc, statusLines(doc));
  return doc.conflicts.length || Object.values(doc.teams).some((t) => !t.usable) ? 1 : 0;
}

if (isMainEntry(import.meta.url)) {
  main(process.argv).then((code) => process.exit(code), (err) => {
    process.stderr.write(`coding job-classes: ${err.message}\n`);
    process.exit(1);
  });
}
