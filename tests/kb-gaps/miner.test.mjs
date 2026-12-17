// KM roadmap P3: the KB gap miner — transcript parsing, the five detectors,
// and one run end to end against stubbed sources (no obs-api, no LLM).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { readPromptSets, isQuestionLike, isSearchCall, usedKb, historyFiles } from '../../lib/kb-gaps/lsl.mjs';
import * as weak from '../../lib/kb-gaps/detectors/weak-retrieval.mjs';
import * as contradicted from '../../lib/kb-gaps/detectors/contradicted.mjs';
import * as correction from '../../lib/kb-gaps/detectors/user-correction.mjs';
import * as stale from '../../lib/kb-gaps/detectors/stale-pointer.mjs';
import * as repeated from '../../lib/kb-gaps/detectors/repeated-question.mjs';
import { isWeak } from '../../lib/kb-gaps/detectors/common.mjs';
import { parseReply } from '../../lib/kb-gaps/compose.mjs';
import { runMiner, acceptanceStats, detectorStatus, buildChangeset, keepPaths } from '../../lib/kb-gaps/miner.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'kb-gaps-'));

function lslFile(dir, sets) {
  const lines = [{ type: 'session', version: 3, id: 'sess-1', cwd: '/repo' }];
  let n = 0;
  for (const s of sets) {
    lines.push({ type: 'custom', customType: 'lsl.promptSet', data: { promptSetId: `ps_${n}`, time: '2026-12-10T10:00:00Z', agent: 'claude' } });
    lines.push({ type: 'message', message: { role: 'user', content: [{ type: 'text', text: s.user }] } });
    for (const [i, t] of (s.tools ?? []).entries()) {
      const id = `t${n}_${i}`;
      lines.push({ type: 'message', message: { role: 'assistant', content: [{ type: 'toolCall', id, name: t.name, arguments: t.input }] } });
      lines.push({ type: 'message', message: { role: 'toolResult', toolCallId: id, toolName: t.name, content: [{ type: 'text', text: t.output ?? 'ok' }] } });
    }
    if (s.answer) lines.push({ type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: s.answer }] } });
    n++;
  }
  const file = path.join(dir, '2026', '12', '2026-12-10_1000-1100_abc.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n'));
  fs.writeFileSync(path.join(dir, '2026', '12', '2026-12-10_1000-1100_abc_from-other.jsonl'), '');
  return file;
}

const grep = (pattern) => ({ name: 'Grep', input: { pattern } });
const ins = (over = {}) => ({ id: 'ins-1', name: 'Curation gate', entityType: 'Insight', layer: 'pattern', description: 'The curation gate holds agent proposals in config/curation-policy.yaml.', metadata: { project: 'coding', summary: 'old' }, ...over });

test('transcripts: prompt sets with tools, answer and the KB cites the agent saw', () => {
  const d = tmp();
  const file = lslFile(d, [
    { user: 'where does the curation gate decide what is held?', tools: [grep('hold'), { name: 'Bash', input: { command: 'kb search curation gate' }, output: 'kb://coding/Insight/01a264bc-fa6e-7ae4-b0a4-e83ce4614fa6 ...' }], answer: 'In lib/kb/curation.mjs.' },
    { user: 'go on' },
  ]);
  const sets = readPromptSets(file, { repo: d });
  assert.equal(sets.length, 2);
  assert.equal(sets[0].session, 'sess-1');
  assert.equal(sets[0].tools.length, 2);
  assert.equal(sets[0].answer, 'In lib/kb/curation.mjs.');
  assert.deepEqual(sets[0].cites, ['kb://coding/Insight/01a264bc-fa6e-7ae4-b0a4-e83ce4614fa6']);
  assert.ok(usedKb(sets[0]));
  assert.deepEqual(historyFiles(d, { since: '2026-12-01', until: new Date('2026-12-31') }), [file], '_from- copies are skipped');
  assert.equal(isQuestionLike('go with your recommendation please'), false);
  assert.equal(isQuestionLike('load is down now, continue'), false);
  assert.equal(isQuestionLike('why does the viewer lose the ?mode param on reload'), true);
  assert.ok(isSearchCall({ name: 'Bash', input: { command: 'rg -n foo src' } }));
  assert.ok(!isSearchCall({ name: 'Bash', input: { command: 'npm test' } }));
});

const baseCtx = (over = {}) => ({ sets: [], feedback: [], entities: new Map(), seen: new Set(), repoOf: () => null, retrieval: async () => ({ items: [], replayed: true }), capture: async () => null, ...over });
const set = (over) => ({ session: 's', id: 'p', file: '/r/.coding/history/x.jsonl', repo: '/r', project: 'coding', user: '', tools: [], answer: '', cites: [], ...over });

test('weak-retrieval: long search after an empty retrieval; not when retrieval had an answer', async () => {
  const long = set({ id: 'p1', user: 'how is the review queue wired into the viewer?', tools: Array.from({ length: 6 }, (_, i) => grep(`x${i}`)), answer: 'ChangesPanel.tsx' });
  const short = set({ id: 'p2', user: 'how is the review queue wired into the viewer?', tools: [grep('x')] });
  let f = await weak.detect(baseCtx({ sets: [long, short] }), {});
  assert.equal(f.length, 1);
  assert.equal(f[0].kind, 'add');
  assert.equal(f[0].evidence[1].excerpt, 'no knowledge item offered');
  f = await weak.detect(baseCtx({ sets: [long], retrieval: async () => ({ items: [{ tier: 'insights', score: 0.8 }] }) }), {});
  assert.equal(f.length, 0);
  f = await weak.detect(baseCtx({ sets: [long], seen: new Set(['weak-retrieval:s:p1']) }), {});
  assert.equal(f.length, 0, 'never proposed twice');
  assert.equal(isWeak({ items: [{ tier: 'insights', score: 0.2 }] }, 0.3), true);
  assert.equal(isWeak({ items: [{ tier: 'kg_entities', score: 9.1 }] }, 0.3), false, 'keyword hits score on another scale');
});

test('contradicted: wrong/stale feedback on a coding item → update; OKB and unknown ids ignored', async () => {
  const fb = [
    { at: '2026-12-11T10:00:00Z', cite: 'kb://coding/Insight/ins-1', verdict: 'wrong', note: 'policy moved' },
    { at: '2026-12-11T11:00:00Z', cite: 'kb://okb/Symptom/x', verdict: 'wrong' },
    { at: '2026-12-11T12:00:00Z', cite: 'kb://coding/Insight/gone', verdict: 'stale' },
    { at: '2026-12-11T13:00:00Z', cite: 'kb://coding/Insight/ins-1', verdict: 'used' },
  ];
  const f = await contradicted.detect(baseCtx({ feedback: fb, entities: new Map([['ins-1', ins()]]) }), {});
  assert.equal(f.length, 1);
  assert.equal(f[0].target.id, 'ins-1');
  assert.equal(f[0].key, 'contradicted:ins-1:2026-12-11T10:00:00Z');
});

test('user-correction: a correction right after the agent used an item, on its topic', async () => {
  const prev = set({ id: 'p1', user: 'what holds agent proposals?', cites: ['kb://coding/Insight/ins-1'], answer: 'The curation gate holds them.' });
  const cur = set({ id: 'p2', user: "no, the curation gate does not hold proposals from humans, the policy applies them" });
  const off = set({ id: 'p3', user: 'no, use tabs not spaces in the makefile' });
  const ctx = baseCtx({ sets: [prev, cur], entities: new Map([['ins-1', ins()]]) });
  const f = await correction.detect(ctx, {});
  assert.equal(f.length, 1);
  assert.equal(f[0].target.id, 'ins-1');
  assert.equal((await correction.detect(baseCtx({ sets: [prev, off], entities: new Map([['ins-1', ins()]]) }), {})).length, 0, 'a correction on another topic');
  assert.equal(correction.isCorrection('Actually, that was removed last week'), true);
  assert.equal(correction.isCorrection('now add the tests'), false);
});

test('stale-pointer: only items whose moved file can be found, insights only', async () => {
  const run = (_cmd, args) => (args.at(-1) === '*D3GraphCanvas.tsx' ? 'viewer/src/graph/D3GraphCanvas.tsx\n' : args.at(-1) === '*models.ts' ? 'a/models.ts\n' : '');
  assert.deepEqual(stale.relocate('/r', 'viewer/src/components/D3GraphCanvas.tsx', { run }), ['viewer/src/graph/D3GraphCanvas.tsx']);
  assert.deepEqual(stale.relocate('/r', 'x/llm/models.ts', { run }), [], 'a generic name is not followed');
  assert.deepEqual(stale.relocate('/r', '~/Library/LaunchAgents/x.plist', { run }), [], 'machine paths are not repo paths');
  const verified = (claims) => ({ codeVerification: { staleClaims: claims, totalClaims: 4, verifiedClaims: 4 - claims.length } });
  const entities = new Map([
    ['a', ins({ id: 'a', metadata: { project: 'coding', ...verified([{ raw: 'no/such/file.ts', type: 'PATH' }]) } })],
    ['b', ins({ id: 'b', entityType: 'SubComponent', metadata: { project: 'coding', ...verified([{ raw: 'x.ts', type: 'PATH' }]) } })],
  ]);
  const ctx = baseCtx({ entities, repoOf: () => '/r' });
  // without a relocation nothing is proposed (the model could only decline)
  assert.equal((await stale.detect(ctx, {})).length, 0);
});

test('repeated-question: the same question in three sessions with nothing in the KB', async () => {
  const q = (session, user) => set({ session, id: `p-${session}`, user, answer: `answer ${session}` });
  const sets = [
    q('a', 'how do I rebuild the coding-services image behind the proxy?'),
    q('b', 'how do I rebuild the coding-services image behind the corporate proxy?'),
    q('c', 'how to rebuild the coding-services image behind the proxy again?'),
    q('d', 'what is the weather like today in Munich?'),
  ];
  const f = await repeated.detect(baseCtx({ sets }), { minSessions: 3, similarity: 0.4 });
  assert.equal(f.length, 1);
  assert.equal(f[0].context.asked, 3);
});

test('acceptance: stats per detector, auto-off below the floor, force keeps it on', () => {
  const cs = (d, status) => ({ groupId: `gap-miner:${d}:2026-12-01`, status });
  const stats = acceptanceStats([
    ...Array.from({ length: 8 }, () => cs('weak-retrieval', 'rejected')),
    ...Array.from({ length: 3 }, () => cs('weak-retrieval', 'accepted')),
    cs('stale-pointer', 'held'),
    { groupId: 'wave-analysis-1', status: 'applied' },
  ]);
  assert.equal(stats['weak-retrieval'].acceptance, 0.273);
  assert.equal(stats['stale-pointer'].held, 1);
  const cfg = { acceptance: { minReviewed: 10, autoDisableBelow: 0.5 }, detectors: {} };
  assert.equal(detectorStatus('weak-retrieval', cfg, stats).on, false);
  assert.equal(detectorStatus('weak-retrieval', { ...cfg, detectors: { 'weak-retrieval': { enabled: 'force' } } }, stats).on, true);
  assert.equal(detectorStatus('stale-pointer', cfg, stats).on, true);
  assert.equal(detectorStatus('contradicted', { ...cfg, detectors: { contradicted: { enabled: false } } }, stats).on, false);
});

test('changesets: gap-miner source, grouped per detector and day, every text redacted', () => {
  const now = new Date('2026-12-12T10:00:00Z');
  const add = buildChangeset(
    { detector: 'weak-retrieval', key: 'k', kind: 'add', project: 'coding', title: 't', evidence: [{ kind: 'lsl', ref: 'r', excerpt: 'SECRET in prompt' }] },
    { name: 'How X works', description: 'SECRET body', model: 'm' },
    { runId: 'run', now, redact: (s) => s.replace('SECRET', '<R>') },
  );
  assert.equal(add.source, 'gap-miner');
  assert.equal(add.groupId, 'gap-miner:weak-retrieval:2026-12-12');
  assert.equal(add.ops[0].entity.entityType, 'Insight');
  assert.equal(add.ops[0].entity.description, '<R> body');
  assert.equal(add.evidence[0].excerpt, '<R> in prompt');
  const upd = buildChangeset(
    { detector: 'stale-pointer', key: 'k2', kind: 'update', target: ins({ metadata: { project: 'coding', summary: 'old', provenance: { createdBy: {} } } }), title: 't', evidence: [] },
    { description: 'new text', change: 'paths' },
    { runId: 'run', now },
  );
  const e = upd.ops[0].entity;
  assert.equal(e.id, 'ins-1');
  assert.equal(e.metadata.summary, 'new text');
  assert.equal(e.metadata.provenance, undefined, 'the store keeps provenance itself');
  assert.equal(upd.rationale, 'stale-pointer: paths');
});

test('keepPaths: repo paths survive a redactor that mistakes them for secrets; absolute paths do not', () => {
  const redact = (s) => s.replace(/[A-Za-z0-9/+=]{30,}/g, '<SECRET>').replace(/\/Users\/\w+/g, '/Users/<U>');
  const k = keepPaths(redact);
  assert.equal(k('see integrations/unified-viewer/src/panels/filters/OntologyFilter.tsx'), 'see integrations/unified-viewer/src/panels/filters/OntologyFilter.tsx');
  assert.equal(k('key wJalrXUtnFEMIK7MDENGbPxRfiCYEXAMPLEKEY'), 'key <SECRET>');
  assert.equal(k('at /Users/q123/x.js'), 'at /Users/<U>/x.js');
});

test('parseReply: JSON inside prose', () => {
  assert.deepEqual(parseReply('Sure:\n{"skip": "nothing durable"}\n'), { skip: 'nothing durable' });
  assert.throws(() => parseReply('no json'));
});

test('runMiner: compose, submit, record; declined recorded; no LLM → pending and retried', async () => {
  const dir = tmp();
  const sets = [
    set({ session: 'a', id: 'p1', user: 'how is the review queue wired into the viewer?', tools: Array.from({ length: 6 }, (_, i) => grep(`x${i}`)), answer: 'ChangesPanel' }),
    set({ session: 'b', id: 'p2', user: 'where is the changeset journal written on disk?', tools: Array.from({ length: 7 }, (_, i) => grep(`y${i}`)), answer: 'kb/changesets' }),
  ];
  const submitted = [];
  const deps = {
    sets, entities: [], feedback: [], changesets: [], usage: new Map(),
    retrieval: async () => ({ items: [], replayed: true }),
    compose: async (f) => (f.key.includes(':b:') ? { skip: 'one-off' } : { name: 'Review queue wiring', description: 'ChangesPanel.tsx', model: 'm' }),
    redact: (s) => s,
    submit: async (cs) => { submitted.push(cs); return { id: `cs-${submitted.length}`, status: 'held' }; },
    verify: async () => ({ status: 'verified', reason: 'stub', questions: [], claims: null, at: 't' }),
    userActive: async () => false,
  };
  const cfg = { detectors: {}, maxPerRun: 10 };
  // user away: nothing composed, nothing recorded
  let r = await runMiner({ cfg, deps, dir, now: new Date('2026-12-12T10:00:00Z'), log: () => {} });
  assert.deepEqual(r.findings.map((f) => f.result), ['pending', 'pending']);
  assert.equal(submitted.length, 0);
  // user active: one submitted (held), one declined — both recorded
  r = await runMiner({ cfg, deps: { ...deps, userActive: async () => true }, dir, now: new Date('2026-12-12T11:00:00Z'), log: () => {} });
  assert.deepEqual(r.findings.map((f) => f.result).sort(), ['declined', 'held']);
  assert.equal(submitted[0].source, 'gap-miner');
  const state = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
  assert.equal(Object.keys(state.seen).length, 2);
  // next run: nothing new
  r = await runMiner({ cfg, deps: { ...deps, userActive: async () => true }, dir, now: new Date('2026-12-13T11:00:00Z'), log: () => {} });
  assert.equal(r.findings.length, 0);
  // dry run records nothing
  const dry = tmp();
  r = await runMiner({ cfg, deps: { ...deps, userActive: async () => true }, dir: dry, dryRun: true, log: () => {} });
  assert.ok(r.findings.some((f) => f.result === 'dry-run'));
  assert.equal(fs.existsSync(path.join(dry, 'state.json')), false);
});

test('runMiner: a draft that fails its check is not proposed and not retried; the rest carry the stamp', async () => {
  const dir = tmp();
  const sets = [
    set({ session: 'a', id: 'p1', user: 'how is the review queue wired into the viewer?', tools: Array.from({ length: 6 }, (_, i) => grep(`x${i}`)), answer: 'ChangesPanel' }),
    set({ session: 'b', id: 'p2', user: 'where is the changeset journal written on disk?', tools: Array.from({ length: 7 }, (_, i) => grep(`y${i}`)), answer: 'kb/changesets' }),
  ];
  const submitted = [];
  const checked = [];
  const deps = {
    sets, entities: [], feedback: [], changesets: [], usage: new Map(),
    retrieval: async () => ({ items: [], replayed: true }),
    compose: async (f) => ({ name: `Draft ${f.key}`, description: 'text', model: 'm' }),
    redact: (s) => s,
    submit: async (cs) => { submitted.push(cs); return { id: `cs-${submitted.length}`, status: 'held' }; },
    verify: async (f, cs) => {
      checked.push(cs.ops[0].entity.name);
      return f.key.includes(':b:')
        ? { status: 'failed', reason: 'not retrieved for its own question (0/1; dropped at idf-floor)', questions: [{ question: f.context.question, ok: true, injected: false, rank: null, similarity: 0.6, droppedAt: 'idf-floor' }], claims: null, at: 't' }
        : { status: 'unverified', reason: 'retrieve failed: down', questions: [{ question: f.context.question, ok: false, error: 'down' }], claims: null, at: 't' };
    },
    userActive: async () => true,
  };
  const cfg = { detectors: {}, maxPerRun: 10 };
  const dry = await runMiner({ cfg, deps, dir: tmp(), dryRun: true, log: () => {} });
  assert.deepEqual(dry.findings.map((f) => f.result).sort(), ['dry-run', 'verify-failed']);
  assert.equal(submitted.length, 0);

  const r = await runMiner({ cfg, deps, dir, now: new Date('2026-12-12T11:00:00Z'), log: () => {} });
  assert.deepEqual(r.findings.map((f) => f.result).sort(), ['held', 'verify-failed']);
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0].verification.status, 'unverified');
  assert.equal(submitted[0].verification.questions[0].error, 'down');
  assert.equal(submitted[0].ops[0].entity.metadata.gapMiner.verification, 'unverified');
  const state = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
  assert.deepEqual(Object.values(state.seen).map((v) => v.status).sort(), ['held', 'verify-failed']);
  // next run: neither comes back
  const again = await runMiner({ cfg, deps, dir, now: new Date('2026-12-13T11:00:00Z'), log: () => {} });
  assert.equal(again.findings.length, 0);

  // dropFailed: false proposes it, stamped failed; verify.enabled: false skips the check
  submitted.length = 0;
  await runMiner({ cfg: { ...cfg, verify: { dropFailed: false } }, deps, dir: tmp(), log: () => {} });
  assert.deepEqual(submitted.map((c) => c.verification.status).sort(), ['failed', 'unverified']);
  submitted.length = 0;
  checked.length = 0;
  await runMiner({ cfg: { ...cfg, verify: { enabled: false } }, deps, dir: tmp(), log: () => {} });
  assert.equal(checked.length, 0);
  assert.equal(submitted.length, 2);
  assert.equal(submitted[0].verification, undefined);
});

test('acceptanceStats: split by verification status', () => {
  const cs = (status, v) => ({ groupId: 'gap-miner:weak-retrieval:2026-12-17', status, ...(v ? { verification: { status: v } } : {}) });
  const s = acceptanceStats([cs('accepted', 'verified'), cs('accepted', 'verified'), cs('rejected', 'unverified'), cs('held', 'unverified'), cs('rejected')]);
  assert.equal(s['weak-retrieval'].submitted, 5);
  assert.deepEqual(Object.keys(s), ['weak-retrieval']);
  assert.equal(s.byVerification.verified.acceptance, 1);
  assert.equal(s.byVerification.unverified.acceptance, 0);
  assert.equal(s.byVerification.unverified.held, 1);
  assert.equal(s.byVerification.none.rejected, 1);
});
