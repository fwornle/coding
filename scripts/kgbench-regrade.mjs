#!/usr/bin/env node
/**
 * Re-apply the CURRENT graders to a finished run's stored answers.
 *
 *   kgbench-regrade.mjs --run coding-v1-r6            # rewrite in place, keeping a backup
 *   kgbench-regrade.mjs --run coding-v1-r6 --dry-run  # report what would change
 *
 * WHY THIS EXISTS
 *
 * Cells are graded inline as they finish, against the grader that was loaded when the
 * runner started. Node caches that module for the life of the process, so a grader fixed
 * mid-run does not apply to the cells already recorded — and re-running the matrix to
 * pick up a scoring fix would cost hours and change the measurement, not just the score.
 *
 * The runner stores FULL answers precisely so grading can be redone offline. That is the
 * whole point of keeping them: a scoring defect should cost one pass over a file, not a
 * re-run. This has been needed twice now (four false hallucination flags in r5, and a
 * fifth in r6), which is why it is a script rather than an ad-hoc snippet each time.
 *
 * WHAT IT WILL NOT DO BY DEFAULT
 *
 * It never touches the judge fields and never re-invokes the judge — those are separate
 * evidence, and silently regenerating them would destroy the checklist-vs-judge
 * disagreement signal the report depends on. It only recomputes what gradeQuestion
 * derives from the stored answer.
 *
 * `--rejudge` is the deliberate exception, and it is opt-in for that reason. It re-runs
 * the JUDGE over the stored answers without re-running any cell. That is worth having
 * because a judge defect is a grading defect: the judge prompt used to present optional
 * (`must: false`) checklist facts under a "REQUIRED FACTS" heading, so it marked answers
 * down for omitting a bonus and manufactured a steady disagreement on all seven
 * questions that carry one. Re-running 168 agent cells to fix a prompt bug would change
 * the measurement in order to repair the scoring of it.
 *
 * `--judged-by <model>` narrows `--rejudge` to the rows a given judge model scored
 * (`judge_model_served`). It is how a run whose judge route drifted mid-run is made
 * uniform: re-judging every row instead would regenerate the correctly-judged scores
 * with a non-deterministic model, for nothing.
 *
 *   kgbench-regrade.mjs --run coding-v1-box1 --rejudge --judged-by claude-opus-5
 *
 * The pre-regrade file is kept beside the results, because "the scores changed after the
 * fact" is exactly the claim a reader is entitled to audit.
 */

import { readFileSync, writeFileSync, existsSync, copyFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { kgbenchDir } from '../lib/paths/index.mjs';
import { gradeQuestion } from '../lib/kgbench/graders.mjs';
import { loadQuestions, REPO_ROOT } from '../lib/kgbench/arms.mjs';
import { judgeAnswer, reconcile } from '../lib/kgbench/judge.mjs';

const argv = process.argv.slice(2);
const out = (s) => console.log(s);
const flag = (n) => argv.includes(`--${n}`);
const opt = (n, d) => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d; };
const die = (m) => { console.error(`kgbench-regrade: ${m}`); process.exit(2); };

const runId = opt('run', null);
if (!runId) die('--run <runId> is required');
const repoRoot = opt('repo', REPO_ROOT);
const runDir = path.join(kgbenchDir(), 'runs', runId);
const resultsFile = path.join(runDir, 'results.jsonl');
if (!existsSync(resultsFile)) die(`no results at ${resultsFile}`);

const meta = JSON.parse(readFileSync(path.join(runDir, 'run.json'), 'utf8'));
const { questions } = loadQuestions(meta.set, repoRoot);
const byId = Object.fromEntries(questions.map((q) => [q.id, q]));

const only = opt('only', null)?.split(',').map((x) => x.trim());
const judgedBy = opt('judged-by', null);
if (judgedBy && !flag('rejudge')) die('--judged-by selects rows to re-judge: it needs --rejudge');
const rows = readFileSync(resultsFile, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));

/**
 * Refuse to re-score an answer against a question it was never asked.
 *
 * Regrading is only sound when the PROMPT is fixed and the KEY moved: the arm's answer is
 * evidence about the question it saw. When the prompt itself was rewritten, the stored
 * answer is a response to different words, and scoring it with today's checklist is not a
 * correction — it is a category error that looks exactly like a correction, because it
 * produces plausible numbers on real data.
 *
 * This is not hypothetical either. `coding-v1-r5` predates `c31d07b02`, which rewrote A3
 * and A4 outright; 64 of the 78 rows a blind regrade wanted to touch there were A3, A4 and
 * B1 — questions whose text had changed underneath them. Only 14 were genuine key fixes.
 * A one-line `--run` would have quietly rewritten a third of that run's scores.
 *
 * The prompt as executed is reconstructed from `run.json`'s `commit`. A run with no commit,
 * or a set file that did not exist at that commit, cannot be checked — those are reported
 * and skipped rather than assumed safe, because "cannot verify" is not "verified".
 */
const promptDrift = new Map();
if (!flag('ignore-prompt-drift')) {
  const setPath = `config/kgbench/questions/${meta.set}.json`;
  let past = null;
  if (meta.commit) {
    try {
      const raw = execFileSync('git', ['show', `${meta.commit}:${setPath}`],
        { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
      const parsed = JSON.parse(raw);
      past = Object.fromEntries((parsed.questions ?? parsed).map((q) => [q.id, q]));
    } catch { past = null; }
  }
  if (!past) {
    promptDrift.set('*', meta.commit
      ? `${setPath} is unreadable at ${meta.commit} — the questions as executed cannot be recovered`
      : 'run.json records no commit — the questions as executed cannot be recovered');
  } else {
    for (const [id, q] of Object.entries(byId)) {
      const then = past[id];
      if (!then) promptDrift.set(id, 'question did not exist at run time');
      else if (then.prompt !== q.prompt) promptDrift.set(id, 'prompt was rewritten after this run');
    }
  }
}
const unverifiable = promptDrift.has('*');
const inScope = (r) => (!only || only.includes(r.id))
  && !promptDrift.has(r.id) && !unverifiable;

if (promptDrift.size) {
  out('kgbench-regrade: HOLDING BACK cells whose question is not the one that was asked —');
  for (const [id, why] of promptDrift) {
    const n = rows.filter((r) => (id === '*' || r.id === id) && (!only || only.includes(r.id))).length;
    out(`    ${id === '*' ? 'ENTIRE RUN' : id.padEnd(4)}  ${String(n).padStart(3)} row(s)  ${why}`);
  }
  out('    Their stored scores are left exactly as they are. Pass --ignore-prompt-drift to');
  out('    override, and say so wherever the numbers are published.');
}

const changes = [];
let agreementsChanged = 0;
const regraded = rows.map((r) => {
  // Only `ok` rows carry an answer worth grading. A timeout has no answer, and inventing
  // a score for it would convert a failure into a measurement.
  if (r.outcome !== 'ok' || !byId[r.id] || !inScope(r)) return r;

  const g = gradeQuestion(byId[r.id], r.answer);
  const next = {
    ...r,
    score: g.contaminated ? null : g.score,
    grade_detail: g.detail,
    hallucinated: !!g.hallucinated,
    grade_missing: g.missing ?? null,
    contamination_weak: g.contamination_weak ?? undefined,
    ...(g.contaminated
      ? { contaminated: true, contamination_signals: g.contamination_signals, score_if_clean: g.score_if_clean }
      : { contaminated: undefined, contamination_signals: undefined, score_if_clean: undefined }),
  };
  // An llm-graded question has no deterministic score; the judge supplied it at run time
  // and must not be overwritten with null here.
  if (g.judgeOnly) next.score = r.score;

  // The agreement compares the checklist score with the judge's, so it is stale the moment
  // the checklist score moves. Left alone, a key fix that settles a disagreement still shows
  // it in the report's disagreement table, which reads this field and not the two scores.
  if (r.judge_score != null && next.score != null) {
    next.judge_agreement = reconcile(next.score, r.judge_score);
    if (JSON.stringify(next.judge_agreement) !== JSON.stringify(r.judge_agreement ?? null)) agreementsChanged += 1;
  }

  if (next.score !== r.score || !!next.hallucinated !== !!r.hallucinated || !!next.contaminated !== !!r.contaminated) {
    changes.push({
      arm: r.arm, id: r.id, rep: r.rep,
      score: [r.score ?? null, next.score ?? null],
      hallucinated: [!!r.hallucinated, !!next.hallucinated],
      contaminated: [!!r.contaminated, !!next.contaminated],
      detail: next.grade_detail,
    });
  }
  return next;
});

for (const c of changes) {
  out(`  ${c.arm.padEnd(11)} ${c.id.padEnd(4)} rep${c.rep}  score ${String(c.score[0]).padEnd(5)} -> ${String(c.score[1]).padEnd(5)}`
    + `  halluc ${c.hallucinated[0]}->${c.hallucinated[1]}  contam ${c.contaminated[0]}->${c.contaminated[1]}`);
}
out(`kgbench-regrade: ${changes.length} of ${rows.length} row(s) change`
  + (agreementsChanged ? `; ${agreementsChanged} checklist/judge agreement(s) recomputed` : ''));

// ---- optional judge pass ---------------------------------------------------
const judgeChanges = [];
// Rows re-judged at all — written back even when the score came out the same, because the
// judge fields (which model, by which provider) changed with them.
let rejudged = 0;
let judgeServed = null;
if (flag('rejudge')) {
  const targets = regraded.filter((r) => r.outcome === 'ok' && byId[r.id] && inScope(r)
    && (!judgedBy || r.judge_model_served === judgedBy)
    && (byId[r.id].checklist?.length || byId[r.id].grader?.type === 'llm'));
  out(`kgbench-regrade: re-judging ${targets.length} row(s) — answers are NOT re-run, only re-scored`);
  let n = 0;
  for (const r of targets) {
    const q = byId[r.id];
    const j = await judgeAnswer({ question: q.prompt, answer: r.answer, checklist: q.checklist, rubric: q.grader?.rubric });
    n++;
    if (j.pending) { out(`  [${n}/${targets.length}] ${r.arm}/${r.id} rep${r.rep}: judge unavailable (${j.reason}) — leaving prior score`); continue; }
    const before = r.judge_score ?? null;
    const beforeModel = r.judge_model_served ?? null;
    r.judge_score = j.score;
    r.judge_why = j.why ?? null;
    r.judge_pending = false;
    r.judge_provider = j.served_provider ?? null;
    r.judge_model_served = j.served_model ?? null;
    r.judge_model_requested = j.requested_model ?? null;
    r.judge_served_as_requested = j.served_as_requested ?? null;
    if (r.score != null) r.judge_agreement = reconcile(r.score, j.score);
    rejudged += 1;
    if (before !== j.score) judgeChanges.push({ arm: r.arm, id: r.id, rep: r.rep, judge: [before, j.score] });
    // A re-judge that silently swaps the model changes what the scores MEAN, not just
    // their values. Surface it the first time, and again if it changes mid-pass.
    if (j.served_model && j.served_model !== judgeServed?.model) {
      judgeServed = { model: j.served_model, provider: j.served_provider };
      out(`  judge served by ${j.served_model} (${j.served_provider})`
        + (j.served_as_requested === false ? ` — NOT the requested ${j.requested_model}` : '')
        + (beforeModel && beforeModel !== j.served_model ? `; prior scores came from ${beforeModel}` : ''));
    }
    if (n % 20 === 0) out(`  [${n}/${targets.length}] ...`);
  }
  out(`kgbench-regrade: ${judgeChanges.length} judge score(s) changed`);
}

if (flag('dry-run')) { out('kgbench-regrade: --dry-run, nothing written'); process.exit(0); }
if (!changes.length && !rejudged && !agreementsChanged) { out('kgbench-regrade: nothing to write'); process.exit(0); }

const backup = path.join(runDir, 'results.pre-regrade.jsonl');
if (!existsSync(backup)) copyFileSync(resultsFile, backup);
writeFileSync(resultsFile, regraded.map((r) => JSON.stringify(r)).join('\n') + '\n');
writeFileSync(path.join(runDir, 'regrade.json'), JSON.stringify({
  runId, at: new Date().toISOString(), rows: rows.length,
  changed: changes.length, changes,
  rejudged, judgeChanged: judgeChanges.length, judgeChanges,
  ...(judgedBy ? { judgedBy } : {}),
}, null, 2) + '\n');
out(`kgbench-regrade: wrote ${resultsFile}`);
out(`kgbench-regrade: original preserved at ${backup}, change log at ${path.join(runDir, 'regrade.json')}`);
