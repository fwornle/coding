/**
 * align — compare Confluence, knowledge packs, MkDocs and code; report what
 * disagrees, with verbatim quotes on both sides and a proposed change.
 *
 *   align doctor   [-c align.yaml]   the install check: tools, logins, sources, proxy, KB
 *   align validate [-c align.yaml]
 *   align snapshot [-c align.yaml]
 *   align check    [-c align.yaml] [--snapshot <id>] [--full] [--previous <run>] [--emit-prompts <file>] [--answers <file>]
 *                  --previous: the run to compare with and match findings to (default the latest)
 *                  incremental: only targets whose text, context, judge or
 *                  prompts changed since the last run are judged (--full: all)
 *   align report   [-c align.yaml] [--run <id>] [--json]
 *   align submit   [-c align.yaml] [--run <id>] [--kb <url>] [--dry-run]
 *                  findings → source-edit changesets in the KB, held for review;
 *                  held ones the run reports resolved or covered are withdrawn
 *   align export   [-c align.yaml] [--kb <url>] [--out <dir>]
 *                  accepted changesets → one change-request file per source
 *   align apply    [-c align.yaml] [--kb <url>] [--dry-run] [--source <id>] [--retry]
 *                  carry out accepted changesets as configured (PR, issue,
 *                  Confluence comment/edit, change request); outcome on each
 *   align ui       [-c align.yaml] [--kb <url> | --local] [--port <n>] [--no-open]
 *                  the review page (the viewer's Changes view) in the browser,
 *                  against the KB or the local review store in the workdir
 *   align stats    [-c align.yaml] [--kb <url>] [--json]
 *                  precision from the reviewers' accept/reject, by kind, by
 *                  whether the readings agreed, by the verdict's basis
 *   align config   [-c align.yaml] [--kb <url>] [--pull | --push]
 *                  the actions in force; --pull writes the KB's (config
 *                  button) into align.yaml, --push sends align.yaml's to the KB
 *
 * Model calls go through rapid-llm-proxy when it answers. Without it (a
 * machine with no coding), `--emit-prompts` writes the prompts the run needs;
 * the agent running the skill answers them into a JSON file { key: answer },
 * and `--answers` replays the run with those answers.
 */

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { proxyBaseUrl, proxyComplete } from '../llm/proxy-complete.mjs';
import { latestRun, readRun, runChecks, writeRun } from './check.mjs';
import { loadConfig } from './config.mjs';
import { planApply, readLedger, runApply } from './apply.mjs';
import { changeRequests, existingChangesets, getSettings, putSettings, recordOutcome, submitRun, withdrawResolved } from './changesets.mjs';
import { effectiveActions, replaceActionsBlock, SOURCE_KINDS } from './config.mjs';
import { answersComplete, promptKey } from './judge.mjs';
import { doctor, renderDoctor } from './doctor.mjs';
import { alignmentStats, renderStats } from './precision.mjs';
import { renderMarkdown } from './report.mjs';
import { localStorePath } from './review-store.mjs';
import { startUi } from './ui-server.mjs';
import { readSnapshot, takeSnapshot } from './snapshot.mjs';

function args(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-c' || a === '--config') out.config = argv[++i];
    else if (a.startsWith('--')) {
      const k = a.slice(2);
      out[k] = argv[i + 1] && !argv[i + 1].startsWith('-') ? argv[++i] : true;
    } else out._.push(a);
  }
  return out;
}

async function proxyUp() {
  try {
    // /health is usually instant but can take seconds while the proxy is busy.
    const r = await fetch(`${proxyBaseUrl()}/health`, { signal: AbortSignal.timeout(10_000) });
    return r.ok;
  } catch { return false; }
}

export async function main(argv = process.argv.slice(2), io = { out: (s) => process.stdout.write(`${s}\n`), err: (s) => process.stderr.write(`${s}\n`) }) {
  const a = args(argv);
  const cmd = a._[0];
  if (!cmd || cmd === 'help' || a.help) {
    io.out('usage: align doctor|validate|snapshot|check|report|submit|ui|export|apply|stats|config [-c align.yaml] (see lib/align/cli.mjs)');
    return cmd ? 0 : 1;
  }
  if (cmd === 'doctor') {
    const file = a.config ?? 'align.yaml';
    const explicit = a.config !== undefined;
    if (explicit && !fs.existsSync(file)) { io.err(`no config at ${file}`); return 1; }
    const cfg = fs.existsSync(file) ? loadConfig(file) : null;
    if (!cfg) io.out(`no ${file} here: checking the basics only (pass -c <config> to check a config's needs)`);
    const r = await doctor(cfg);
    io.out(renderDoctor(r));
    return r.ok ? 0 : 1;
  }
  const cfg = loadConfig(a.config ?? 'align.yaml');

  if (cmd === 'validate') {
    io.out(`ok: ${cfg.sources.length} sources, ${cfg.checks.length} checks, workdir ${cfg.workdir}`);
    return 0;
  }
  if (cmd === 'snapshot') {
    const s = takeSnapshot(cfg);
    io.out(`snapshot ${s.id}: ${s.items.length} items → ${s.dir}`);
    for (const e of s.errors) io.err(`  warn: ${e}`);
    return 0;
  }
  if (cmd === 'check') {
    const snap = readSnapshot(cfg, typeof a.snapshot === 'string' ? a.snapshot : undefined);
    let complete;
    const missing = [];
    if (a['emit-prompts'] || a.answers) {
      const answers = typeof a.answers === 'string' ? JSON.parse(fs.readFileSync(a.answers, 'utf8')) : {};
      complete = answersComplete(answers, missing);
    } else {
      if (!(await proxyUp())) {
        io.err(`no LLM proxy at ${proxyBaseUrl()}: use --emit-prompts <file>, answer the prompts, then --answers <file>`);
        return 2;
      }
      complete = proxyComplete({ process: cfg.judge.process, complexity: cfg.judge.complexity });
    }
    const doc = await runChecks(cfg, snap, { complete, previous: typeof a.previous === 'string' ? readRun(cfg, a.previous) : latestRun(cfg), full: !!a.full, log: (m) => io.err(m) });
    if (typeof a['emit-prompts'] === 'string') {
      fs.writeFileSync(a['emit-prompts'], JSON.stringify(missing.map((m) => ({ key: m.key ?? promptKey(m.messages), messages: m.messages })), null, 2));
      io.out(`${missing.length} prompts → ${a['emit-prompts']} (answer them into { "<key>": "<answer>" } and run check --answers)`);
      if (missing.length) return 0;
    }
    const dir = writeRun(cfg, doc);
    fs.writeFileSync(path.join(dir, 'report.md'), renderMarkdown(doc));
    const u = doc.run.units;
    const kept = doc.matches.filter((m) => !m.coveredBy).length;
    const folded = doc.matches.length - kept;
    if (doc.matches.length) io.out(`${kept} re-worded findings kept their earlier id${folded ? `; ${folded} earlier findings are covered by a broader one` : ''}`);
    io.out(`run ${doc.run.id}: ${doc.findings.filter((f) => !f.dismissed).length} findings, ${doc.pending.length} pending`
      + ` (${u.judged} targets judged, ${u.reused} unchanged and reused) → ${dir}`);
    return 0;
  }
  if (cmd === 'report') {
    const root = path.join(cfg.workdir, 'runs');
    const doc = typeof a.run === 'string'
      ? JSON.parse(fs.readFileSync(path.join(root, a.run, 'findings.json'), 'utf8'))
      : latestRun(cfg);
    if (!doc) { io.err('no run yet: run `align check` first'); return 1; }
    io.out(a.json ? JSON.stringify(doc, null, 2) : renderMarkdown(doc));
    return 0;
  }
  if (cmd === 'ui') {
    const kbUrl = a.local ? null : typeof a.kb === 'string' ? a.kb.replace(/\/$/, '') : cfg.kb?.url ?? null;
    const r = await startUi(cfg, { kbUrl, port: typeof a.port === 'string' ? Number(a.port) : 0, open: !a['no-open'], log: (m) => io.err(m) });
    io.out(`${r.reused ? 'already running' : 'review page'}: ${r.url}/?scope=sources (${kbUrl ? `KB ${kbUrl}` : `local review ${localStorePath(cfg)}`})`);
    if (r.reused) return 0;
    io.out('Ctrl-C stops it.');
    await new Promise((resolve) => {
      for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, () => r.server.close(() => resolve()));
    });
    return 0;
  }
  if (cmd === 'submit' || cmd === 'export' || cmd === 'apply' || cmd === 'config' || cmd === 'stats') {
    // No KB configured: the local review store in the workdir (align ui serves it).
    const kbUrl = typeof a.kb === 'string' ? a.kb.replace(/\/$/, '') : cfg.kb?.url ?? pathToFileURL(localStorePath(cfg)).href;
    if (cmd === 'submit') {
      const root = path.join(cfg.workdir, 'runs');
      const doc = typeof a.run === 'string' ? JSON.parse(fs.readFileSync(path.join(root, a.run, 'findings.json'), 'utf8')) : latestRun(cfg);
      if (!doc) { io.err('no run yet: run `align check` first'); return 1; }
      const results = await submitRun(doc, { kbUrl, dryRun: !!a['dry-run'] });
      const tally = {};
      for (const r of results) tally[r.result] = (tally[r.result] ?? 0) + 1;
      io.out(`run ${doc.run.id} → ${kbUrl}: ${Object.entries(tally).map(([k, v]) => `${v} ${k}`).join(', ')}`);
      const gone = await withdrawResolved(doc, { kbUrl, dryRun: !!a['dry-run'] });
      for (const g of gone) io.out(`  ${g.result}: ${g.changeset} — ${g.reason}${g.error ? ` (${g.error}; reject it in the viewer if it should go)` : ''}`);
      return 0;
    }
    if (cmd === 'config') return configCmd(a, cfg, kbUrl, io);
    if (cmd === 'apply') return applyCmd(a, cfg, kbUrl, io);
    if (cmd === 'stats') {
      const stats = alignmentStats(await existingChangesets(kbUrl));
      io.out(a.json ? JSON.stringify(stats, null, 2) : renderStats(stats));
      return 0;
    }
    const accepted = (await existingChangesets(kbUrl)).filter((cs) => cs.status === 'accepted');
    const docs = changeRequests(accepted);
    const out = typeof a.out === 'string' ? a.out : path.join(cfg.workdir, 'exports', new Date().toISOString().slice(0, 10));
    fs.mkdirSync(out, { recursive: true });
    for (const [source, md] of Object.entries(docs)) fs.writeFileSync(path.join(out, `${source}.md`), md);
    io.out(`${accepted.length} accepted changesets → ${Object.keys(docs).length} change-request files in ${out}`);
    return 0;
  }
  io.err(`unknown command: ${cmd}`);
  return 1;
}

const configFile = (a) => a.config ?? 'align.yaml';

function actionTable(actions) {
  return SOURCE_KINDS.map((k) => `  ${k.padEnd(11)} ${Object.entries(actions[k] ?? {}).map(([fk, act]) => `${fk}: ${act}`).join(', ')}`).join('\n');
}

async function configCmd(a, cfg, kbUrl, io) {
  if (a.push) {
    const doc = await putSettings(kbUrl, { actions: cfg.actions }, process.env.USER || 'align');
    io.out(`align.yaml's actions → ${kbUrl} (by ${doc.by})`);
    return 0;
  }
  const kb = await getSettings(kbUrl);
  const eff = effectiveActions(cfg, kb);
  for (const e of eff.errors) io.err(`  the KB's settings are invalid and ignored: ${e}`);
  if (a.pull) {
    if (!kb?.settings?.actions || eff.errors.length) { io.err('nothing to pull: the KB has no valid actions'); return 1; }
    const file = configFile(a);
    fs.writeFileSync(file, replaceActionsBlock(fs.readFileSync(file, 'utf8'), kb.settings.actions));
    io.out(`the KB's actions (set by ${kb.by} at ${kb.at}) → ${file}`);
    return 0;
  }
  io.out(`actions in force (from ${eff.from}):\n${actionTable(eff.actions)}`);
  return 0;
}

async function applyCmd(a, cfg, kbUrl, io) {
  const all = await existingChangesets(kbUrl);
  const eff = effectiveActions(cfg, await getSettings(kbUrl));
  for (const e of eff.errors) io.err(`  the KB's settings are invalid and ignored: ${e}`);
  const { tasks, settled } = planApply(cfg, all, {
    actions: eff.actions, ledger: readLedger(cfg), retry: !!a.retry, only: typeof a.source === 'string' ? a.source : null,
  });
  io.out(`actions from ${eff.from}; ${tasks.length} to carry out, ${settled.length} already done or skipped`);
  for (const t of tasks) {
    const what = t.edit ? `${t.source} ${t.edit.target.title ?? t.edit.target.itemId}` : '(undecided, no edit)';
    io.out(`  ${t.action.padEnd(14)} ${what}  [${t.cs.finding?.priority ?? ''} ${t.cs.finding?.kind ?? ''}, ${t.cs.id}]`);
  }
  if (a['dry-run'] || !tasks.length) return 0;
  const results = await runApply(cfg, tasks, {
    record: (cs, o) => recordOutcome(kbUrl, cs.id, o),
    log: (m) => io.err(m),
  });
  const tally = {};
  for (const r of results) tally[r.status] = (tally[r.status] ?? 0) + 1;
  for (const r of results) {
    if (r.status !== 'done') io.out(`  ${r.status}: ${r.t.source ?? r.t.cs.id} — ${r.error}`);
  }
  for (const ref of new Set(results.filter((r) => r.ref).map((r) => r.ref))) io.out(`  → ${ref}`);
  io.out(Object.entries(tally).map(([k, v]) => `${v} ${k}`).join(', '));
  return results.some((r) => r.status === 'failed') ? 3 : 0;
}
