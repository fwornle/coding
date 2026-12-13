// KM roadmap P4: the KB evaluation — grading, ablation, the gate's verdict,
// when it runs, and how scenarios are built.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { evaluateScenario, summarize, compareRuns, runSet } from '../../lib/kb-eval/evaluate.mjs';
import { pendingUnits, weeklyDue } from '../../lib/kb-eval/schedule.mjs';
import { questionTokens, grepAnswerable, checkDraft, leaksFact, okbCases, okbRunCases } from '../../lib/kb-eval/build.mjs';

const T = 'kb://coding/Insight/t1';
const O = 'kb://coding/Insight/o1';
const ENT = {
  [T]: { id: 't1', name: 'Target', description: 'The cause is a stale LOCK file; fix: rm the LOCK and restart.' },
  [O]: { id: 'o1', name: 'Other', description: 'Unrelated text.' },
};

/** Access stub: retrieve returns the target unless excluded; get reads ENT. */
function stub({ calls = [] } = {}) {
  return {
    async retrieve(a) {
      calls.push(a);
      const items = [T, O].filter((c) => !(a.exclude ?? []).includes(c.split('/').pop()))
        .map((cite) => ({ cite, name: ENT[cite].name, text: ENT[cite].description.slice(0, 10) }));
      return { items, tokensUsed: 100 * items.length };
    },
    async get({ id }) {
      if (!ENT[id]) throw Object.assign(new Error('nope'), { code: 'not_found' });
      return ENT[id];
    },
    async inject() { return { markdown: 'stale LOCK file', meta: { tokens_used: 50 } }; },
  };
}

const SC = {
  id: 's1', kb: 'coding', question: 'obs-api will not start, why?', targets: ['t1'],
  checklist: [{ id: 'f1', match: { value: 'stale LOCK file' } }, { id: 'f2', match: { value: 'rm the LOCK' } }],
};

test('evaluateScenario: full items pass, the clipped pack does not; ablation discriminates; no judge', async () => {
  const calls = [];
  const r = await evaluateScenario(SC, { access: stub({ calls }), ablate: true, inject: true });
  assert.equal(r.pass, true);
  assert.equal(r.packPass, false);
  assert.equal(r.targetRetrieved, true);
  assert.equal(r.ablatedPass, false);
  assert.equal(r.discriminates, true);
  assert.equal(r.injectPass, false); // only f1 in the injected block
  assert.ok(calls.every((c) => c.judge === false), 'the LLM judge would make runs disagree');
  assert.deepEqual(calls[1].exclude, ['t1']);
});

test('summarize + compareRuns: drop in points, flipped lists, hold above the limit, blind run holds', () => {
  const mk = (passes) => ({ results: passes.map((p, i) => ({ id: `s${i}`, pass: p, score: p ? 1 : 0, items: 1, invalidCites: [], tokens: 10 })) });
  const base = mk([true, true, true, true, true, true, true, true, true, true]);
  const s = summarize(base.results);
  assert.equal(s.passRate, 1);
  const one = compareRuns(base, mk([true, true, true, true, true, true, true, true, true, false]));
  assert.equal(one.drop, 10);
  assert.equal(one.hold, true);
  assert.deepEqual(one.flippedDown, ['s9']);
  const same = compareRuns(base, base);
  assert.equal(same.hold, false);
  const errs = compareRuns(base, { results: base.results.map((r) => ({ id: r.id, error: 'unreachable' })) });
  assert.equal(errs.hold, true);
  assert.match(errs.reason, /no verdict/);
});

test('runSet: one result per scenario, `only` filters', async () => {
  const r = await runSet({ kb: 'coding', scenarios: [SC, { ...SC, id: 's2' }] }, { access: stub(), only: ['s2'] });
  assert.deepEqual(r.results.map((x) => x.id), ['s2']);
  assert.equal(r.summary.passRate, 1);
});

test('pendingUnits: quiet wave runs and large bulk accepts after `since`, once', () => {
  const now = Date.parse('2026-12-13T12:00:00Z');
  const cs = [
    ...Array.from({ length: 3 }, (_, i) => ({ source: 'wave-analysis', groupId: 'wave-analysis-a', status: 'applied', appliedAt: `2026-12-13T11:0${i}:00Z` })),
    { source: 'wave-analysis', groupId: 'wave-analysis-busy', status: 'applied', appliedAt: '2026-12-13T11:55:00Z' },
    { source: 'wave-analysis', groupId: 'wave-analysis-old', status: 'applied', appliedAt: '2026-12-01T10:00:00Z' },
    ...Array.from({ length: 51 }, () => ({ source: 'agent', status: 'accepted', review: { batch: 'bulk-big', at: '2026-12-13T10:00:00Z' } })),
    ...Array.from({ length: 5 }, () => ({ source: 'agent', status: 'accepted', review: { batch: 'bulk-small', at: '2026-12-13T10:00:00Z' } })),
  ];
  const state = { since: '2026-12-10T00:00:00Z' };
  const u = pendingUnits(cs, state, { now });
  assert.deepEqual(u.map((x) => x.key), ['batch:bulk-big', 'group:wave-analysis-a']);
  assert.equal(u[1].size, 3);
  assert.deepEqual(pendingUnits(cs, { ...state, gated: { 'batch:bulk-big': {} } }, { now }).map((x) => x.key), ['group:wave-analysis-a']);
  assert.equal(weeklyDue({}, { now }), true);
  assert.equal(weeklyDue({ weeklyAt: '2026-12-12T00:00:00Z' }, { now }), false);
});

test('pendingUnits for the OKB (P6): RCA import runs, prefixed keys, wave runs ignored', () => {
  const now = Date.parse('2026-12-13T12:00:00Z');
  const cs = [
    ...Array.from({ length: 4 }, () => ({ source: 'rca', groupId: 'rca-run-1-job', status: 'applied', appliedAt: '2026-12-13T10:00:00Z' })),
    { source: 'wave-analysis', groupId: 'wave-analysis-x', status: 'applied', appliedAt: '2026-12-13T10:00:00Z' },
  ];
  const u = pendingUnits(cs, { since: '2026-12-10T00:00:00Z' }, { now, groupSources: ['rca'], keyPrefix: 'okb:' });
  assert.deepEqual(u.map((x) => [x.key, x.size]), [['okb:group:rca-run-1-job', 4]]);
  assert.deepEqual(pendingUnits(cs, { since: '2026-12-10T00:00:00Z', gated: { 'okb:group:rca-run-1-job': {} } }, { now, groupSources: ['rca'], keyPrefix: 'okb:' }), []);
});

test('build: question tokens, grep filter, draft checks', () => {
  assert.deepEqual(questionTokens('Why does mcp-server.mjs hang when the obs_api restarts sometimes?').sort(), ['mcp-server.mjs', 'obs_api', 'restarts', 'sometimes'].sort());
  const sc = { question: 'what breaks graphify-serve.sh', checklist: [{ id: 'f', match: { value: 'stale cache' } }] };
  const exec = (_bin, args) => (args.at(-1) === 'graphify-serve.sh' ? 'a.md\n' : '');
  const fs = { 'a.md': 'the stale cache is the problem' };
  assert.deepEqual(grepAnswerable(sc, { repo: '/r', exec, read: (f) => fs[f] }), { token: 'graphify-serve.sh', file: 'a.md' });
  assert.equal(grepAnswerable(sc, { repo: '/r', exec, read: () => 'nothing useful' }), null);

  const answer = 'The cause is the stale LOCK file. Fix: remove the LOCK and restart obs-api.';
  assert.equal(checkDraft({ skip: 'vague' }, { answer, id: 'x' }).reject.startsWith('model skipped'), true);
  assert.match(checkDraft({ question: 'q', facts: ['made up fact', 'another one'] }, { answer, id: 'x' }).reject, /not verbatim/);
  assert.match(checkDraft({ question: 'Is the stale LOCK file the problem?', facts: ['stale LOCK file', 'restart obs-api'] }, { answer, id: 'x' }).reject, /states a fact/);
  const ok = checkDraft({ question: 'obs-api will not come back after a crash', facts: ['stale LOCK file', 'restart obs-api'] }, { answer, id: 'x' });
  assert.equal(ok.scenario.checklist.length, 2);
  assert.equal(leaksFact('nothing here', ok.scenario.checklist), false);
});

test('build: OKB cases need a root cause and a fix; RCA-run repeats are kept once', () => {
  const ents = [
    { id: 'i1', entityType: 'Incident', name: 'I1' },
    { id: 'i2', entityType: 'Incident', name: 'I2' },
    { id: 'rc', entityType: 'RootCause', name: 'RC' },
    { id: 'fx', entityType: 'Resolution', name: 'FX' },
    { id: 'sy', entityType: 'Symptom', name: 'SY' },
  ];
  const rels = [
    { source: 'rc', target: 'i1', attributes: { type: 'CAUSES' } },
    { source: 'i1', target: 'fx', attributes: { type: 'RESOLVED_BY' } },
    { source: 'i1', target: 'sy', attributes: { type: 'CAUSES' } },
    { source: 'rc', target: 'i2', attributes: { type: 'CAUSES' } },
  ];
  const c = okbCases(ents, rels);
  assert.equal(c.length, 1);
  assert.deepEqual([c[0].incident.id, c[0].causes[0].id, c[0].fixes[0].id, c[0].symptoms[0].id], ['i1', 'rc', 'fx', 'sy']);
  const run = (id, rc) => ({ id, entityType: 'Incident', name: id, description: rc, metadata: { rcaRunKey: 'r', rootCause: rc } });
  const kept = okbRunCases([run('a', 'supplier crashes with exit code 70 during reprocessing'), run('b', 'supplier crashes with exit code 70 during reprocessing again'), run('c', 'S3 input file missing')]);
  assert.deepEqual(kept.map((e) => e.id), ['a', 'c']);
});
