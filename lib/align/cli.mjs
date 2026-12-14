/**
 * align — compare Confluence, knowledge packs, MkDocs and code; report what
 * disagrees, with verbatim quotes on both sides and a proposed change.
 *
 *   align validate [-c align.yaml]
 *   align snapshot [-c align.yaml]
 *   align check    [-c align.yaml] [--snapshot <id>] [--emit-prompts <file>] [--answers <file>]
 *   align report   [-c align.yaml] [--run <id>] [--json]
 *   align submit   [-c align.yaml] [--run <id>] [--kb <url>] [--dry-run]
 *                  findings → source-edit changesets in the KB, held for review
 *   align export   [-c align.yaml] [--kb <url>] [--out <dir>]
 *                  accepted changesets → one change-request file per source
 *
 * Model calls go through rapid-llm-proxy when it answers. Without it (a
 * machine with no coding), `--emit-prompts` writes the prompts the run needs;
 * the agent running the skill answers them into a JSON file { key: answer },
 * and `--answers` replays the run with those answers.
 */

import fs from 'node:fs';
import path from 'node:path';
import { proxyBaseUrl, proxyComplete } from '../llm/proxy-complete.mjs';
import { latestRun, runChecks, writeRun } from './check.mjs';
import { loadConfig } from './config.mjs';
import { changeRequests, existingChangesets, submitRun } from './changesets.mjs';
import { answersComplete, promptKey } from './judge.mjs';
import { renderMarkdown } from './report.mjs';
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
    io.out('usage: align validate|snapshot|check|report|submit|export [-c align.yaml] (see lib/align/cli.mjs)');
    return cmd ? 0 : 1;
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
    const doc = await runChecks(cfg, snap, { complete, previous: latestRun(cfg), log: (m) => io.err(m) });
    if (typeof a['emit-prompts'] === 'string') {
      fs.writeFileSync(a['emit-prompts'], JSON.stringify(missing.map((m) => ({ key: m.key ?? promptKey(m.messages), messages: m.messages })), null, 2));
      io.out(`${missing.length} prompts → ${a['emit-prompts']} (answer them into { "<key>": "<answer>" } and run check --answers)`);
      if (missing.length) return 0;
    }
    const dir = writeRun(cfg, doc);
    fs.writeFileSync(path.join(dir, 'report.md'), renderMarkdown(doc));
    io.out(`run ${doc.run.id}: ${doc.findings.filter((f) => !f.dismissed).length} findings, ${doc.pending.length} pending → ${dir}`);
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
  if (cmd === 'submit' || cmd === 'export') {
    const kbUrl = typeof a.kb === 'string' ? a.kb.replace(/\/$/, '') : cfg.kb?.url;
    if (!kbUrl) { io.err('no KB: set kb.url in the config or pass --kb <url>'); return 1; }
    if (cmd === 'submit') {
      const root = path.join(cfg.workdir, 'runs');
      const doc = typeof a.run === 'string' ? JSON.parse(fs.readFileSync(path.join(root, a.run, 'findings.json'), 'utf8')) : latestRun(cfg);
      if (!doc) { io.err('no run yet: run `align check` first'); return 1; }
      const results = await submitRun(doc, { kbUrl, dryRun: !!a['dry-run'] });
      const tally = {};
      for (const r of results) tally[r.result] = (tally[r.result] ?? 0) + 1;
      io.out(`run ${doc.run.id} → ${kbUrl}: ${Object.entries(tally).map(([k, v]) => `${v} ${k}`).join(', ')}`);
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
