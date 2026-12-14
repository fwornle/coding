// lib/align A2: findings → source-edit changesets in a KB, reviewed, exported.
// A real km-core gate and API in-process, with coding's curation policy.

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import express from 'express';
import { GraphKMStore, CurationGate, validatePolicy } from '../../lib/km-core/dist/index.js';
import { createKmCoreRouter } from '../../lib/km-core/dist/api/index.js';
import { changeRequests, changesetFor, existingChangesets, getSettings, putSettings, recordOutcome, submitRun, withdrawResolved } from '../../lib/align/changesets.mjs';
import { planApply } from '../../lib/align/apply.mjs';
import { parseConfig } from '../../lib/align/config.mjs';
import { alignmentStats } from '../../lib/align/precision.mjs';

const require = createRequire(import.meta.url);
const yaml = require('../../lib/features/vendor/js-yaml.cjs');
const REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');

const side = (role, source, sourceKind, itemId, quote, extra = {}) => ({
  role, source, sourceKind, itemId, title: itemId.split(':').pop(), url: `https://x/${itemId}`, locator: {}, quote, quoteVerified: true, ...extra,
});

const DOC = {
  run: { id: 'run-1', startedAt: '2026-12-14T10:00:00.000Z', judge: { process: 'source-alignment' } },
  findings: [
    {
      id: 'f-outdated', kind: 'outdated', topic: 'behaviour', priority: 'P1', status: 'new', dismissed: false,
      sides: [side('target', 'pack', 'pack', 'pack:jobs.md', 'POST /v1/jobs'), side('other', 'confluence', 'confluence', 'confluence:1761176449', 'POST /v2/jobs')],
      supports: { side: 'confluence', reason: 'v1 was removed', by: 'judge' },
      proposal: [{ source: 'pack', sourceKind: 'pack', itemId: 'pack:jobs.md', current: 'POST /v1/jobs', proposed: 'POST /v2/jobs', action: 'pull-request' }],
      readings: { first: { supports: 'other', reason: 'v1 was removed' }, second: { real: true, supports: 'other', reason: 'r' }, agree: true },
    },
    {
      id: 'f-undecided', kind: 'contradiction', topic: 'behaviour', priority: 'P2', status: 'new', dismissed: false,
      sides: [side('target', 'pack', 'pack', 'pack:retention.md', 'never deleted'), side('other', 'confluence', 'confluence', 'confluence:1840603540', 'bypasses retention')],
      supports: { side: 'undecided', reason: 'readings disagree', by: 'judge' },
      proposal: [],
      readings: { first: { supports: 'other', reason: 'x' }, second: { real: true, supports: 'target', reason: 'y' }, agree: false },
    },
    {
      id: 'f-dismissed', kind: 'contradiction', topic: 'concept', priority: 'P3', status: 'new', dismissed: true,
      sides: [side('target', 'pack', 'pack', 'pack:a.md', 'a')], supports: { side: 'undecided', reason: '', by: 'judge' }, proposal: [],
      readings: { first: { supports: 'undecided', reason: '' }, second: { real: false, supports: 'undecided', reason: 'compatible' }, agree: false },
    },
  ],
};

describe('changesetFor', () => {
  test('a finding with a proposal: one source edit, grouped by the source to change, evidence on both sides', () => {
    const cs = changesetFor(DOC, DOC.findings[0]);
    assert.equal(cs.kind, 'source-edit');
    assert.equal(cs.groupId, 'align:run-1:pack');
    assert.deepEqual(cs.sourceEdits.map((e) => [e.target.source, e.current, e.proposed, e.action]), [['pack', 'POST /v1/jobs', 'POST /v2/jobs', 'pull-request']]);
    assert.deepEqual(cs.evidence.map((e) => e.ref), ['https://x/pack:jobs.md', 'https://x/confluence:1761176449']);
    assert.match(cs.rationale, /^P1 outdated \(behaviour\) in "jobs.md": evidence supports confluence/);
    assert.equal(cs.finding.readings.agree, true);
  });

  test('an undecided finding goes in with no edits, for an owner to choose', () => {
    const cs = changesetFor(DOC, DOC.findings[1]);
    assert.deepEqual(cs.sourceEdits, []);
    assert.equal(cs.groupId, 'align:run-1:undecided');
    assert.match(cs.rationale, /undecided — an owner has to choose/);
  });
});

describe('against a km-core API with coding\'s policy', () => {
  let tmp; let store; let gate; let server; let url;

  before(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'align-kb-'));
    store = new GraphKMStore({ dbPath: path.join(tmp, 'db'), exportDir: path.join(tmp, 'ex'), debounceMs: 0 });
    await store.open();
    const policy = validatePolicy(yaml.load(fs.readFileSync(path.join(REPO, 'config/curation-policy.yaml'), 'utf8')));
    gate = new CurationGate(store, { policy, trust: false });
    const app = express();
    app.use(express.json({ limit: '5mb' }));
    const r = express.Router();
    createKmCoreRouter(store, r, { curation: gate });
    app.use('/api/v1', r);
    await new Promise((res) => { server = app.listen(0, '127.0.0.1', res); });
    url = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    await new Promise((res) => server.close(res));
    await store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  test('submit holds every live finding, skips dismissed; a second run adds nothing; export after accept', async () => {
    const entitiesBefore = (await store.allEntities()).length;
    const first = await submitRun(DOC, { kbUrl: url });
    assert.deepEqual(first.map((r) => r.result), ['held', 'held', 'dismissed']);

    const again = await submitRun({ ...DOC, run: { ...DOC.run, id: 'run-2' } }, { kbUrl: url });
    assert.deepEqual(again.map((r) => r.result), ['exists (held)', 'exists (held)', 'dismissed']);

    const [outdated, undecided] = first.map((r) => r.changeset);
    assert.equal((await gate.accept(outdated, 'frank', 'agreed with the PO')).status, 'accepted');
    await gate.reject(undecided, 'frank', 'not a contradiction');
    assert.equal((await store.allEntities()).length, entitiesBefore); // nothing touched the graph

    const after_ = await submitRun(DOC, { kbUrl: url });
    assert.deepEqual(after_.map((r) => r.result), ['exists (accepted)', 'exists (rejected)', 'dismissed']);

    const all = await existingChangesets(url);
    const docs = changeRequests(all.filter((cs) => cs.status === 'accepted'));
    assert.deepEqual(Object.keys(docs), ['pack']);
    assert.match(docs.pack, /## jobs.md/);
    assert.match(docs.pack, /Now:\n\n> POST \/v1\/jobs/);
    assert.match(docs.pack, /Proposed:\n\n> POST \/v2\/jobs/);
    assert.match(docs.pack, /Because confluence says \(https:\/\/x\/confluence:1761176449\)/);
    assert.match(docs.pack, /Accepted by frank — agreed with the PO\./);

    // precision from those two decisions (A4)
    const stats = alignmentStats(all);
    assert.deepEqual([stats.total, stats.accepted, stats.rejected, stats.held, stats.precision], [2, 1, 1, 0, 0.5]);
    assert.equal(stats.outcomes.waiting, 1); // the accepted edit, not yet carried out
    assert.ok(stats.lastDecidedAt);
  });

  test('submit withdraws held findings a later run reports resolved or covered; a decided one is left alone', async () => {
    const mk = (id) => ({ ...DOC.findings[0], id, rawId: id });
    const run1 = { ...DOC, run: { ...DOC.run, id: 'w1' }, findings: [mk('w-a'), mk('w-b'), mk('w-c'), mk('w-d')] };
    const ids = Object.fromEntries((await submitRun(run1, { kbUrl: url })).map((r) => [r.finding, r.changeset]));
    await gate.accept(ids['w-d'], 'frank');
    const run2 = {
      ...DOC, run: { ...DOC.run, id: 'w2' },
      findings: [{ ...mk('w-b'), covers: ['w-c'] }],
      resolved: [mk('w-a'), mk('w-d')],
    };
    const dry = await withdrawResolved(run2, { kbUrl: url, dryRun: true });
    assert.deepEqual(dry.map((r) => [r.finding, r.result]), [['w-a', 'would withdraw'], ['w-c', 'would withdraw']]);
    const done = await withdrawResolved(run2, { kbUrl: url });
    assert.deepEqual(done.map((r) => r.result), ['withdrawn', 'withdrawn']);
    const a = await gate.get(ids['w-a']);
    assert.equal(a.status, 'discarded');
    assert.match(a.review.note, /resolved in run w2/);
    assert.match((await gate.get(ids['w-c'])).review.note, /covered in run w2 by finding w-b/);
    assert.equal((await gate.get(ids['w-d'])).status, 'accepted');
    assert.equal(alignmentStats(await existingChangesets(url)).rejected, 1); // the earlier test's reject only
  });

  test('a KB without changesets is named as such', async () => {
    const app = express();
    const bare = await new Promise((res) => { const s = app.listen(0, '127.0.0.1', () => res(s)); });
    await assert.rejects(existingChangesets(`http://127.0.0.1:${bare.address().port}`), /records no changesets/);
    await new Promise((res) => bare.close(res));
  });
});

// A3/A4: outcomes and producer settings (km-core ≥ 0.2.4), moved from apply.test.mjs
const kbSide = (role, source, sourceKind, itemId, quote) => ({ role, source, sourceKind, itemId, title: itemId.split(':').pop(), url: `https://x/${itemId}`, locator: {}, quote, quoteVerified: true });

describe('against a km-core API (≥ 0.2.4): outcomes and settings', () => {
  let tmp; let store; let gate; let server; let url;

  before(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'align-apply-kb-'));
    store = new GraphKMStore({ dbPath: path.join(tmp, 'db'), exportDir: path.join(tmp, 'ex'), debounceMs: 0 });
    await store.open();
    const policy = validatePolicy(yaml.load(fs.readFileSync(path.join(REPO, 'config/curation-policy.yaml'), 'utf8')));
    gate = new CurationGate(store, { policy, trust: false });
    const app = express();
    app.use(express.json({ limit: '5mb' }));
    const r = express.Router();
    createKmCoreRouter(store, r, { curation: gate });
    app.use('/api/v1', r);
    await new Promise((res) => { server = app.listen(0, '127.0.0.1', res); });
    url = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    await new Promise((res) => server.close(res));
    await store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  test('the config button\'s settings round-trip; an outcome lands on the changeset and settles the plan', async () => {
    assert.equal(await getSettings(url), null);
    await putSettings(url, { actions: { pack: { default: 'draft-pr' } } }, 'frank');
    assert.equal((await getSettings(url)).settings.actions.pack.default, 'draft-pr');

    const doc = { run: { id: 'r1', startedAt: '2026-12-14T10:00:00Z', judge: {} }, findings: [{
      id: 'f1', kind: 'outdated', topic: 'behaviour', priority: 'P1', status: 'new', dismissed: false,
      sides: [kbSide('target', 'pack', 'pack', 'pack:jobs.md', 'POST /v1/jobs'), kbSide('other', 'conf', 'confluence', 'conf:1', 'POST /v2/jobs')],
      supports: { side: 'conf', reason: 'r', by: 'judge' },
      proposal: [{ source: 'pack', sourceKind: 'pack', itemId: 'pack:jobs.md', current: 'POST /v1/jobs', proposed: 'POST /v2/jobs', action: 'pull-request' }],
      readings: { first: {}, second: {}, agree: true },
    }] };
    const [{ changeset: id }] = await submitRun(doc, { kbUrl: url });
    await gate.accept(id, 'frank');
    await recordOutcome(url, id, { edit: 0, action: 'draft-pr', status: 'done', ref: 'https://g/pull/1', by: 'align' });
    const [cs] = await existingChangesets(url);
    assert.deepEqual(cs.outcomes.map((o) => [o.status, o.ref, o.by]), [['done', 'https://g/pull/1', 'align']]);
    const cfg = parseConfig('sources: [{ id: pack, kind: pack, repo: . }]\nchecks: [{ target: pack, against: [pack] }]\n');
    assert.equal(planApply(cfg, [cs]).tasks.length, 0);
  });

  test('a KB on km-core 0.2.3 has no settings (null) and says so for outcomes', async () => {
    const app = express();
    app.use(express.json());
    // 0.2.3: /changesets/:id answers, `settings` read as an id.
    app.get('/api/v1/changesets/:id', (req, res) => res.status(404).json({ success: false, error: `changeset ${req.params.id} not found` }));
    const old = await new Promise((res) => { const s = app.listen(0, '127.0.0.1', () => res(s)); });
    const u = `http://127.0.0.1:${old.address().port}`;
    assert.equal(await getSettings(u), null);
    await assert.rejects(recordOutcome(u, 'x', { edit: 0, action: 'issue', status: 'done' }), /older than 0\.2\.4/);
    await new Promise((res) => old.close(res));
  });
});
