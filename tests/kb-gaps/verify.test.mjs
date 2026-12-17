// KM roadmap, remaining gap G1: a gap-miner draft is checked before it is
// proposed — its questions replayed with the draft as a retrieval candidate,
// its code claims checked against the repo. Stubbed retrieval and claims; one
// test runs the real claim verifier against this repo.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { verifyDraft, questionsOf, replayWithDraft, checkClaims, gitIgnored } from '../../lib/kb-gaps/verify.mjs';
import { stampVerification } from '../../lib/kb-gaps/miner.mjs';

const entity = { id: 'i-1', name: 'Dolt port', entityType: 'Insight', description: 'd', metadata: { summary: 'Dolt runs on `lib/kb/dolt-probe.mjs`.' } };
const cs = { ops: [{ type: 'putEntity', entity }] };
const add = (context) => ({ detector: 'weak-retrieval', kind: 'add', key: 'k', context });
const update = (context) => ({ detector: 'stale-pointer', kind: 'update', key: 'k', context });
const claimsOk = async () => ({ total: 1, verified: 1, stale: [] });
const hit = (injected) => async () => ({ ok: true, injected, rank: injected ? 1 : null, similarity: 0.8, droppedAt: injected ? null : 'trust-floor' });

test('questionsOf: each detector\'s question fields, clipped to 500, deduped, capped', () => {
  assert.deepEqual(questionsOf(add({ question: 'where does the dolt server run?' })), ['where does the dolt server run?']);
  assert.deepEqual(
    questionsOf({ context: { examples: [{ question: 'how is the KB exported?' }, { question: 'how is the KB exported?' }, { question: 'short' }] } }),
    ['how is the KB exported?'],
  );
  assert.deepEqual(questionsOf({ context: { usedFor: 'why does gc status time out?' } }), ['why does gc status time out?']);
  assert.deepEqual(questionsOf({ context: { reports: [{ query: 'what port is qdrant on?' }, { note: 'x' }] } }), ['what port is qdrant on?']);
  assert.deepEqual(questionsOf(update({ staleClaims: [] })), []);
  assert.equal(questionsOf(add({ question: 'x'.repeat(900) }))[0].length, 500);
  assert.equal(questionsOf({ context: { examples: [1, 2, 3, 4, 5].map((i) => ({ question: `question number ${i}` })) } }).length, 3);
});

test('add: retrieved for its question and claims hold → verified', async () => {
  const v = await verifyDraft(add({ question: 'where does the dolt server run?' }), cs, { retrieve: hit(true), claims: claimsOk });
  assert.equal(v.status, 'verified');
  assert.match(v.reason, /retrieved for 1\/1/);
  assert.equal(v.questions[0].rank, 1);
});

test('add: not retrieved for its own question → failed, with the stage that dropped it', async () => {
  const v = await verifyDraft(add({ question: 'where does the dolt server run?' }), cs, { retrieve: hit(false), claims: claimsOk });
  assert.equal(v.status, 'failed');
  assert.match(v.reason, /not retrieved.*trust-floor/);
});

test('add: half the questions is enough', async () => {
  let n = 0;
  const retrieve = async () => ({ ok: true, injected: n++ === 0, rank: null, similarity: 0.7, droppedAt: 'idf-floor' });
  const f = { kind: 'add', context: { examples: [{ question: 'how is the KB exported?' }, { question: 'where do KB exports go?' }] } };
  assert.equal((await verifyDraft(f, cs, { retrieve, claims: claimsOk })).status, 'verified');
});

test('add: names a file the repo does not have → failed before any retrieval', async () => {
  let asked = 0;
  const claims = async () => ({ total: 2, verified: 1, stale: [{ raw: 'lib/kb/gone.mjs', type: 'PATH' }] });
  const v = await verifyDraft(add({ question: 'where does the dolt server run?' }), cs, { retrieve: async () => { asked++; return {}; }, claims });
  assert.equal(v.status, 'failed');
  assert.match(v.reason, /lib\/kb\/gone\.mjs/);
  assert.equal(asked, 0);
});

test('add: machine paths and unverifiable symbols do not fail a draft', async () => {
  const claims = async () => ({ total: 3, verified: 1, stale: [{ raw: '~/.claude/settings.json', type: 'PATH' }, { raw: 'SOME_ENV_VAR', type: 'SYMBOL' }] });
  const v = await verifyDraft(add({ question: 'where does the dolt server run?' }), cs, { retrieve: hit(true), claims });
  assert.equal(v.status, 'verified');
});

test('add: retrieval cannot run, or no question → unverified (proposed, marked)', async () => {
  const down = async () => ({ ok: false, error: 'retrieve failed: ECONNREFUSED' });
  let v = await verifyDraft(add({ question: 'where does the dolt server run?' }), cs, { retrieve: down, claims: claimsOk });
  assert.equal(v.status, 'unverified');
  assert.match(v.reason, /ECONNREFUSED/);
  v = await verifyDraft(add({}), cs, { retrieve: down, claims: claimsOk });
  assert.equal(v.status, 'unverified');
  assert.match(v.reason, /no question/);
});

test('update: claims decide; a reported stale claim still present fails it', async () => {
  const f = update({ staleClaims: [{ raw: 'old/path.mjs' }] });
  assert.equal((await verifyDraft(f, cs, { retrieve: hit(false), claims: claimsOk })).status, 'verified');
  const still = async () => ({ total: 2, verified: 1, stale: [{ raw: 'old/path.mjs', type: 'DIR_BASENAME' }] });
  assert.equal((await verifyDraft(f, cs, { claims: still })).status, 'failed');
  const none = async () => ({ total: 0, verified: 0, stale: [] });
  assert.equal((await verifyDraft(f, cs, { claims: none })).status, 'unverified');
  // retrieval is recorded, not judged, for an update
  const corrected = { kind: 'update', context: { usedFor: 'why does gc status time out?' } };
  const v = await verifyDraft(corrected, cs, { retrieve: hit(false), claims: claimsOk });
  assert.equal(v.status, 'verified');
  assert.equal(v.questions.length, 1);
});

test('replayWithDraft: posts the draft as a candidate, judge off; an obs-api without candidates is "could not check"', async () => {
  let body;
  const fetchImpl = async (_url, init) => {
    body = JSON.parse(init.body);
    return { ok: true, json: async () => ({ items: [], meta: { candidates: [{ id: 'i-1', injected: true, rank: 2, similarity: 0.81, droppedAt: null }] } }) };
  };
  const r = await replayWithDraft('where does dolt run?', entity, { cwd: '/repo', fetchImpl, env: { KB_CODING_URL: 'http://kb' } });
  assert.deepEqual(r, { ok: true, injected: true, rank: 2, similarity: 0.81, droppedAt: null });
  assert.equal(body.judge, false);
  assert.equal(body.candidates[0].id, 'i-1');
  assert.deepEqual(body.context, { cwd: '/repo' });
  const old = async () => ({ ok: true, json: async () => ({ items: [], meta: {} }) });
  const o = await replayWithDraft('q', entity, { fetchImpl: old, env: { KB_CODING_URL: 'http://kb' } });
  assert.equal(o.ok, false);
  assert.match(o.error, /restart/);
});

test('checkClaims: the real verifier against this repo, nothing persisted', async () => {
  // Built at run time: the verifier's last resort is `git grep` for the path text, so a
  // literal missing path in this (tracked) file would "verify" by matching itself.
  const missing = `lib/kb-gaps/${['absent', process.pid, Date.now()].join('-')}.mjs`;
  const c = await checkClaims(`See \`lib/kb-gaps/verify.mjs\` and \`${missing}\`.`);
  assert.equal(c.total, 2);
  assert.equal(c.verified, 1);
  assert.deepEqual(c.stale.map((s) => s.raw), [missing]);
});

test('stampVerification: on the changeset and the entity, questions redacted', () => {
  const c = structuredClone({ ops: [{ type: 'putEntity', entity: { ...entity, metadata: { gapMiner: { runId: 'r' } } } }] });
  stampVerification(c, {
    status: 'verified', reason: 'ok', at: 't',
    questions: [{ question: 'token sk-SECRET', ok: true, injected: true, rank: 1, similarity: 0.9, droppedAt: null }],
    claims: { total: 1, verified: 1, stale: [], failing: [] },
  }, (s) => s.replace(/sk-\w+/, '<REDACTED>'));
  assert.equal(c.verification.status, 'verified');
  assert.equal(c.verification.questions[0].question, 'token <REDACTED>');
  assert.deepEqual(c.verification.claims, { total: 1, verified: 1, failing: [] });
  assert.equal(c.ops[0].entity.metadata.gapMiner.verification, 'verified');
});

test('git-ignored paths (build output) do not fail a draft; tracked-looking ones do', async () => {
  assert.equal(gitIgnored(process.cwd(), 'integrations/unified-viewer/dist/'), true);
  assert.equal(gitIgnored(process.cwd(), 'lib/kb-gaps/gone.mjs'), false);
  const claims = async () => ({ total: 3, verified: 1, stale: [{ raw: 'integrations/unified-viewer/dist/', type: 'PATH' }, { raw: '.data/retrieval-captures/run-1.json', type: 'PATH' }] });
  const v = await verifyDraft(add({ question: 'where does the dolt server run?' }), cs, { retrieve: hit(true), claims, cwd: process.cwd() });
  assert.equal(v.status, 'verified');
});
