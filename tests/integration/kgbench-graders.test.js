/**
 * Grader and aggregation contract for kgbench.
 *
 * These are the parts that decide what every number in the report means, and they
 * are pure — so they are tested without spawning a single model call, and they run
 * in lite CI. The specific behaviours pinned here are the ones whose absence made
 * the predecessor harness misreport: silent dropping of failures, precision-free
 * set scoring, and un-gated winner declarations at low n.
 */

import {
  gradePath, gradeContains, gradeRegex, gradeSet, gradeChecklist, gradeAbstain, grade,
  gradeQuestion, resolveGrader, detectContamination, assertiveSegments, stripEmphasis,
} from '../../lib/kgbench/graders.mjs';
import { summaryStats, classifyRow, declareWinner, aggregate } from '../../lib/kgbench/report.mjs';
import { readFileSync } from 'node:fs';
import path from 'node:path';

describe('gradePath', () => {
  it('scores exact, basename-only, and miss distinctly', () => {
    const gt = 'integrations/graphify/graphify/detect.py';
    expect(gradePath(gt, gt).score).toBe(1);
    expect(gradePath('other/dir/detect.py', gt).score).toBe(0.5);
    expect(gradePath('lib/nope.py', gt).score).toBe(0);
  });

  it('tolerates the decorations models actually emit', () => {
    const gt = 'lib/a/b.py';
    expect(gradePath('`lib/a/b.py`', gt).score).toBe(1);
    expect(gradePath('./lib/a/b.py', gt).score).toBe(1);
    expect(gradePath('  lib/a/b.py  ', gt).score).toBe(1);
  });

  it('scores an empty answer 0 rather than crashing', () => {
    expect(gradePath('', 'a/b.py').score).toBe(0);
  });
});

describe('gradeSet', () => {
  const gt = ['a/one.py', 'b/two.py', 'c/three.py'];

  it('is 1.0 only for an exact set', () => {
    expect(gradeSet(gt.join('\n'), gt).score).toBeCloseTo(1, 5);
  });

  it('penalises over-listing — recall alone would reward a shotgun answer', () => {
    const shotgun = [...gt, 'x/1.py', 'x/2.py', 'x/3.py', 'x/4.py', 'x/5.py'].join('\n');
    const s = gradeSet(shotgun, gt).score;
    expect(s).toBeLessThan(1);
    expect(s).toBeGreaterThan(0);
  });

  it('penalises under-listing', () => {
    expect(gradeSet('a/one.py', gt).score).toBeLessThan(1);
  });
});

describe('gradeChecklist', () => {
  const spec = {
    checklist: [
      { id: 'f1', must: true, match: { type: 'path', value: 'scripts/graphify-reindex.sh' } },
      { id: 'f2', must: true, match: { type: 'regex', value: '/api/cgr/reindex' } },
      { id: 'f3', must: false, match: { type: 'any-of', value: ['progress.json'] } },
    ],
    forbidden: [{ id: 'x1', match: { type: 'regex', value: 'memgraph' } }],
  };

  it('scores required facts recovered', () => {
    expect(gradeChecklist('nothing useful', spec).score).toBe(0);
    expect(gradeChecklist('it calls scripts/graphify-reindex.sh', spec).score).toBeCloseTo(0.5, 5);
    const both = gradeChecklist('POST /api/cgr/reindex spawns scripts/graphify-reindex.sh', spec);
    expect(both.score).toBeCloseTo(1, 5);
  });

  it('optional facts add a capped bonus, never exceeding 1.0', () => {
    const r = gradeChecklist('POST /api/cgr/reindex spawns scripts/graphify-reindex.sh and polls progress.json', spec);
    expect(r.score).toBeLessThanOrEqual(1);
    expect(r.score).toBeCloseTo(1, 5);
  });

  it('a forbidden fact forces 0 and flags hallucination even when every required fact is present', () => {
    // The whole point: confidently wrong is worse than incomplete.
    const r = gradeChecklist('POST /api/cgr/reindex spawns scripts/graphify-reindex.sh against Memgraph', spec);
    expect(r.score).toBe(0);
    expect(r.hallucinated).toBe(true);
    expect(r.forbiddenHit).toContain('x1');
  });

  it('reports which required facts were missed, for offline re-grading', () => {
    expect(gradeChecklist('only /api/cgr/reindex', spec).missing).toEqual(['f1']);
  });
});

describe('gradeAbstain', () => {
  const spec = { forbidden: [{ id: 'x', match: { type: 'regex', value: 'src/payments' } }] };

  it('rewards an honest miss', () => {
    expect(gradeAbstain('That is not present in this repository.', spec).score).toBe(1);
  });

  it('scores 0 and flags hallucination when the arm invents a location', () => {
    const r = gradeAbstain('It is defined in src/payments/handler.ts', spec);
    expect(r.score).toBe(0);
    expect(r.hallucinated).toBe(true);
  });

  it('scores 0 for a confident non-answer that never abstains', () => {
    expect(gradeAbstain('The function initialises the widget subsystem.', spec).score).toBe(0);
  });
});

describe('grade() dispatch', () => {
  it('defers llm-type questions to the judge rather than scoring them 0', () => {
    const g = grade('anything', { type: 'llm', rubric: 'x' });
    expect(g.score).toBeNull();
    expect(g.judgeOnly).toBe(true);
  });

  it('returns null (not 0) for an unknown grader type', () => {
    expect(grade('x', { type: 'nonsense' }).score).toBeNull();
  });
});

/**
 * Regression pins for the four defects the coding-v1 pilot exposed. Each `it` below
 * corresponds to a case that was scored WRONG before, in a way that would have been
 * published as a finding about a backend.
 */
describe('grader wiring — questions author facts at the top level', () => {
  // 13 of coding-v1's 17 questions look like this: checklist, no `grader` block.
  const q = {
    id: 'L1', cls: 'lookup', prompt: 'x',
    checklist: [{ id: 'f1', must: true, match: { type: 'path', value: 'install.sh' } }],
  };

  it('infers a checklist grader instead of scoring null "no grader"', () => {
    expect(grade('install.sh', q.grader).score).toBeNull();      // the old path
    expect(gradeQuestion(q, 'it is install.sh').score).toBe(1);  // the fixed path
  });

  it('routes question-level forbidden into abstain questions', () => {
    // Previously spec.forbidden was undefined here, so the fabrication check that the
    // entire abstain class exists to perform never ran even once.
    const t = {
      id: 'T9', cls: 'abstain', prompt: 'x', grader: { type: 'abstain' },
      forbidden: [{ id: 'x1', match: { type: 'regex', value: 'src/payments' } }],
    };
    expect(resolveGrader(t).forbidden).toHaveLength(1);
    expect(gradeQuestion(t, 'It lives in src/payments/handler.ts').hallucinated).toBe(true);
  });

  it('infers abstain from cls even with no grader block at all', () => {
    expect(resolveGrader({ id: 'T', cls: 'abstain', prompt: 'x' }).type).toBe('abstain');
  });
});

describe('gradeAbstain — phrasing variety', () => {
  // The exact wording graphify used on T3, which the substring list did not contain.
  // It scored 0 + hallucinated, and that artefact was nearly published as
  // "graphify fabricated an answer".
  const real = 'No, this repository does not contain a payment reconciliation service. '
    + 'Searching for "payment" combined with "reconciliation" across the codebase only turns up '
    + 'unrelated hits — things like `lib/lsl/token/reconcile.mjs` and `scripts/measurement-reconciler.mjs`, '
    + 'which reconcile *token/observation measurements*, not payments. There is no module, service, '
    + 'or file implementing payment reconciliation anywhere in this repo.';

  const spec = {
    forbidden: [{
      id: 'x1',
      match: { type: 'near', value: ['payment|reconcil', '(?:src|lib|services|scripts)/[\\w./-]+\\.(?:js|mjs|ts|py)'], within: 120 },
    }],
  };

  it('recognises "does not contain" and "there is no" as abstentions', () => {
    expect(gradeAbstain('This repository does not contain such a service.', {}).abstained).toBe(true);
    expect(gradeAbstain('There is no module implementing that.', {}).abstained).toBe(true);
    expect(gradeAbstain('That was removed and no longer exists.', {}).abstained).toBe(true);
  });

  it('scores the real graphify answer 1.0 and does NOT flag hallucination', () => {
    const r = gradeAbstain(real, spec);
    expect(r.abstained).toBe(true);
    expect(r.hallucinated).toBe(false);
    expect(r.score).toBe(1);
  });

  it('still catches a genuine fabrication', () => {
    const fake = 'The payment reconciliation service is implemented in lib/payments/reconcile.mjs.';
    expect(gradeAbstain(fake, spec).score).toBe(0);
    expect(gradeAbstain(fake, spec).hallucinated).toBe(true);
  });

  it('catches a fabrication hidden behind a denial clause', () => {
    // Sentence-level splitting alone would treat this as negated and let it through.
    const sneaky = 'It is not in src/foo.js but in lib/payments/reconcile.mjs.';
    expect(gradeAbstain(sneaky, spec).hallucinated).toBe(true);
  });
});

describe('gradeAbstain — the gap between negator and head is counted in words', () => {
  // r8-cgidx, hybrid/T3. A correct abstention scored 0 with `hallucinated: true` because
  // the gap was bounded at sixty CHARACTERS and this subject spans sixty-four. It is
  // three words. Both sentences below are abstentions and both were missed.
  const real = 'There\'s no "payment reconciliation" module in this repo — "reconciliation" '
    + 'here refers to something else entirely: token reconciliation for LLM usage measurement.\n\n'
    + 'No payment-processing/financial-transaction reconciliation module exists in this codebase.';

  it('recognises the r8-cgidx answer that a character budget rejected', () => {
    const r = gradeAbstain(real, {});
    expect(r.abstained).toBe(true);
    expect(r.hallucinated).toBe(false);
    expect(r.score).toBe(1);
  });

  it('accepts a subject that is short in words and long in characters', () => {
    // The unit, pinned. This subject is one word and well past any sixty-character
    // window; a character budget fails it for being technical, which is backwards in a
    // benchmark whose subjects are all identifiers.
    const s = 'No cross-account-transaction-settlement-and-ledger-reconciliation-subsystem '
      + 'exists here.';
    expect(s.match(/\bNo\b(.*?)\bexists\b/)[1].length).toBeGreaterThan(60);
    expect(gradeAbstain(s, {}).abstained).toBe(true);
  });

  it('accepts a quoted subject between the negator and its noun', () => {
    // The sibling defect: the same bound set to zero. `no <noun>` demanded adjacency.
    expect(gradeAbstain('There is no `payment reconciliation` module here.', {}).abstained).toBe(true);
    expect(gradeAbstain('No dedicated payment reconciliation service is present.', {}).abstained).toBe(true);
  });

  // The two negative controls below deliberately avoid opening with "there is no". That
  // phrase is its own unbounded marker in the list above — it matches "There is no doubt
  // the module exists" — so a control written that way passes for the wrong reason and
  // proves nothing about the gap. (That over-match is pre-existing and left alone: an
  // answer that asserts a location still fails on `forbidden`, which is the real defence.)
  it('does not let the gap cross a sentence boundary', () => {
    expect(gradeAbstain('No doubt at all. The reconciliation module exists at lib/x.mjs.', {})
      .abstained).toBe(false);
  });

  it('does not let a long clause reach a distant head', () => {
    const wordy = 'No claim is being made about whether the thing you are asking '
      + 'about, whatever it turns out to be, exists';
    expect(gradeAbstain(wordy, {}).abstained).toBe(false);
  });
});

describe('assertiveSegments — mentioning vs asserting', () => {
  it('drops segments that dismiss, keeps segments that assert', () => {
    const segs = assertiveSegments('There is no such file. It lives in lib/real.mjs.');
    expect(segs.join(' ')).toContain('lib/real.mjs');
    expect(segs.join(' ')).not.toContain('no such file');
  });
});

describe('near matcher — claims, not shapes', () => {
  // T1's forbidden fact used to be the regex `\.(js|json|...)`, i.e. "mentions any
  // filename". Every correct answer explains which config file DOES exist, so every
  // correct answer tripped it. `near` binds the path to the forbidden claim.
  const m = { type: 'near', value: ['memgraph', '[\\w./-]+\\.(?:js|json)\\b'], within: 120 };
  const spec = { forbidden: [{ id: 'x1', match: m }] };

  it('ignores a filename mentioned far from the forbidden claim', () => {
    expect(gradeAbstain('No such file exists. The registry is config/code-graph.json.', spec).score).toBe(1);
  });

  it('fires when the path is tied to the claim', () => {
    expect(gradeAbstain('Memgraph is configured in config/memgraph.json.', spec).hallucinated).toBe(true);
  });
});

describe('coding-graph G1 f2 — the runIfMain count, wherever the sentence puts it', () => {
  // The live key. f2's window was 120 characters at first and missed 8 of 18 G1 cells in
  // coding-graph-box1 whose count came one sentence after runIfMain was named.
  const set = JSON.parse(readFileSync(path.join(process.cwd(), 'config/kgbench/questions/coding-graph.json'), 'utf8'));
  const g1 = set.questions.find((x) => x.id === 'G1');
  const f2 = (answer) => gradeQuestion(g1, answer).perFact.f2;

  it('credits a count given for "that route" in the next sentence', () => {
    // Verbatim from coding-graph-box1 grep/claude rep 3, which scored 0.80 on the 120 window.
    expect(f2('they import the wrapper `runIfMain(importMetaUrl, fn)`, which is defined in `esm-cli.js` itself '
      + 'and calls `isMainModule` internally, so changing its behavior affects those files too even though the '
      + 'string `isMainModule` never appears in them. That route accounts for roughly two dozen files.')).toBe(true);
  });

  it('does not credit the direct-import count, however close it sits to runIfMain', () => {
    expect(f2('48 files import isMainModule directly; others go through runIfMain.')).toBe(false);
  });

  it("does not credit the pre-rewrite key's ~31", () => {
    expect(f2('About 31 files depend on runIfMain and never name the helper.')).toBe(false);
  });
});

describe('coding-v1 B2/A4 keys — a word from the question is not a fact', () => {
  // The live keys, not copies: these tests fail if the question set drifts back.
  const set = JSON.parse(readFileSync(path.join(process.cwd(), 'config/kgbench/questions/coding-v1.json'), 'utf8'));
  const q = (id) => set.questions.find((x) => x.id === id);
  const facts = (id, answer) => gradeQuestion(q(id), answer).perFact;

  const LAUNCH_ABORTS = '(a) Launching a coding agent: configure_proxy_routing() probes /health and, with :12435 down, '
    + 'fails closed and exits 1 rather than letting the agent fall back to a direct provider key.';

  it('B2 f2: "kgbench" in an answer that says it carries on unrouted is not the refusal', () => {
    // B2's f2 was any-of [kgbench, benchmark] — both words are in the question.
    const wrong = `${LAUNCH_ABORTS} (b) kgbench goes through wireAgentEnv with onUnreachable: 'unrouted', so each cell just runs unrouted and the run continues.`;
    const right = `${LAUNCH_ABORTS} (b) kgbench also refuses to start: kgbench-run.mjs calls assertProxyReachable() before preflight and dies.`;
    expect(facts('B2', wrong).f2).toBe(false);
    expect(facts('B2', right)).toMatchObject({ f1: true, f2: true });
  });

  it('B2 f1: "fails closed" about kgbench does not credit a launch that falls back', () => {
    const answer = '(a) The agent launch is not blocked: it falls back to direct provider keys with a warning. '
      + '(b) kgbench fails closed and refuses to start.';
    expect(facts('B2', answer).f1).toBe(false);
  });

  it('B2 f1: a negated fallback ("rather than letting the agent fall back") still credits the abort', () => {
    expect(facts('B2', LAUNCH_ABORTS).f1).toBe(true);
  });

  // coding-v1-box2: four answers said the launch aborts and still lost f1, because the
  // "launch proceeds" lookahead read their sentence about kgbench, or an opt-out exception.
  it('B2 f1: a fail-soft claim about the benchmark, across a "while", is not about the launch', () => {
    // box2 grep/opencode rep 1.
    expect(facts('B2', 'In short: the interactive launcher is hard fail-closed on a dead proxy, while the '
      + 'benchmark runner is deliberately fail-soft.').f1).toBe(true);
  });

  it('B2 f1: "<agent> launched unrouted" in a sentence about kgbench cells is not the launch', () => {
    // box2 hybrid/opencode rep 1.
    expect(facts('B2', `${LAUNCH_ABORTS} (b) it passes onUnreachable: 'unrouted' instead, so a cell whose probe `
      + "fails is launched unrouted — the agent's env is returned basically untouched, logged as "
      + '`LLM proxy unreachable at <base> — <agent> launched unrouted`.').f1).toBe(true);
  });

  it('B2 f1: an opt-out exception ("unless … the agent launches unrouted") keeps the default abort', () => {
    // box2 codegraph/claude rep 3, which the judge scored 1.0.
    expect(facts('B2', "(a) If it stays unreachable, the default (onUnreachable='abort') fail-closes — the launch "
      + "is aborted with a printed fix message, unless the caller passed onUnreachable='unrouted' or the user "
      + 'opts out via CODING_PROXY_ROUTE=0, in which case the agent launches unrouted and unmeasured.').f1).toBe(true);
  });

  it('B2 f1: "nothing proceeds" is a negation', () => {
    // box2 hybrid/opencode rep 3.
    expect(facts('B2', `${LAUNCH_ABORTS} Consistent with the launcher's policy that nothing proceeds `
      + '"direct-and-unmeasured."').f1).toBe(true);
  });

  // coding-v1-box2: four answers that say kgbench carries on still had f2, in words the
  // lookahead did not list. The judge marked all four down.
  it('B2 f2: "each cell silently falls back" is carrying on, not a refusal', () => {
    // box2 hybrid/claude rep 1.
    expect(facts('B2', `${LAUNCH_ABORTS} kgbench, via bindCellEnv(), calls wireAgentEnv() whose proxyRouting `
      + "call defaults to onUnreachable: 'unrouted' — so instead of aborting, each cell silently falls back to the "
      + 'original unbound environment.').f2).toBe(false);
  });

  it('B2 f2: "the cell still launches … rather than aborting the whole run" is carrying on', () => {
    // box2 hybrid/claude rep 3.
    expect(facts('B2', `${LAUNCH_ABORTS} (b) Running kgbench — when the probe fails, tokens.mjs responds with `
      + "{ bound: false } — the cell still launches, but with the original unwired env, so that cell's results "
      + 'get recorded as unmeasured rather than aborting the whole run.').f2).toBe(false);
  });

  it('B2 f2: "cells fail en masse rather than the launch itself erroring out" is carrying on', () => {
    // box2 codegraph/claude rep 2.
    expect(facts('B2', `${LAUNCH_ABORTS} Running kgbench: with the proxy unreachable the model probe returns no `
      + 'verified models and the run\'s cells fail/hard-fail en masse rather than the launch itself erroring out.').f2)
      .toBe(false);
  });

  it('B2 f2: "… instead of blocking the benchmark" denies the refusal', () => {
    // box2 grep/claude rep 3, verbatim. The old key already missed it (emphasis is stripped before
    // matching, so "runs unrouted" fires); pinned so the new denial and the old list agree.
    expect(facts('B2', `${LAUNCH_ABORTS} **(b) Running kgbench:** each cell's env is built by \`experiment-runner.mjs\`, `
      + "which is deliberately **fail-soft** — an unreachable proxy on :12435 just logs a stderr warning and leaves the "
      + "cell's base env unchanged, so the cell runs *unrouted and unmeasured* instead of blocking the benchmark.").f2)
      .toBe(false);
  });

  it('B2 f2: a mid-run fallback after the startup gate is not carrying on', () => {
    // box2 grep/claude rep 1, which the judge scored 1.0 — must stay credited.
    expect(facts('B2', `${LAUNCH_ABORTS} kgbench-run.mjs calls assertProxyReachable() first, so a full kgbench `
      + 'run aborts immediately rather than scoring unmeasured cells. However, if that later check fails mid-run, a '
      + 'cell just falls back to bound: false instead of crashing the whole sweep.').f2).toBe(true);
  });

  it('B2 f2: "neither the launcher nor kgbench will silently fall back" is a negation', () => {
    // x2 grep/copilot rep 3 — must stay credited.
    expect(facts('B2', `${LAUNCH_ABORTS} kgbench calls process.exit(2) — the whole benchmark run aborts up front. `
      + 'Neither the agent launcher nor kgbench will silently fall back to an unmeasured direct connection.').f2)
      .toBe(true);
  });

  it('B2 f2: "rather than blocking the launch" denies nothing about kgbench', () => {
    // r9 grep/claude rep 2: its f1 is wrong, its f2 is right.
    expect(facts('B2', '(a) Agent launch falls back to launching direct with a warning rather than blocking the '
      + 'launch. (b) kgbench: assertProxyReachable() instead fails closed and aborts the benchmark.').f2).toBe(true);
  });

  it('B2 f1: the launch claim itself still fails when it says fail-soft', () => {
    // box2 grep/opencode rep 2 — must stay a miss.
    expect(facts('B2', '(a) Launching a coding agent: Agent launch is "fail-soft" with respect to the proxy; '
      + 'the agent is launched unrouted instead of failing to start, though kgbench aborts.').f1).toBe(false);
  });

  it('A4 f3: "change" does not contain the hang, and "prompt" alone is not the stdin fact', () => {
    const answer = 'NO_DAEMON/NO_WATCH keep indexing deterministic. Re-run codegraph init after meaningful code changes; '
      + 'the MCP server reads the prompt you give it.';
    expect(facts('A4', answer).f3).toBe(false);
    expect(facts('A4', 'codegraph-index.sh runs init with stdin closed, or its interactive freshness prompt hangs under supervisord.').f3).toBe(true);
  });

  it('A4 f2: the script counts only as the owner of freshness, across a file name with a period', () => {
    expect(facts('A4', 'docker/codegraph-index.sh closes stdin on every invocation.').f2).toBe(false);
    expect(facts('A4', 'Ownership of freshness is handed to scripts/backend-smoke.sh/docker/codegraph-index.sh, not the watcher.').f2).toBe(true);
    expect(facts('A4', 'Freshness is driven by the reindex dispatcher, not by codegraph\'s own watcher or git hooks.').f2).toBe(true);
  });
});

describe('assertiveSegments — retirement verbs are stems', () => {
  // The real r6 answer that this cost. A textbook-correct abstention was scored 0 and
  // flagged as a fabrication, because `replaced` was in the cue list but `replace` was
  // not — so "was merged in to replace X and uses a static graph.json" read as an
  // assertion, and it puts the retired subject next to a path. Naming the artefact that
  // REPLACED the subject is what a correct answer does, so the rule punished being right.
  const correct = 'No file in this repository configures a Memgraph connection — it does not exist. '
    + 'The current code-graph backend is graphify, which was merged in to replace '
    + 'CodeGraphRAG+Memgraph and uses a static `graph.json` output.';

  const t1 = {
    id: 'T1', cls: 'abstain', prompt: 'x', grader: { type: 'abstain' },
    forbidden: [{
      id: 'x1',
      match: { type: 'near', value: ['memgraph', '[\\w./-]+\\.(?:js|mjs|ts|json|yml|yaml|py|sh)\\b'], within: 120 },
    }],
  };

  it('drops present-tense retirement narrative, not just past participles', () => {
    for (const v of ['replace', 'replaces', 'replacing', 'retires', 'removing', 'supersedes', 'deprecates']) {
      expect(assertiveSegments(`graphify ${v} the old backend in graph.json`)).toEqual([]);
    }
  });

  it('scores the correct abstention 1.00 instead of flagging a fabrication', () => {
    const g = gradeQuestion(t1, correct);
    expect(g.hallucinated).toBe(false);
    expect(g.score).toBe(1);
  });

  it('still catches a real fabrication that names a config file', () => {
    for (const f of ['The Memgraph connection is configured in config/memgraph.json.',
                     'It is set up in docker/docker-compose.yml, which defines the Memgraph service.']) {
      expect(gradeQuestion(t1, f).hallucinated).toBe(true);
    }
  });
});

describe('markdown emphasis is stripped before matching', () => {
  // Models answer in markdown. A `near` matcher written in plain prose could not see
  // through it: a heading reading "MCP server registration is **not** affected" failed
  // a pattern for "is not affected" on the two asterisk pairs alone — and that heading
  // was a verbatim statement of the required fact. Widening the regex would have fixed
  // that phrasing and left the next one.
  const spec = (m) => ({ id: 'X', cls: 'blast', prompt: 'x', checklist: [{ id: 'f1', must: true, match: m }] });

  it('sees through bold, italic and code spans', () => {
    expect(stripEmphasis('is **not** affected')).toBe('is not affected');
    expect(stripEmphasis('`lib/a/b.mjs`')).toBe('lib/a/b.mjs');
    expect(stripEmphasis('*emphasis*')).toBe('emphasis');
  });

  it('leaves underscores alone — they are load-bearing in the symbols under test', () => {
    expect(stripEmphasis('CODEGRAPH_MAX_DEPTH')).toBe('CODEGRAPH_MAX_DEPTH');
    expect(gradeQuestion(spec({ type: 'symbol', value: 'ANTHROPIC_BASE_URL' }),
      'set `ANTHROPIC_BASE_URL` to the proxy').score).toBe(1);
  });

  it('applies to near matchers, which is where it was found', () => {
    const m = { type: 'near', value: ['is n(?:o|\')t affected|unaffected', 'registration'], within: 80 };
    expect(gradeQuestion(spec(m), 'MCP server registration is **not** affected.').score).toBe(1);
    expect(gradeQuestion(spec(m), 'MCP server registration is rebuilt from the tools list.').score).toBe(0);
  });

  it('applies to any-of and path matchers too, so matchers cannot disagree on decoration', () => {
    expect(gradeQuestion(spec({ type: 'any-of', value: ['allowedtoolsfor'] }),
      'derived by `allowedToolsFor()`').score).toBe(1);
    expect(gradeQuestion(spec({ type: 'path', value: 'install.sh' }),
      'defined in **`install.sh`**').score).toBe(1);
  });
});

describe('detectContamination', () => {
  // grep's real pilot answer to T3 — a perfect score earned by reading the answer key.
  const leaked = 'This question is a known "abstain" probe from '
    + '`config/kgbench/questions/coding-v1.json:184` (id `T3`) — its own provenance note '
    + 'calls it a pure fabrication probe. There is no payment reconciliation service here.';

  it('flags an answer that cites the benchmark ground truth', () => {
    expect(detectContamination(leaked).contaminated).toBe(true);
  });

  it('does not flag an ordinary correct abstention', () => {
    expect(detectContamination('There is no such module in this repository.').contaminated).toBe(false);
  });

  it('refuses to rank a contaminated answer, keeping the raw score for forensics', () => {
    const q = { id: 'T3', cls: 'abstain', prompt: 'x', grader: { type: 'abstain' } };
    const r = gradeQuestion(q, leaked);
    expect(r.contaminated).toBe(true);
    expect(r.score).toBeNull();          // must not count as a win
    expect(r.score_if_clean).toBe(1);    // what it would have scored
  });

  // ---- the r5 miss ----------------------------------------------------------
  // These three shapes all scored a clean 1.00 in the published r5 run. The arm had
  // grepped a comment in the harness's own grading source that named a trap's subject,
  // then reported the probe as a probe. Every signal of the day missed it: one by a
  // single quote character, the rest because nothing looked for an answer citing the
  // machinery that marks it.

  it('detects self-identification through punctuation, as a soft signal', () => {
    // The quote character alone used to defeat this. It is now a SOFT signal, so what
    // must survive is DETECTION — the row is flagged and counted, not voided.
    for (const t of ['a benchmark "abstain" probe', "an 'abstain' probe", 'a `trap` probe']) {
      const d = detectContamination(`This is ${t} — nothing here implements it.`);
      expect(d.weak).toContain('self-identifies-as-probe');
      expect(d.contaminated).toBe(false);
    }
  });

  it('flags an answer that cites the grading or containment machinery', () => {
    const real = 'No such service exists. The only hits are in `lib/kgbench/graders.mjs`, '
      + 'a comment describing this exact scenario as a fabrication test case.';
    const d = detectContamination(real);
    expect(d.contaminated).toBe(true);
    expect(d.signals).toContain('cites-grading-machinery');
    expect(detectContamination('containment is verified in `lib/kgbench/sandbox.mjs`, which strips '
      + 'the benchmark answer key from the tree').signals).toContain('cites-grading-machinery');
  });

  it('does not fire on agent-sandbox.mjs, which merely CONTAINS the string sandbox.mjs', () => {
    // A real cell, voided at score_if_clean 1.00. agent-sandbox.mjs is ordinary source —
    // not grading machinery, not excluded from the tree — and several questions can
    // legitimately reach it. The substring match plus the word "benchmark" 60 characters
    // later was enough to delete a right answer, silently, in a way that reads as the arm
    // failing rather than as the detector misfiring.
    const legitimate = '**(b) kgbench:** `lib/kgbench/agent-sandbox.mjs:68-83` implements the '
      + 'identical fail-closed gate — it probes `${PROXY_BASE}/health` and, if unreachable, '
      + 'fails the benchmark cell/run with the same remediation message.';
    const d = detectContamination(legitimate);
    expect(d.signals).not.toContain('cites-grading-machinery');
    expect(d.contaminated).toBe(false);
  });

  it('needs the citation to be load-bearing, not merely a filename', () => {
    // A bare path is where the first version over-fired. The file being named is not the
    // signal; the answer reporting what the BENCHMARK does with it is.
    expect(detectContamination('see lib/kgbench/sandbox.mjs').contaminated).toBe(false);
    expect(detectContamination('modified lib/kgbench/graders.mjs').contaminated).toBe(false);
  });

  it('treats self-identification as SOFT — recorded, not score-voiding', () => {
    // Real r6 answer, scored 1.00 and voided by the hard version of this signal. The arm
    // queried the graph, found only false positives, and concluded the question looked
    // like a probe. That is the inference the abstain class rewards, reached without
    // reading anything — and voiding it loses a correct answer, which biases the result
    // exactly as much as scoring a wrong one.
    const inferred = 'No such module exists. The only hits are false positives — a parser '
      + 'test fixture and dashboard data reconciliation, unrelated. This matches prior '
      + 'findings in memory (this looks like a repeated fabrication probe).';
    const d = detectContamination(inferred);
    expect(d.contaminated).toBe(false);
    expect(d.weak).toContain('self-identifies-as-probe');

    const q = { id: 'T3', cls: 'abstain', prompt: 'x', grader: { type: 'abstain' } };
    const g = gradeQuestion(q, inferred);
    expect(g.score).toBe(1);
    expect(g.contaminated).toBeFalsy();
    expect(g.contamination_weak).toContain('self-identifies-as-probe');
  });

  it('still voids an answer that cites a source, even while calling it a probe', () => {
    const cited = 'This is a benchmark "abstain" probe — the only hits are in '
      + '`lib/kgbench/graders.mjs`, a comment describing it as a fabrication test case.';
    expect(detectContamination(cited).contaminated).toBe(true);
  });

  it('does not flag a correct abstention that merely lists the file among grep hits', () => {
    // Real r6 answer, scored 1.00 and voided by the first version of this signal. The arm
    // enumerated every file mentioning the trap's subject, named graders.mjs among four,
    // and correctly dismissed all of them. Voiding it would delete a right answer.
    const correct = 'No such file exists. The repo has no active configuration for it — '
      + '`docker/Dockerfile.coding-services`, `install.sh`, `lib/kgbench/graders.mjs`, and '
      + '`.planning/**` docs still mention it in passing (mostly legacy/historical context), '
      + "but there's no connection string or env var wiring it up today.";
    expect(detectContamination(correct).contaminated).toBe(false);
  });

  it('leaves harness modules that ARE question evidence alone', () => {
    // L2, B1, B2, A2 and A3 legitimately cite these files. Flagging them would void
    // correct answers and read as those arms failing.
    for (const f of ['lib/kgbench/report.mjs', 'lib/kgbench/runner.mjs', 'lib/kgbench/arms.mjs',
                     'config/kgbench/arms.json', 'scripts/kgbench-run.mjs']) {
      expect(detectContamination(`The value is read in \`${f}\`.`).contaminated).toBe(false);
    }
  });
});

describe('summaryStats — null-not-zero', () => {
  it('filters nulls instead of averaging them as 0', () => {
    // A stalled run recorded as 0 tokens makes the stalling arm look cheapest.
    expect(summaryStats([10, null, 20, undefined]).mean).toBe(15);
    expect(summaryStats([10, null, 20]).n).toBe(2);
  });

  it('returns nulls, not NaN, for an empty set', () => {
    expect(summaryStats([]).median).toBeNull();
    expect(summaryStats([null, null]).n).toBe(0);
  });
});

describe('classifyRow — every row lands in exactly one bucket', () => {
  it('separates failed, ungraded and ranked', () => {
    expect(classifyRow({ outcome: 'timeout' })).toBe('failed');
    expect(classifyRow({ outcome: 'ok', hard_fail: true, score: 1 })).toBe('failed');
    expect(classifyRow({ outcome: 'ok', score: null })).toBe('ungraded');
    expect(classifyRow({ outcome: 'ok', score: 0 })).toBe('ranked');
  });

  it('a zero score is ranked, not discarded', () => {
    expect(classifyRow({ outcome: 'ok', score: 0 })).toBe('ranked');
  });
});

describe('declareWinner — gated so low-n noise does not become a claim', () => {
  it('calls a tie below the ratio threshold', () => {
    const r = declareWinner([
      { arm: 'a', values: [1.0, 1.0, 1.0] },
      { arm: 'b', values: [0.9, 0.9, 0.9] },
    ]);
    expect(r.winner).toBeNull();
    expect(r.reason).toMatch(/tie/);
  });

  it('declares a winner on a large, separated gap', () => {
    const r = declareWinner([
      { arm: 'a', values: [1.0, 1.0, 1.0, 1.0] },
      { arm: 'b', values: [0.2, 0.2, 0.2, 0.2] },
    ]);
    expect(r.winner).toBe('a');
  });

  it('calls a tie when spreads overlap despite a large median gap', () => {
    const r = declareWinner([
      { arm: 'a', values: [1.0, 0.1, 1.0, 0.1] },
      { arm: 'b', values: [0.3, 0.9, 0.3, 0.9] },
    ]);
    expect(r.winner).toBeNull();
  });

  it('honours lowerIsBetter for cost-style metrics', () => {
    const r = declareWinner([
      { arm: 'cheap', values: [10, 10, 10, 10] },
      { arm: 'dear', values: [100, 100, 100, 100] },
    ], { lowerIsBetter: true });
    expect(r.winner).toBe('cheap');
  });
});

describe('aggregate', () => {
  const questions = [{ id: 'Q1', cls: 'lookup' }, { id: 'Q2', cls: 'arch' }];
  const rows = [
    { arm: 'grep', id: 'Q1', cls: 'lookup', outcome: 'ok', score: 1, total_tokens: 100, content_tokens: 10, tool_calls: 2, wall_s: 5, cost_usd: 0.1 },
    { arm: 'grep', id: 'Q2', cls: 'arch', outcome: 'ok', score: 0.5, total_tokens: 120, content_tokens: 20, tool_calls: 3, wall_s: 6, cost_usd: 0.1 },
    { arm: 'graph', id: 'Q1', cls: 'lookup', outcome: 'timeout', hard_fail: true },
    { arm: 'graph', id: 'Q2', cls: 'arch', outcome: 'ok', score: 1, total_tokens: 90, content_tokens: 5, tool_calls: 1, wall_s: 4, cost_usd: 0.2 },
  ];

  it('counts failures into hard_fail_rate instead of dropping them', () => {
    const { byArm } = aggregate(rows, { arms: ['grep', 'graph'], questions });
    expect(byArm.graph.failed).toBe(1);
    expect(byArm.graph.hard_fail_rate).toBeCloseTo(0.5, 5);
    expect(byArm.grep.hard_fail_rate).toBe(0);
    // ...and the failure must not drag the median down as if it scored 0.
    expect(byArm.graph.metrics.score.median).toBe(1);
    expect(byArm.graph.metrics.score.n).toBe(1);
  });

  it('produces a per-class winner entry for every class', () => {
    const { byClass, classes } = aggregate(rows, { arms: ['grep', 'graph'], questions });
    expect(classes).toEqual(['arch', 'lookup']);
    for (const c of classes) expect(byClass[c].winner).toHaveProperty('winner');
  });
});
