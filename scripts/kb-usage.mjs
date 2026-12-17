#!/usr/bin/env node
/**
 * Which injected knowledge the agents' answers used (KM roadmap, gap G6).
 *
 * Joins each retrieval capture (.data/retrieval-captures) to the agent's own
 * transcript turn and records which injected items the answer cited, read
 * through kb tools, or echoed (lib/kb-gaps/usage.mjs). Records go to
 * <data home>/var/kb-usage/<session>.jsonl; the gap miner refreshes them on
 * every run, this script on demand.
 *
 *   node scripts/kb-usage.mjs                    refresh the last 14 days, print the report
 *   node scripts/kb-usage.mjs --since 2026-12-01
 *   node scripts/kb-usage.mjs --no-save          report only
 *   node scripts/kb-usage.mjs --json
 *   node scripts/kb-usage.mjs --captures DIR     another checkout's .data/retrieval-captures
 */

import path from 'node:path';

import { REPO_ROOT } from '../lib/kb-gaps/sources.mjs';
import { usageFromCaptures, saveUsage, usageReport, usageDir } from '../lib/kb-gaps/usage.mjs';

const argv = process.argv.slice(2);
const has = (f) => argv.includes(f);
const val = (f) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : null; };
const out = (s) => process.stdout.write(`${s}\n`);

if (has('--help') || has('-h')) {
  out('usage: kb-usage.mjs [--since DATE] [--no-save] [--json] [--captures DIR]');
  process.exit(0);
}

const since = val('--since') ? new Date(val('--since')) : new Date(Date.now() - 14 * 86400000);
const { records, sessions, transcripts } = usageFromCaptures({ capturesDir: val('--captures') ?? path.join(REPO_ROOT, '.data', 'retrieval-captures'), since });
if (!has('--no-save')) saveUsage(records);
const answered = records.filter((r) => r.answered);
const rep = usageReport(answered);

if (has('--json')) {
  out(JSON.stringify({ since: since.toISOString(), sessions, transcripts, turns: records.length, ...rep }, null, 2));
  process.exit(0);
}
const pct = (x) => (x === null ? '-' : `${(x * 100).toFixed(1)}%`);
out(`since ${since.toISOString().slice(0, 10)}: ${sessions} captured session(s), ${transcripts} with a transcript here, ${records.length} turn(s) joined, ${answered.length} with an answer`);
out(`injected ${rep.injected} item(s), used ${rep.used} (${pct(rep.shareUsed)}): cited ${rep.how.cited}, read ${rep.how.read}, echoed ${rep.how.echoed}; ${rep.turnsUsingAny} of ${rep.turns} turn(s) used any`);
if (rep.readOnly) out(`read through kb tools without being injected: ${rep.readOnly}`);
for (const [a, r] of Object.entries(rep.perAgent)) out(`  ${a.padEnd(10)} ${String(r.turns).padStart(5)} turns  ${String(r.injected).padStart(5)} injected  ${String(r.used).padStart(4)} used  ${pct(r.shareUsed)}`);
if (rep.neverUsed.length) {
  out('injected most often, never used:');
  for (const i of rep.neverUsed) out(`  ${String(i.injected).padStart(3)}×  ${i.cite}`);
}
if (!has('--no-save')) out(`records: ${usageDir()}`);
