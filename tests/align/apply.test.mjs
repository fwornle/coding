// lib/align A3: accepted findings carried out — PR, issue, Confluence comment/edit,
// change request — with the outcome recorded on the changeset and in the ledger.

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import express from 'express';
import { GraphKMStore, CurationGate, validatePolicy } from '../../lib/km-core/dist/index.js';
import { createKmCoreRouter } from '../../lib/km-core/dist/api/index.js';
import { placeEdit, planApply, readLedger, runApply, editStorage } from '../../lib/align/apply.mjs';
import { existingChangesets, getSettings, putSettings, recordOutcome, submitRun } from '../../lib/align/changesets.mjs';
import { effectiveActions, parseConfig, replaceActionsBlock } from '../../lib/align/config.mjs';

const require = createRequire(import.meta.url);
const yaml = require('../../lib/features/vendor/js-yaml.cjs');
const REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@x', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@x' } });

describe('placeEdit', () => {
  const text = '# Jobs\n\nSubmit jobs with `POST /v1/jobs`.\nThey run for an hour.\n';
  test('the quote verbatim, once', () => {
    assert.deepEqual(placeEdit(text, { current: 'They run for an hour.', proposed: 'They run for two hours.' }),
      { text: '# Jobs\n\nSubmit jobs with `POST /v1/jobs`.\nThey run for two hours.\n', how: 'replaced the quote' });
  });
  test('a quote the model normalised: the quoted lines, when the quote covers them', () => {
    const r = placeEdit(text, { current: 'Submit jobs with POST /v1/jobs.', proposed: 'Submit jobs with `POST /v2/jobs`.', original: text, lines: [3, 3] });
    assert.equal(r.how, 'replaced the quoted lines');
    assert.match(r.text, /^Submit jobs with `POST \/v2\/jobs`\.$/m);
  });
  test('ambiguous or gone: an error, never a guess', () => {
    assert.match(placeEdit('a x a', { current: 'a', proposed: 'b' }).error, /more than once/);
    assert.match(placeEdit(text, { current: 'Jobs never expire.', proposed: 'x' }).error, /not in the file/);
    assert.match(placeEdit(text, { current: 'They run for a day', proposed: 'x', original: text, lines: [4, 4] }).error, /covers only part of lines 4–4/);
  });
  test('an addition goes after the quoted lines when they are still there, else at the end', () => {
    assert.equal(placeEdit(text, { current: '', proposed: 'New.', original: text, lines: [1, 1] }).text, '# Jobs\n\nNew.\n\nSubmit jobs with `POST /v1/jobs`.\nThey run for an hour.\n');
    const end = placeEdit(text, { current: '', proposed: 'New.' });
    assert.equal(end.text, `${text.trimEnd()}\n\nNew.\n`);
    assert.match(end.how, /move it/);
  });
});

describe('config: actions in force', () => {
  const cfg = parseConfig('sources: [{ id: p, kind: pack, repo: . }]\nchecks: [{ target: p, against: [p] }]\nactions:\n  pack: { default: issue }\n');
  test('align.yaml until the KB has valid settings; the KB\'s then win; invalid ones are ignored with the reason', () => {
    assert.equal(effectiveActions(cfg, null).actions.pack.default, 'issue');
    const kb = effectiveActions(cfg, { by: 'frank', at: 't', settings: { actions: { pack: { default: 'draft-pr' } } } });
    assert.equal(kb.actions.pack.default, 'draft-pr');
    assert.equal(kb.actions.confluence.default, 'comment'); // defaults filled
    assert.match(kb.from, /set by frank/);
    const bad = effectiveActions(cfg, { settings: { actions: { pack: { default: 'delete-repo' } } } });
    assert.equal(bad.actions.pack.default, 'issue');
    assert.match(bad.errors[0], /action must be one of/);
  });
  test('--pull rewrites only the actions block', () => {
    const t = 'workdir: x\n# what accepting does\nactions:\n  pack: { default: issue }\n\n# judging\njudge: { readings: 1 }\n';
    assert.equal(replaceActionsBlock(t, { pack: { default: 'none' } }), 'workdir: x\n# what accepting does\nactions:\n  pack: {default: none}\n\n# judging\njudge: { readings: 1 }\n');
  });
});

// ------------------------------------------------------------ fixtures

const side = (role, source, sourceKind, itemId, quote, extra = {}) => ({ role, source, sourceKind, itemId, title: itemId.split(':').pop(), url: `https://x/${itemId}`, locator: {}, quote, quoteVerified: true, ...extra });

function changeset(id, { edits, kind = 'outdated', status = 'accepted', outcomes } = {}) {
  return {
    id, source: 'source-alignment', kind: 'source-edit', status, ops: [],
    sourceEdits: edits, outcomes,
    review: { by: 'frank', note: 'agreed' },
    finding: { id: `f-${id}`, kind, topic: 'behaviour', priority: 'P1', supports: { side: 'confluence', reason: 'v1 was removed' },
      sides: [side('target', 'pack', 'pack', 'pack:jobs.md', 'POST /v1/jobs'), side('other', 'conf', 'confluence', 'conf:1761176449', 'POST /v2/jobs')] },
  };
}

const packEdit = (current, proposed, locator = {}) => ({ target: { kind: 'pack', source: 'pack', itemId: 'pack:content/jobs.md', title: 'content/jobs.md', url: 'https://x/jobs', locator: { path: 'content/jobs.md', ...locator } }, current, proposed, action: 'pull-request' });
const confEdit = (current, proposed) => ({ target: { kind: 'confluence', source: 'conf', itemId: 'conf:1761176449', title: 'Jobs', url: 'https://c/p', locator: { pageId: '1761176449' } }, current, proposed, action: 'comment' });

describe('planApply', () => {
  const cfg = parseConfig('workdir: w\nsources: [{ id: pack, kind: pack, repo: . }, { id: conf, kind: confluence, pages: ["1"] }]\nchecks: [{ target: pack, against: [conf] }]\nactions:\n  pack: { default: pull-request, contradiction: issue }\n');
  test('accepted edits only, with the action configured now; done/skipped never again; failed only with retry', () => {
    const list = [
      changeset('a', { edits: [packEdit('x', 'y'), confEdit('p', 'q')] }),
      changeset('b', { edits: [packEdit('x', 'y')], kind: 'contradiction' }),
      changeset('c', { edits: [packEdit('x', 'y')], status: 'held' }),
      changeset('d', { edits: [] }),
      changeset('e', { edits: [packEdit('x', 'y')], outcomes: [{ edit: 0, status: 'done', at: '1' }] }),
      changeset('f', { edits: [packEdit('x', 'y')], outcomes: [{ edit: 0, status: 'failed', at: '1' }] }),
    ];
    const { tasks, settled } = planApply(cfg, list);
    assert.deepEqual(tasks.map((t) => [t.cs.id, t.i, t.action]), [['a', 0, 'pull-request'], ['a', 1, 'comment'], ['b', 0, 'issue'], ['d', -1, 'none']]);
    assert.deepEqual(settled.map((s) => s.cs.id), ['e', 'f']);
    assert.deepEqual(planApply(cfg, list, { retry: true }).tasks.map((t) => t.cs.id).at(-1), 'f');
    assert.deepEqual(planApply(cfg, list, { ledger: { a: { 0: { status: 'done', at: '2' } } } }).tasks.map((t) => `${t.cs.id}${t.i}`), ['a1', 'b0', 'd-1']);
    assert.deepEqual(planApply(cfg, list, { actions: { ...cfg.actions, pack: { default: 'none' } } }).tasks.map((t) => t.action).slice(0, 3), ['none', 'comment', 'none']);
    assert.deepEqual(planApply(cfg, list, { only: 'conf' }).tasks.map((t) => `${t.cs.id}${t.i}`), ['a1', 'd-1']);
  });
});

describe('runApply', () => {
  let tmp; let origin; let clone; let cfg; let calls; let run;

  before(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'align-apply-'));
    origin = path.join(tmp, 'origin.git');
    clone = path.join(tmp, 'pack');
    execFileSync('git', ['init', '--quiet', '--bare', '-b', 'main', origin]);
    execFileSync('git', ['clone', '--quiet', origin, clone]);
    fs.mkdirSync(path.join(clone, 'content'));
    fs.writeFileSync(path.join(clone, 'content/jobs.md'), '# Jobs\n\nSubmit jobs with `POST /v1/jobs`.\nThey run for an hour.\n');
    git(clone, 'add', '.'); git(clone, 'commit', '--quiet', '-m', 'init'); git(clone, 'push', '--quiet', 'origin', 'HEAD:main');
    git(clone, 'remote', 'set-head', 'origin', 'main');
    cfg = parseConfig(`workdir: ${tmp}/w\nsources: [{ id: pack, kind: pack, repo: ${clone} }, { id: conf, kind: confluence, pages: ["1761176449"] }]\nchecks: [{ target: pack, against: [conf] }]\n`);
    calls = [];
    // Real git; gh and confcli are faked.
    run = (cmd, args, opts = {}) => {
      calls.push({ cmd, args, input: opts.input, cwd: opts.cwd });
      if (cmd === 'gh' && args[0] === 'pr') return { code: 0, stdout: 'https://g/pack/pull/7\n', stderr: '' };
      if (cmd === 'gh' && args[0] === 'issue') return { code: 0, stdout: 'https://g/pack/issues/3\n', stderr: '' };
      if (cmd === 'confcli' && args[0] === 'comment') return { code: 0, stdout: JSON.stringify({ id: '9', _links: { base: 'https://c', webui: '/p?focusedCommentId=9' } }), stderr: '' };
      if (cmd === 'confcli' && args[0] === 'get') return { code: 0, stdout: JSON.stringify({ body: { storage: { value: '<p>Jobs run for <strong>an</strong> hour.</p><p>Use POST /v1/jobs &amp; poll.</p>' } } }), stderr: '' };
      if (cmd === 'confcli' && args[0] === 'update') {
        calls.at(-1).body = fs.readFileSync(args[args.indexOf('--file') + 1], 'utf8');
        return { code: 0, stdout: JSON.stringify({ _links: { base: 'https://c', webui: '/p' }, version: { number: 5 } }), stderr: '' };
      }
      const r = spawnSync(cmd, args, { cwd: opts.cwd, input: opts.input, encoding: 'utf8' });
      return { code: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
    };
  });

  after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  test('pull-request: one branch for the source, the placeable edits applied, the rest listed in the PR', async () => {
    const recorded = [];
    const tasks = [
      { cs: changeset('a', { edits: [packEdit('They run for an hour.', 'They run for two hours.')] }), i: 0, action: 'pull-request', source: 'pack' },
      { cs: changeset('b', { edits: [packEdit('Jobs never expire.', 'Jobs expire.')] }), i: 0, action: 'pull-request', source: 'pack' },
    ];
    tasks.forEach((t) => { t.edit = t.cs.sourceEdits[0]; });
    const results = await runApply(cfg, tasks, { run, record: async (cs, o) => recorded.push([cs.id, o]), now: new Date('2026-12-14T15:00:00Z') });
    assert.deepEqual(results.map((r) => [r.t.cs.id, r.status, r.ref]), [['a', 'done', 'https://g/pack/pull/7'], ['b', 'failed', 'https://g/pack/pull/7']]);
    assert.match(results[1].error, /not in the file.*listed in the PR/);
    const branch = 'align/pack-202612141500';
    assert.match(git(origin, 'show', `${branch}:content/jobs.md`), /They run for two hours\./);
    const pr = calls.find((c) => c.cmd === 'gh' && c.args[0] === 'pr');
    assert.deepEqual(pr.args.slice(0, 6), ['pr', 'create', '--base', 'main', '--head', branch]);
    assert.ok(!pr.args.includes('--draft'));
    assert.match(pr.input, /### content\/jobs.md — replaced the quote/);
    assert.match(pr.input, /Not applied automatically[\s\S]*Jobs never expire/);
    assert.match(pr.input, /Because conf says \(\[1761176449\]\(https:\/\/x\/conf:1761176449\)\)/);
    assert.deepEqual(recorded.map(([id, o]) => [id, o.edit, o.action, o.status]), [['a', 0, 'pull-request', 'done'], ['b', 0, 'pull-request', 'failed']]);
    assert.equal(readLedger(cfg).a[0].ref, 'https://g/pack/pull/7');
    assert.equal(git(clone, 'worktree', 'list').trim().split('\n').length, 1); // worktree removed
  });

  test('issue, comment, page edit, change request, none', async () => {
    calls.length = 0;
    const mk = (id, edit, action) => ({ cs: changeset(id, { edits: [edit] }), i: 0, edit, action, source: edit.target.source });
    const tasks = [
      mk('i', packEdit('x', 'y'), 'issue'),
      mk('c', confEdit('POST /v1/jobs', 'POST /v2/jobs'), 'comment'),
      mk('e', confEdit('Use POST /v1/jobs & poll.', 'Use POST /v2/jobs & poll.'), 'edit'),
      mk('m', confEdit('Jobs run for an hour.', 'Jobs run for two hours.'), 'edit'),
      mk('r', packEdit('x', 'y'), 'change-request'),
      { cs: changeset('u', { edits: [] }), i: -1, edit: null, action: 'none', source: null },
      mk('w', confEdit('x', 'y'), 'pull-request'),
    ];
    const results = await runApply(cfg, tasks, { run, now: new Date('2026-12-14T15:00:00Z') });
    const by = Object.fromEntries(results.map((r) => [r.t.cs.id, r]));
    assert.equal(by.i.ref, 'https://g/pack/issues/3');
    assert.match(calls.find((c) => c.args[0] === 'issue').args.join(' '), /\[align\] P1 outdated \(behaviour\) in content\/jobs.md: v1 was removed/);
    assert.equal(by.c.ref, 'https://c/p?focusedCommentId=9');
    const comment = calls.find((c) => c.args[0] === 'comment').args;
    assert.deepEqual(comment.slice(0, 4), ['comment', '1761176449', '--storage', '--raw']);
    assert.match(comment.at(-1), /<blockquote><p>POST \/v1\/jobs<\/p><\/blockquote>/);
    assert.equal(by.e.status, 'done');
    assert.equal(by.e.ref, 'https://c/p?version=5');
    assert.equal(calls.find((c) => c.args[0] === 'update').body, '<p>Jobs run for <strong>an</strong> hour.</p><p>Use POST /v2/jobs &amp; poll.</p>');
    assert.equal(by.m.status, 'failed'); // markup inside the text: not placed
    assert.match(by.m.error, /formatting inside the text/);
    assert.equal(by.r.status, 'done');
    assert.match(fs.readFileSync(by.r.ref, 'utf8'), /# Change requests for pack[\s\S]*Accepted by frank — agreed/);
    assert.deepEqual([by.u.status, by.u.error], ['skipped', 'undecided: no edit was proposed']);
    assert.match(by.w.error, /pull-request is for git sources; conf is Confluence/);
  });

  test('editStorage escapes what it quotes', () => {
    const cs = changeset('x', { edits: [confEdit('a < b & "c"', 'd')] });
    assert.match(editStorage(cs, cs.sourceEdits[0]), /a &lt; b &amp; &quot;c&quot;/);
  });
});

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
      sides: [side('target', 'pack', 'pack', 'pack:jobs.md', 'POST /v1/jobs'), side('other', 'conf', 'confluence', 'conf:1', 'POST /v2/jobs')],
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
