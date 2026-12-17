#!/usr/bin/env node
/**
 * mine-kb-gaps — find what the coding KB was missing or got wrong, and propose
 * fixes as `gap-miner` changesets (held for review). KM roadmap P3.
 *
 *   node scripts/mine-kb-gaps.mjs                 one run (LLM only while the user is active)
 *   node scripts/mine-kb-gaps.mjs --dry-run       detect + compose, submit nothing, record nothing
 *   node scripts/mine-kb-gaps.mjs --no-llm        detect only (findings stay for the next run)
 *   node scripts/mine-kb-gaps.mjs --llm           compose even when the user is away
 *   node scripts/mine-kb-gaps.mjs --since 2026-12-01 --only weak-retrieval,stale-pointer
 *   node scripts/mine-kb-gaps.mjs --report        per-detector review outcomes, and which are on
 *
 * The health coordinator starts a run once a day, at the first moment the user
 * is active (scripts/health-coordinator.js, like consolidation). Config:
 * config/kb-gap-miner.yaml. Reports: <data home>/var/kb-gaps/runs/.
 */

import process from 'node:process';

import {
  runMiner, loadConfig, acceptanceStats, detectorStatus, DETECTORS,
} from '../lib/kb-gaps/miner.mjs';
import { listChangesets } from '../lib/kb-gaps/sources.mjs';

const argv = process.argv.slice(2);
const has = (f) => argv.includes(f);
const val = (f) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : undefined; };
const out = (s) => process.stdout.write(`${s}\n`);

if (has('-h') || has('--help')) {
  out('usage: mine-kb-gaps.mjs [--dry-run] [--no-llm|--llm] [--since DATE] [--only a,b] [--report] [--json]');
  process.exit(0);
}

const cfg = loadConfig();

if (has('--report')) {
  const stats = acceptanceStats(await listChangesets());
  const rows = DETECTORS.map((d) => ({ detector: d.id, ...(stats[d.id] ?? { submitted: 0, accepted: 0, rejected: 0, held: 0, reviewed: 0, acceptance: null }), status: detectorStatus(d.id, cfg, stats) }));
  const pct = (a) => (a === null ? '-' : `${Math.round(a * 100)}%`);
  if (has('--json')) out(JSON.stringify({ detectors: rows, byVerification: stats.byVerification }, null, 2));
  else {
    out('detector            submitted  held  accepted  rejected  acceptance  state');
    for (const r of rows) {
      out(`${r.detector.padEnd(20)}${String(r.submitted).padStart(9)}${String(r.held).padStart(6)}${String(r.accepted).padStart(10)}${String(r.rejected).padStart(10)}${pct(r.acceptance).padStart(12)}  ${r.status.on ? 'on' : 'OFF'} (${r.status.why})`);
    }
    out('');
    out('verification        submitted  held  accepted  rejected  acceptance');
    for (const [k, r] of Object.entries(stats.byVerification)) {
      out(`${k.padEnd(20)}${String(r.submitted).padStart(9)}${String(r.held).padStart(6)}${String(r.accepted).padStart(10)}${String(r.rejected).padStart(10)}${pct(r.acceptance).padStart(12)}`);
    }
  }
  process.exit(0);
}

const report = await runMiner({
  cfg,
  dryRun: has('--dry-run'),
  llm: has('--no-llm') ? false : has('--llm') ? true : 'auto',
  since: val('--since'),
  only: val('--only')?.split(',').map((s) => s.trim()).filter(Boolean),
});

if (has('--json')) {
  out(JSON.stringify(report, null, 2));
} else {
  const by = {};
  for (const f of report.findings) by[f.result] = (by[f.result] ?? 0) + 1;
  out(`${report.findings.length} finding(s): ${Object.entries(by).map(([k, v]) => `${v} ${k}`).join(', ') || 'none'}`);
  for (const f of report.findings) out(`  [${f.detector}] ${f.result}${f.changeset && typeof f.changeset === 'string' ? ` ${f.changeset}` : ''}  ${f.title}${f.reason ? ` — ${f.reason}` : ''}${f.error ? ` — ${f.error}` : ''}`);
  out(`report: ${report.file}`);
}
