#!/usr/bin/env node
/**
 * kb-eval — evaluation scenarios for the coding KB and the OKB (KM roadmap P4).
 *
 *   node scripts/kb-eval.mjs run coding [--ablate] [--inject] [--only a,b] [--json]
 *   node scripts/kb-eval.mjs baseline coding|okb      run with ablation, write the baseline
 *   node scripts/kb-eval.mjs gate coding|okb [--max-drop 3] [--group <id> | --batch <id>] [--no-revert]
 *                                                     run, compare with the last passing run
 *                                                     (else the baseline); on HOLD revert the
 *                                                     unit to held. Exit 0 pass, 3 hold, 2 no verdict
 *   node scripts/kb-eval.mjs build coding|okb [--max 60] [--dry-run]
 *                                                     (re)build config/kb-eval/<kb>.json
 *   node scripts/kb-eval.mjs auto                     gate finished wave-analysis runs and bulk
 *                                                     accepts (> 50), weekly both sets — what the
 *                                                     health coordinator runs every 15 min
 *   node scripts/kb-eval.mjs report                   latest run and baseline per KB
 *
 * Sets: config/kb-eval/<kb>.json. Baselines: config/kb-eval/baselines/<kb>.json
 * (committed). Runs and gate verdicts: evalDir('kb-eval')/runs (this machine only).
 */

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { evalDir } from '../lib/paths/index.mjs';

import { createKbAccess } from '../lib/kb/access.mjs';
import { listEntities } from '../lib/kb-gaps/sources.mjs';
import { runSet, compareRuns, evaluateScenario, DEFAULT_MAX_DROP } from '../lib/kb-eval/evaluate.mjs';
import { pendingUnits, weeklyDue } from '../lib/kb-eval/schedule.mjs';
import {
  fromKbAb, draft, checkDraft, grepAnswerable, okbCases, okbDraftInput, okbRunCases, okbRunDraftInput, factsIn,
} from '../lib/kb-eval/build.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SET_DIR = path.join(REPO, 'config', 'kb-eval');
const EVAL_DIR = evalDir('kb-eval');
const BASELINES = path.join(REPO, 'config', 'kb-eval', 'baselines');
const KBS = ['coding', 'okb'];

const argv = process.argv.slice(2);
const has = (f) => argv.includes(f);
const val = (f) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : undefined; };
const out = (s) => process.stdout.write(`${s}\n`);
const err = (s) => process.stderr.write(`${s}\n`);
const VALUE_FLAGS = new Set(['--only', '--max', '--max-drop', '--group', '--batch']);
const [cmd, kbArg] = argv.filter((a, i) => !a.startsWith('-') && !VALUE_FLAGS.has(argv[i - 1]));

const setFile = (kb) => path.join(SET_DIR, `${kb}.json`);
const baselineFile = (kb) => path.join(BASELINES, `${kb}.json`);
const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
const writeJson = (f, o) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, `${JSON.stringify(o, null, 2)}\n`); };

/** Access for evaluation: the coding repo's scope, the OKB always on (the OKB set needs it). */
const evalAccess = () => createKbAccess({ cwd: REPO, env: { ...process.env, CODING_KB_OKB: 'on' }, agent: 'kb-eval' });

function needKb() {
  if (!KBS.includes(kbArg)) { err(`usage: kb-eval.mjs ${cmd} coding|okb`); process.exit(2); }
  return kbArg;
}

function loadSet(kb) {
  const set = readJson(setFile(kb));
  if (!set?.scenarios?.length) { err(`no scenarios in ${path.relative(REPO, setFile(kb))} — run: kb-eval.mjs build ${kb}`); process.exit(2); }
  return set;
}

function line(r) {
  if (r.error) return `  ✖ ${r.id}  ${r.error}`;
  const mark = r.pass ? '✔' : '✗';
  const disc = r.discriminates === undefined ? '' : r.discriminates ? '  discriminates' : r.pass ? '  (passes without targets)' : '';
  return `  ${mark} ${r.id}  ${r.score}${r.missing?.length ? ` missing ${r.missing.join(',')}` : ''}${disc}`;
}

function printSummary(run) {
  const s = run.summary;
  const pct = (x) => (x == null ? '-' : `${Math.round(x * 1000) / 10}%`);
  out(`${run.kb}: ${s.scenarios} scenarios, pass ${pct(s.passRate)} (pack ${pct(s.packPassRate)}), target retrieved ${pct(s.targetRetrievedRate)}, cites valid ${pct(s.citationValidity)}, ~${s.meanTokens} tokens/pack${s.errors ? `, ${s.errors} errors` : ''}`);
  if (s.discriminationRate != null) out(`  discrimination ${pct(s.discriminationRate)} of all, ${pct(s.discriminationOfPassing)} of passing`);
  if (s.injectPassRate != null) out(`  injection: pass ${pct(s.injectPassRate)}, ~${s.injectMeanTokens} tokens`);
}

async function run(kb, { ablate, inject, quiet = false } = {}) {
  const set = loadSet(kb);
  const only = val('--only')?.split(',').map((s) => s.trim()).filter(Boolean) ?? null;
  const report = await runSet(set, {
    access: evalAccess(), ablate, inject, only,
    onResult: (r) => { if (!quiet && !has('--json')) out(line(r)); },
  });
  const file = path.join(EVAL_DIR, 'runs', `${kb}-${report.at.replace(/[:.]/g, '-')}.json`);
  writeJson(file, report);
  return { report, file };
}

async function cmdBuild(kb) {
  const max = Number(val('--max') || 60);
  const dry = has('--dry-run');
  const access = evalAccess();
  const scenarios = [];
  const rejected = [];
  // Selection: a scenario joins the set only if it DISCRIMINATES (passes with
  // its targets, fails without them). One that fails can never flip down, one
  // that passes without its targets cannot see them change — neither can
  // detect a regression. The raw rates are kept in `selection`: how much of
  // what the KB holds it holds once, and how much retrieval finds.
  const selection = { drafted: 0, grepAnswerable: 0, failing: 0, redundant: 0, kept: 0 };
  const keep = async (sc, repo) => {
    selection.drafted++;
    const g = repo ? grepAnswerable(sc, { repo }) : null;
    if (g) { selection.grepAnswerable++; rejected.push({ id: sc.id, why: `one grep answers it: "${g.token}" → ${g.file}` }); return; }
    const r = await evaluateScenario({ kb, ...sc }, { access, ablate: true });
    if (r.error) { rejected.push({ id: sc.id, why: r.error }); return; }
    if (!r.pass) { selection.failing++; rejected.push({ id: sc.id, why: `fails with the KB (missing ${r.missing.join(', ')})` }); return; }
    if (!r.discriminates) { selection.redundant++; rejected.push({ id: sc.id, why: 'passes without its targets (the facts are elsewhere too)' }); return; }
    selection.kept++;
    scenarios.push(sc);
    out(`  + ${sc.id}: ${sc.question.slice(0, 110)}`);
  };

  if (kb === 'coding') {
    const getEntity = async (id) => { try { const g = await access.get({ id, kb: 'coding', relations: false }); return { ...g, id: g.id }; } catch { return null; } };
    const seed = await fromKbAb({ dir: path.join(evalDir('kb-ab-sampler'), 'facts'), specDir: path.join(REPO, 'config', 'kb-ab-sampler', 'specs'), getEntity });
    rejected.push(...seed.skipped);
    for (const sc of seed.scenarios) await keep(sc, REPO);
    out(`kb-ab seed: ${scenarios.length} kept`);

    const all = await listEntities().catch(() => listEntities());
    const used = new Set(scenarios.flatMap((s) => s.targets));
    const ratio = (e) => e.metadata?.codeVerification?.verificationRatio;
    const pool = all.filter((e) => e.entityType === 'Insight'
      && String(e.metadata?.project ?? '').toLowerCase() === 'coding'
      && !e.metadata?.archivedAt && !e.metadata?.rolledUpInto && !e.metadata?.supersededBy
      && (e.description ?? '').length >= 1000
      && (ratio(e) === undefined || ratio(e) >= 0.8)
      && !used.has(e.id));
    // Spread over topics: one insight per topic, most recently updated first.
    const byTopic = new Map();
    for (const e of pool.sort((a, b) => String(b.metadata?.last_updated ?? '').localeCompare(String(a.metadata?.last_updated ?? '')))) {
      const t = e.metadata?.topic ?? e.id;
      if (!byTopic.has(t)) byTopic.set(t, e);
    }
    const cands = [...byTopic.values()];
    out(`drafting from ${cands.length} candidate insights (one per topic)`);
    for (const e of cands) {
      if (scenarios.length >= max) break;
      const answer = `${e.name}\n${e.description}`;
      let d;
      try { d = await draft({ answer, kind: 'coding' }); } catch (x) { rejected.push({ id: e.id, why: x.message }); continue; }
      const id = `ins-${e.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 48)}`;
      const c = checkDraft(d, { answer, id });
      if (c.reject) { rejected.push({ id, why: c.reject }); continue; }
      await keep({ ...c.scenario, targets: [e.id], tags: ['drafted', 'Insight'], source: { kind: 'insight', ref: e.id, entity: e.name } }, REPO);
    }
  } else {
    const [ents, rels] = await Promise.all([
      fetch(`${access.base.okb}/api/v1/entities?limit=100000`, { signal: AbortSignal.timeout(120000) }).then((r) => r.json()),
      fetch(`${access.base.okb}/api/v1/relations?limit=100000`, { signal: AbortSignal.timeout(120000) }).then((r) => r.json()),
    ]);
    const cases = okbCases(ents.data ?? ents, rels.data ?? rels);
    out(`${cases.length} incidents with a root cause and a fix`);
    const okmRepo = path.join(process.env.HOME, 'Agentic', '_work', 'rapid-automations');
    for (const c of cases) {
      if (scenarios.length >= max) break;
      const input = okbDraftInput(c);
      let d;
      try { d = await draft(input); } catch (x) { rejected.push({ id: c.incident.id, why: x.message }); continue; }
      const id = `okb-${c.incident.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 48)}`;
      const ck = checkDraft(d, { answer: input.answer, id });
      if (ck.reject) { rejected.push({ id, why: ck.reject }); continue; }
      const holders = [c.incident, ...c.symptoms].filter((e) => ck.scenario.checklist.some((f) => factsIn([f], `${e.name}\n${e.description ?? ''}`)));
      await keep({
        ...ck.scenario,
        targets: [...new Set([...c.causes, ...c.fixes, ...holders].map((e) => e.id))],
        tags: ['incident', ...new Set(c.fixes.map((e) => e.entityType))],
        source: { kind: 'okb-incident', ref: c.incident.id, entity: c.incident.name },
      }, fs.existsSync(okmRepo) ? okmRepo : null);
    }
    const runs = okbRunCases(ents.data ?? ents);
    out(`${runs.length} distinct RCA-run incidents`);
    for (const inc of runs) {
      if (scenarios.length >= max) break;
      const input = okbRunDraftInput(inc);
      let d;
      try { d = await draft(input); } catch (x) { rejected.push({ id: inc.id, why: x.message }); continue; }
      const id = `rca-${String(inc.metadata.rcaRunKey).toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 24)}-${inc.id.slice(0, 8)}`;
      const ck = checkDraft(d, { answer: input.answer, id });
      if (ck.reject) { rejected.push({ id, why: ck.reject }); continue; }
      await keep({
        ...ck.scenario,
        targets: [inc.id],
        tags: ['rca-run', inc.metadata.domain ?? inc.metadata.pipeline ?? 'okb'].filter(Boolean),
        source: { kind: 'okb-rca-run', ref: inc.id, entity: inc.name },
      }, fs.existsSync(okmRepo) ? okmRepo : null);
    }
  }

  out(`${scenarios.length} scenarios, ${rejected.length} rejected — selection ${JSON.stringify(selection)}`);
  for (const r of rejected) out(`  - ${r.id}: ${r.why}`);
  if (dry) return;
  const prev = readJson(setFile(kb));
  writeJson(setFile(kb), {
    version: (prev?.version ?? 0) + 1,
    kb,
    _comment: `Built by scripts/kb-eval.mjs build ${kb} (lib/kb-eval/build.mjs). Every fact matches its target's text; scenarios one grep of a question token answers are rejected, and only scenarios that discriminate (pass with their targets, fail without) are kept — \`selection\` counts the rest. Edit freely; rebuild overwrites.`,
    builtAt: new Date().toISOString(),
    selection,
    scenarios,
  });
  out(`wrote ${path.relative(REPO, setFile(kb))}`);
}

/**
 * The gate. Compares with the last run that passed (the state before this
 * unit, as near as a post-hoc run gets), else the committed baseline. With
 * --group <groupId> or --batch <bulk accept id> a HOLD reverts that unit to
 * held (km-core undo), the flipped scenarios in the note; --no-revert only
 * reports. Both KBs revert through their own km-core undo (OKM since P6,
 * km-core 0.2).
 */
async function gate(kb, { group = null, batch = null, noRevert = false, maxDrop = DEFAULT_MAX_DROP, print = true } = {}) {
  const lastFile = path.join(EVAL_DIR, 'last', `${kb}.json`);
  const reference = readJson(lastFile) ?? readJson(baselineFile(kb));
  const { report, file } = await run(kb, { ablate: false, quiet: true });
  const verdict = compareRuns(reference, report, { maxDrop });
  const blind = verdict.hold && verdict.reason.startsWith('no verdict');
  const rec = {
    kb, at: report.at, unit: group ? { groupId: group } : batch ? { batch } : null,
    run: path.relative(REPO, file), referenceAt: reference?.at ?? null, ...verdict, summary: report.summary,
  };
  if (!verdict.hold) writeJson(lastFile, report);
  if (verdict.hold && !blind && (group || batch) && !noRevert) {
    const note = `kb-eval gate: ${verdict.reason}. Now failing: ${verdict.flippedDown.join(', ') || '-'}`.slice(0, 2000);
    try {
      const res = await fetch(`${evalAccess().base[kb]}/api/v1/changesets/revert-group`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...(group ? { groupId: group } : { batch }), hold: true, by: 'kb-eval-gate', note }),
        signal: AbortSignal.timeout(300000),
      });
      const j = await res.json();
      rec.revert = j.data ?? { error: j.error };
    } catch (x) {
      rec.revert = { error: x.message };
    }
  }
  writeJson(path.join(EVAL_DIR, 'gate', `${kb}-${report.at.replace(/[:.]/g, '-')}.json`), rec);
  if (!print) { /* auto: the caller logs */ } else if (has('--json')) out(JSON.stringify(rec, null, 2));
  else {
    printSummary(report);
    out(`${verdict.hold ? 'HOLD' : 'PASS'}: ${verdict.reason}${reference ? ` (vs ${reference.at})` : ''}`);
    if (verdict.flippedDown.length) out(`  now failing: ${verdict.flippedDown.join(', ')}`);
    if (verdict.flippedUp.length) out(`  now passing: ${verdict.flippedUp.join(', ')}`);
    if (rec.revert) out(`  revert: ${rec.revert.error ?? `${rec.revert.reverted?.length ?? 0} changeset(s) back to held${rec.revert.failed ? `, stopped at ${rec.revert.failed.id}: ${rec.revert.failed.error}` : ''}${rec.revert.skipped?.length ? `, ${rec.revert.skipped.length} not revertible (applied before undo)` : ''}`}`);
  }
  return { rec, code: blind ? 2 : verdict.hold ? 3 : 0 };
}

async function cmdGate(kb) {
  const { code } = await gate(kb, {
    group: val('--group') ?? null,
    batch: val('--batch') ?? null,
    noRevert: has('--no-revert'),
    maxDrop: Number(val('--max-drop') ?? DEFAULT_MAX_DROP),
  });
  process.exit(code);
}

/**
 * What the health coordinator runs every 15 minutes: gate each wave-analysis
 * run and large bulk accept once it has gone quiet (lib/kb-eval/schedule.mjs),
 * and both sets weekly. State in evalDir('kb-eval')/state.json. The first call
 * only records `since`: runs from before the gate existed are not judged.
 */
async function cmdAuto() {
  const stateFile = path.join(EVAL_DIR, 'state.json');
  const state = readJson(stateFile) ?? {};
  const stamp = () => new Date().toISOString();
  if (!state.since) {
    state.since = stamp();
    writeJson(stateFile, state);
    out(`${state.since} gate armed: units from now on are judged`);
  }
  state.gated ??= {};
  const base = evalAccess().base.coding;
  const list = async (q) => {
    const r = await fetch(`${base}/api/v1/changesets?${q}`, { signal: AbortSignal.timeout(120000) });
    const j = await r.json();
    if (!r.ok || j.success === false) throw new Error(`changesets ${q}: HTTP ${r.status}`);
    return j.data ?? [];
  };
  const changesets = [
    ...await list('source=wave-analysis&status=applied,accepted&limit=5000'),
    ...await list('status=accepted&limit=5000'),
  ];
  // OKB units (P6): RCA imports and bulk accepts, judged from the moment
  // OKB gating was armed (its own `since`), reverted through OKM's undo.
  // OKM down is a line in the log, not a failure of the coding half.
  let okbUnits = [];
  if (!state.sinceOkb) {
    state.sinceOkb = stamp();
    writeJson(stateFile, state);
    out(`${state.sinceOkb} OKB gate armed`);
  }
  try {
    const okbList = async (q) => {
      const r = await fetch(`${evalAccess().base.okb}/api/v1/changesets?${q}`, { signal: AbortSignal.timeout(120000) });
      const j = await r.json();
      if (!r.ok || j.success === false) throw new Error(`OKB changesets ${q}: HTTP ${r.status}`);
      return j.data ?? [];
    };
    const okbChangesets = [...await okbList('source=rca&status=applied,accepted&limit=5000'), ...await okbList('status=accepted&limit=5000')];
    okbUnits = pendingUnits(okbChangesets, { ...state, since: state.sinceOkb }, { groupSources: ['rca'], keyPrefix: 'okb:' });
  } catch (x) {
    out(`${stamp()} OKB units skipped: ${x.message}`);
  }
  const units = [
    ...pendingUnits(changesets, state).map((u) => ({ ...u, kb: 'coding' })),
    ...okbUnits.map((u) => ({ ...u, kb: 'okb' })),
  ];
  for (const u of units) {
    const { rec, code } = await gate(u.kb, { [u.kind]: u.id, print: false });
    state.gated[u.key] = { at: rec.at, size: u.size, verdict: code === 0 ? 'pass' : code === 3 ? 'hold' : 'no-verdict', drop: rec.drop, flippedDown: rec.flippedDown, reverted: rec.revert?.reverted?.length ?? 0 };
    writeJson(stateFile, state);
    out(`${stamp()} ${u.key} (${u.size} changesets): ${code === 0 ? 'PASS' : 'HOLD'} — ${rec.reason}${rec.revert ? `; reverted ${rec.revert.reverted?.length ?? 0} to held${rec.revert.error ? ` (${rec.revert.error})` : ''}` : ''}`);
  }
  if (weeklyDue(state)) {
    for (const kb of KBS) {
      const { rec } = await gate(kb, { print: false });
      out(`${stamp()} weekly ${kb}: pass ${rec.summary.passRate} — ${rec.hold ? 'HOLD' : 'PASS'}: ${rec.reason}`);
    }
    state.weeklyAt = stamp();
    writeJson(stateFile, state);
  }
}

function cmdReport() {
  for (const kb of KBS) {
    const b = readJson(baselineFile(kb));
    const runs = (() => { try { return fs.readdirSync(path.join(EVAL_DIR, 'runs')).filter((f) => f.startsWith(`${kb}-`)).sort(); } catch { return []; } })();
    const last = runs.length ? readJson(path.join(EVAL_DIR, 'runs', runs.at(-1))) : null;
    out(`== ${kb}`);
    if (b) { out(`baseline ${b.at}`); printSummary(b); } else out('no baseline');
    if (last && last.at !== b?.at) { out(`latest run ${last.at}`); printSummary(last); }
  }
}

if (!cmd || has('-h') || has('--help')) {
  out('usage: kb-eval.mjs run|baseline|gate|build <coding|okb> [options] | auto | report');
  process.exit(cmd ? 0 : 2);
}

if (cmd === 'report') cmdReport();
else if (cmd === 'build') await cmdBuild(needKb());
else if (cmd === 'gate') await cmdGate(needKb());
else if (cmd === 'auto') await cmdAuto();
else if (cmd === 'run' || cmd === 'baseline') {
  const kb = needKb();
  const isBaseline = cmd === 'baseline';
  const { report, file } = await run(kb, { ablate: isBaseline || has('--ablate'), inject: has('--inject') || (isBaseline && kb === 'coding') });
  if (isBaseline) {
    writeJson(baselineFile(kb), report);
    // A new baseline is the gate's reference again, not some earlier passing run.
    writeJson(path.join(EVAL_DIR, 'last', `${kb}.json`), report);
  }
  if (has('--json')) out(JSON.stringify(report, null, 2));
  else {
    printSummary(report);
    out(`report: ${path.relative(REPO, file)}${isBaseline ? `\nbaseline: ${path.relative(REPO, baselineFile(kb))}` : ''}`);
  }
} else {
  err(`unknown command: ${cmd}`);
  process.exit(2);
}
