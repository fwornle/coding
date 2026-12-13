/**
 * KB evaluation (KM roadmap P4): run a scenario set against the knowledge
 * access layer (lib/kb/access.mjs), grade it, compare it with a baseline.
 *
 * A scenario is a question an agent would ask plus the facts a correct answer
 * needs (kgbench checklist matchers, lib/kgbench/graders.mjs) and the entities
 * that hold them (`targets`):
 *
 *   { id, kb, question, targets: [id…], checklist: [{id, match, must?}], tags, source }
 *
 * Per scenario, three views of the same retrieval:
 *
 *   items   kb_retrieve's hits, read in full (what an agent has after kb_get
 *           on each) — the gate score
 *   pack    kb_retrieve's evidence pack as returned (clipped snippets)
 *   inject  what the prompt hook injects (/api/retrieve markdown; coding only,
 *           opt-in) — the P2 comparison of MCP vs injection
 *
 * A scenario passes a view when every required fact is in it. With `ablate`,
 * the run repeats `items` with the targets excluded: a scenario DISCRIMINATES
 * when it passes with them and fails without — the facts come from those
 * entities, not from anything else in the KB. A set whose scenarios do not
 * discriminate cannot see a regression, whatever its pass rate.
 *
 * Deterministic: no LLM answers, and retrieval runs without its LLM relevance
 * judge (judge: false) — with it, two runs over one KB flipped 5 of 60
 * scenarios. So the score measures what the KB holds and how the hybrid
 * search ranks it, not the judge's precision. The gate runs before applying
 * knowledge, often while nobody is at the keyboard, and has to give the same
 * verdict twice.
 */

import { gradeChecklist } from '../kgbench/graders.mjs';

/** Points (percent of scenarios) the pass rate may drop before the gate holds. */
export const DEFAULT_MAX_DROP = 3;

const textOfEntity = (g) => `${g.name}\n${g.description ?? ''}`;

async function inPool(items, fn, width = 4) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(width, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  }));
  return out;
}

const passes = (g) => g.score >= 1 && !g.hallucinated;

/**
 * Evaluate one scenario.
 * @param {object} sc
 * @param {{access: object, budget?: number, ablate?: boolean, inject?: boolean, cache?: Map}} o
 */
export async function evaluateScenario(sc, { access, budget = 3000, ablate = false, inject = false, cache = new Map() }) {
  const spec = { checklist: sc.checklist, forbidden: sc.forbidden ?? [] };
  const read = async (cite) => {
    if (!cache.has(cite)) {
      cache.set(cite, access.get({ id: cite, relations: false }).then(
        (g) => ({ ok: true, text: textOfEntity(g), id: g.id }),
        (err) => ({ ok: false, code: err.code ?? 'error', text: '' }),
      ));
    }
    return cache.get(cite);
  };
  const view = async (exclude) => {
    // judge: false — the LLM relevance judge (with its 2.5 s fail-open) would make the
    // verdict differ between two runs over the same KB.
    const pack = await access.retrieve({ query: sc.question, kb: sc.kb, budget, exclude, judge: false });
    const full = await Promise.all(pack.items.map((i) => read(i.cite)));
    const itemsText = pack.items.map((i, k) => full[k].text || `${i.name}\n${i.text}`).join('\n\n');
    const packText = pack.items.map((i) => `${i.name}\n${i.text}`).join('\n\n');
    return {
      pack,
      items: gradeChecklist(itemsText, spec),
      packGrade: gradeChecklist(packText, spec),
      invalid: pack.items.filter((_, k) => !full[k].ok).map((i) => i.cite),
      ids: pack.items.map((i) => i.cite.split('/').pop()),
    };
  };

  const started = Date.now();
  let base;
  try {
    base = await view(undefined);
  } catch (err) {
    return { id: sc.id, error: `${err.code ?? 'error'}: ${err.message}` };
  }
  const targets = new Set(sc.targets ?? []);
  const out = {
    id: sc.id,
    pass: passes(base.items),
    score: Number(base.items.score.toFixed(3)),
    missing: base.items.missing,
    packPass: passes(base.packGrade),
    packScore: Number(base.packGrade.score.toFixed(3)),
    targetRetrieved: base.ids.some((x) => targets.has(x)),
    items: base.pack.items.length,
    tokens: base.pack.tokensUsed,
    invalidCites: base.invalid,
    ms: 0,
  };
  if (ablate && targets.size) {
    try {
      const without = await view([...targets]);
      out.ablatedPass = passes(without.items);
      out.discriminates = out.pass && !out.ablatedPass;
    } catch (err) {
      out.ablateError = `${err.code ?? 'error'}: ${err.message}`;
    }
  }
  if (inject && sc.kb === 'coding') {
    try {
      const r = await access.inject({ query: sc.question, budget, judge: false });
      const g = gradeChecklist(r?.markdown ?? '', spec);
      out.injectPass = passes(g);
      out.injectScore = Number(g.score.toFixed(3));
      out.injectTokens = r?.meta?.tokens_used ?? null;
    } catch (err) {
      out.injectError = `${err.code ?? 'error'}: ${err.message}`;
    }
  }
  out.ms = Date.now() - started;
  return out;
}

const rate = (rows, f) => (rows.length ? Number((rows.filter(f).length / rows.length).toFixed(4)) : null);
const mean = (xs) => (xs.length ? Number((xs.reduce((a, b) => a + b, 0) / xs.length).toFixed(1)) : null);

/** Set-level numbers from per-scenario results. */
export function summarize(results) {
  const ok = results.filter((r) => !r.error);
  const ablated = ok.filter((r) => r.discriminates !== undefined);
  const passing = ablated.filter((r) => r.pass);
  const injected = ok.filter((r) => r.injectPass !== undefined);
  const cites = ok.reduce((n, r) => n + r.items, 0);
  return {
    scenarios: results.length,
    errors: results.length - ok.length,
    passRate: rate(ok, (r) => r.pass),
    packPassRate: rate(ok, (r) => r.packPass),
    targetRetrievedRate: rate(ok, (r) => r.targetRetrieved),
    meanScore: ok.length ? Number((ok.reduce((a, r) => a + r.score, 0) / ok.length).toFixed(4)) : null,
    citationValidity: cites ? Number((1 - ok.reduce((n, r) => n + r.invalidCites.length, 0) / cites).toFixed(4)) : null,
    meanTokens: mean(ok.map((r) => r.tokens)),
    ...(ablated.length ? {
      discriminationRate: rate(ablated, (r) => r.discriminates),
      discriminationOfPassing: rate(passing, (r) => r.discriminates),
    } : {}),
    ...(injected.length ? {
      injectPassRate: rate(injected, (r) => r.injectPass),
      injectMeanTokens: mean(injected.map((r) => r.injectTokens).filter((x) => x != null)),
    } : {}),
  };
}

/**
 * Run a scenario set.
 * @param {{kb: string, scenarios: object[]}} set
 * @param {{access: object, ablate?: boolean, inject?: boolean, only?: string[], width?: number, budget?: number, onResult?: Function}} o
 */
export async function runSet(set, { access, ablate = false, inject = false, only = null, width = 4, budget = 3000, onResult = () => {}, now = () => new Date() } = {}) {
  const scenarios = set.scenarios.filter((s) => !only || only.includes(s.id));
  const cache = new Map();
  const started = now();
  const results = await inPool(scenarios, async (sc) => {
    const r = await evaluateScenario({ kb: set.kb, ...sc }, { access, budget, ablate, inject, cache });
    onResult(r);
    return r;
  }, width);
  return {
    kb: set.kb,
    setVersion: set.version ?? null,
    at: started.toISOString(),
    ms: now() - started,
    options: { ablate, inject, budget },
    summary: summarize(results),
    results,
  };
}

/**
 * Compare a run with a baseline: the gate's decision.
 * `drop` is in points of pass rate, over the scenarios both runs graded.
 * @returns {{hold: boolean, drop: number, flippedDown: string[], flippedUp: string[], reason: string}}
 */
export function compareRuns(baseline, run, { maxDrop = DEFAULT_MAX_DROP } = {}) {
  const before = new Map((baseline?.results ?? []).filter((r) => !r.error).map((r) => [r.id, r]));
  const both = run.results.filter((r) => !r.error && before.has(r.id));
  const flippedDown = both.filter((r) => before.get(r.id).pass && !r.pass).map((r) => r.id);
  const flippedUp = both.filter((r) => !before.get(r.id).pass && r.pass).map((r) => r.id);
  const was = both.filter((r) => before.get(r.id).pass).length;
  const is = both.filter((r) => r.pass).length;
  const drop = both.length ? Number((((was - is) / both.length) * 100).toFixed(2)) : 0;
  const errors = run.results.filter((r) => r.error).length;
  // A run that could not grade most of the set says nothing either way: hold.
  const blind = !both.length || errors > run.results.length / 2;
  const hold = blind || drop > maxDrop;
  const reason = blind
    ? `no verdict: ${errors}/${run.results.length} scenarios errored${!baseline ? ', no baseline' : ''}`
    : drop > maxDrop
      ? `pass rate dropped ${drop} points (> ${maxDrop}): ${flippedDown.length} scenario(s) flipped to fail`
      : `pass rate ${drop > 0 ? `down ${drop}` : `up ${-drop}`} points, within the ${maxDrop}-point limit`;
  return { hold, drop, compared: both.length, flippedDown, flippedUp, reason };
}
