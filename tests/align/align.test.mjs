// lib/align — source alignment, A1 (.planning/source-alignment.md).

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { actionFor, parseConfig, precedenceChange, validateConfig } from '../../lib/align/config.mjs';
import { confluenceItems, gitItems, globToRegExp, parseConfcliGet, readSnapshot, takeSnapshot } from '../../lib/align/snapshot.mjs';
import { locateQuote } from '../../lib/align/quotes.mjs';
import { buildIndex, citations, contextFor } from '../../lib/align/retrieve.mjs';
import { answersComplete, parseExtract, promptKey } from '../../lib/align/judge.mjs';
import { runChecks } from '../../lib/align/check.mjs';
import { renderMarkdown } from '../../lib/align/report.mjs';

const CFG = `
workdir: .align
sources:
  - { id: confluence-raas, kind: confluence, pages: ['1001'] }
  - { id: pack-raas, kind: pack, repo: ./pack, include: ['content/**/*.md'] }
  - { id: code, kind: code, repo: ./code, ref: main }
checks:
  - { target: pack-raas, against: [confluence-raas, code] }
precedence:
  - { topic: behaviour, prefer: code, reason: the code is what runs }
actions:
  confluence: { contradiction: change-request }
`;

describe('config', () => {
  test('defaults, actions and paths', () => {
    const cfg = parseConfig(CFG, { baseDir: '/base' });
    assert.equal(cfg.workdir, '/base/.align');
    assert.equal(cfg.sources[1].repo, '/base/pack');
    assert.equal(cfg.sources[1].ref, 'HEAD');
    assert.equal(cfg.judge.readings, 2);
    assert.equal(actionFor(cfg, 'confluence', 'contradiction'), 'change-request');
    assert.equal(actionFor(cfg, 'confluence', 'outdated'), 'comment');
    assert.equal(actionFor(cfg, 'pack', 'only-here'), 'pull-request');
  });

  test('every problem is listed', () => {
    const errs = validateConfig({
      sources: [{ id: 'a', kind: 'wiki' }, { id: 'a', kind: 'pack' }],
      checks: [{ target: 'b', against: [] }],
      actions: { pack: { default: 'email' } },
    });
    assert.ok(errs.some((e) => /kind must be one of/.test(e)));
    assert.ok(errs.some((e) => /duplicate id/.test(e)));
    assert.ok(errs.some((e) => /target "b" is not a source id/.test(e)));
    assert.ok(errs.some((e) => /action must be one of/.test(e)));
    assert.throws(() => parseConfig('sources: []'), /invalid align config/);
  });

  test('precedence proposes the side to change, by topic, and never for other topics', () => {
    const cfg = parseConfig(CFG, { baseDir: '/b' });
    const sides = [{ source: 'pack-raas', sourceKind: 'pack' }, { source: 'code', sourceKind: 'code' }];
    assert.deepEqual(precedenceChange(cfg, 'behaviour', sides), { change: 'pack-raas', reason: 'the code is what runs' });
    assert.equal(precedenceChange(cfg, 'concept', sides), null);
  });
});

describe('snapshot', () => {
  test('globs', () => {
    assert.ok(globToRegExp('content/**/*.md').test('content/a/b/c.md'));
    assert.ok(globToRegExp('content/**/*.md').test('content/c.md'));
    assert.ok(!globToRegExp('content/**/*.md').test('other/c.md'));
    assert.ok(globToRegExp('**/*.java').test('Foo.java'));
  });

  test('confcli output keeps code blocks', () => {
    const p = parseConfcliGet('Page:    RaaS API - Job\nID:      1001\nSpace:   orioncn\nVersion: 7\nURL:     https://c/x\nPath:    A > B\n\n--- Content (9 chars) ---\n\nText\n```shell\nrun\n```');
    assert.deepEqual({ id: p.id, version: p.version, path: p.path }, { id: '1001', version: '7', path: 'A > B' });
    assert.match(p.text, /```shell\nrun\n```/);
  });

  test('confluence roots are walked; unreadable pages are reported, not fatal', () => {
    const run = (cmd, args) => {
      if (args[0] === 'children') return JSON.stringify({ results: args[1] === '1' ? [{ id: '2' }, { id: '3' }] : [] });
      if (args[1] === '3') throw new Error('403 forbidden');
      return `Page:    P${args[1]}\nID:      ${args[1]}\nVersion: 1\nURL:     u\n\n--- Content ---\n\nbody ${args[1]}`;
    };
    const errors = [];
    const items = confluenceItems({ id: 'c', kind: 'confluence', roots: ['1'] }, { run, onError: (e) => errors.push(e) });
    assert.deepEqual(items.map((i) => i.id), ['confluence:1', 'confluence:2']);
    assert.match(errors[0], /confluence 3: 403 forbidden/);
  });

  test('git sources are read at a commit, not from the working tree', () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'align-git-'));
    const git = (...a) => execFileSync('git', ['-C', repo, ...a], { encoding: 'utf8' });
    git('init', '-q', '-b', 'main');
    fs.mkdirSync(path.join(repo, 'content'));
    fs.writeFileSync(path.join(repo, 'content/a.md'), 'committed\n');
    fs.writeFileSync(path.join(repo, 'README.md'), 'x\n');
    git('add', '.');
    git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'one');
    git('remote', 'add', 'origin', 'git@example.com:team/pack.git');
    fs.writeFileSync(path.join(repo, 'content/a.md'), 'uncommitted edit\n');
    const { commit, items } = gitItems({ id: 'pack', kind: 'pack', repo, ref: 'HEAD', include: ['content/**/*.md'] });
    assert.equal(items.length, 1);
    assert.equal(items[0].text, 'committed\n');
    assert.equal(items[0].url, `https://example.com/team/pack/blob/${commit}/content/a.md`);
    fs.rmSync(repo, { recursive: true, force: true });
  });
});

describe('quotes', () => {
  test('found across line breaks, emphasis and escapes, with its lines', () => {
    const text = 'Intro\n\nJobs are submitted via **POST /v2/jobs**;\nthe mode is INTERVAL\\_BASED.\nEnd';
    assert.deepEqual(locateQuote(text, 'submitted via POST /v2/jobs; the mode is INTERVAL_BASED'), { found: true, lines: [3, 4] });
    assert.equal(locateQuote(text, 'submitted via POST /v1/jobs').found, false);
    assert.deepEqual(locateQuote(text, ''), { found: true, lines: null });
  });
});

describe('retrieve', () => {
  const items = [
    { id: 'pack:a.md', source: 'pack', sourceKind: 'pack', title: 'a.md', text: 'See https://c/pages/1761176449/RaaS and src/Job.java for job submission retries', locator: { path: 'a.md' } },
    { id: 'confluence:1761176449', source: 'c', sourceKind: 'confluence', title: 'Job', text: 'job page', locator: {} },
    { id: 'confluence:1002', source: 'c', sourceKind: 'confluence', title: 'Retries', text: 'submission retries happen three times', locator: {} },
    { id: 'code:src/Job.java', source: 'code', sourceKind: 'code', title: 'src/Job.java', text: 'class Job {}', locator: { path: 'src/Job.java' } },
    { id: 'confluence:1003', source: 'c', sourceKind: 'confluence', title: 'Unrelated', text: 'cafeteria menu', locator: {} },
  ];
  test('cited pages and files first, then similar ones; unrelated ones left out', () => {
    const cands = items.slice(1);
    assert.deepEqual(citations(items[0], cands), ['confluence:1761176449', 'code:src/Job.java']);
    const ctx = contextFor(buildIndex(items), items[0], cands);
    assert.deepEqual(ctx.ids, ['confluence:1761176449', 'code:src/Job.java', 'confluence:1002']);
  });
});

describe('judge parsing', () => {
  test('unknown kinds dropped, fields defaulted, other id matched by prefix', () => {
    const got = parseExtract('Sure:\n{"findings":[{"kind":"contradiction","target_quote":"t","other_id":"confluence:1001 [confluence: Job]","other_quote":"o","supports":"other","change":"target","proposed_text":"p","priority":"P1"},{"kind":"style"}]}', ['confluence:1001']);
    assert.equal(got.length, 1);
    assert.deepEqual({ otherId: got[0].otherId, topic: got[0].topic, supports: got[0].supports }, { otherId: 'confluence:1001', topic: 'reference', supports: 'other' });
  });
});

// ── a whole run with a scripted model ───────────────────────────────────────

const snapshot = {
  id: 's1',
  items: [
    { id: 'pack-raas:content/jobs.md', source: 'pack-raas', sourceKind: 'pack', title: 'content/jobs.md', url: 'https://g/pack/blob/abc/content/jobs.md', locator: { repo: 'g', commit: 'abc', path: 'content/jobs.md' }, text: '# Jobs\nSubmit jobs with POST /v1/jobs.\nRetries: three.\nCaching is per RPU group.' },
    { id: 'confluence:1001', source: 'confluence-raas', sourceKind: 'confluence', title: 'RaaS API - Job', url: 'https://c/1001', locator: { pageId: '1001', version: '7' }, text: 'Jobs are submitted with POST /v2/jobs. The v1 endpoint was removed.\nRetries: three.' },
    { id: 'code:JobController.java', source: 'code', sourceKind: 'code', title: 'JobController.java', url: 'https://g/code/blob/def/JobController.java', locator: { repo: 'g', commit: 'def', path: 'JobController.java' }, text: '@PostMapping("/v2/jobs")\nsubmit() {}\n// retries: 5' },
  ],
};

function scripted({ extract, reread }) {
  const calls = [];
  const complete = async (messages) => {
    calls.push(messages);
    const sys = messages[0].content;
    if (sys.startsWith('You compare ONE target')) return typeof extract === 'function' ? extract(messages) : extract;
    return typeof reread === 'function' ? reread(messages) : reread;
  };
  return { complete, calls };
}

const EXTRACT = JSON.stringify({
  findings: [
    { kind: 'outdated', topic: 'behaviour', target_quote: 'Submit jobs with POST /v1/jobs.', other_id: 'confluence:1001', other_quote: 'Jobs are submitted with POST /v2/jobs.', supports: 'other', reason: 'v1 was removed', change: 'target', proposed_text: 'Submit jobs with POST /v2/jobs.', priority: 'P1' },
    { kind: 'contradiction', topic: 'behaviour', target_quote: 'Retries: three.', other_id: 'code:JobController.java', other_quote: '// retries: 5', supports: 'undecided', reason: 'a comment is not the behaviour', change: null, proposed_text: 'Retries: five.', priority: 'P2' },
  ],
});

describe('second reading by kind', () => {
  test('missing-here is re-read as "does B lack it", on the whole target, and mapped back', async () => {
    const { rereadMessages, parseReread } = await import('../../lib/align/judge.mjs');
    const target = { id: 't', sourceKind: 'pack', title: 't', text: 'line\n'.repeat(60) + 'END' };
    const other = { id: 'o', sourceKind: 'confluence', title: 'o', text: 'The flag defaults to false.' };
    const m = rereadMessages({ kind: 'missing-here', other, otherQuote: 'The flag defaults to false.', otherLines: [1, 1], target, targetQuote: '', targetLines: null });
    assert.match(m[0].content, /may lack a fact/);
    assert.match(m[1].content, /END/); // the whole target, not its head
    // "B should add it" = the evidence supports the other side
    assert.equal(parseReread('{"real":true,"supports":"B","reason":"r"}', 'missing-here').supports, 'other');
    assert.equal(parseReread('{"real":true,"supports":"B","reason":"r"}', 'contradiction').supports, 'target');
    const c = rereadMessages({ kind: 'contradiction', other, otherQuote: 'x', otherLines: null, target, targetQuote: 'y', targetLines: null });
    assert.match(c[0].content, /incompatible/);
  });
});

describe('runChecks', () => {
  const cfg = parseConfig(CFG, { baseDir: '/b' });

  test('two readings: agreement, precedence for the undecided one, locators and actions', async () => {
    const { complete, calls } = scripted({
      extract: EXTRACT,
      // Reading 2 shows the other side as A: "A" = other.
      reread: (m) => (m[1].content.includes('Passage: Jobs are submitted') ? '{"real":true,"supports":"A","reason":"v2 only"}' : '{"real":true,"supports":"undecided","reason":"cannot tell"}'),
    });
    const doc = await runChecks(cfg, snapshot, { complete });
    assert.equal(calls.length, 3); // one extract, two re-reads
    const [v1, retries] = doc.findings;
    assert.equal(v1.readings.agree, true);
    assert.equal(v1.supports.side, 'confluence-raas');
    assert.deepEqual(v1.proposal.map((p) => [p.source, p.action]), [['pack-raas', 'pull-request']]);
    assert.deepEqual(v1.sides[0].locator.lines, [2, 2]);
    assert.equal(v1.sides[0].url, 'https://g/pack/blob/abc/content/jobs.md#L2');
    assert.ok(v1.sides.every((s) => s.quoteVerified));
    // undecided by the judge → precedence (behaviour: prefer code) says change the pack
    assert.equal(retries.supports.by, 'precedence');
    assert.deepEqual(retries.proposal.map((p) => p.source), ['pack-raas']);
    assert.ok(doc.findings.every((f) => f.status === 'new'));
  });

  test('a finding the second reading calls not real is dismissed; disagreeing readings make it undecided', async () => {
    const { complete } = scripted({
      extract: EXTRACT,
      reread: (m) => (m[1].content.includes('Passage: Jobs are submitted') ? '{"real":true,"supports":"B","reason":"pack is right"}' : '{"real":false,"supports":"undecided","reason":"compatible"}'),
    });
    const cfgNoPrec = { ...cfg, precedence: [] };
    const doc = await runChecks(cfgNoPrec, snapshot, { complete });
    const [v1, retries] = doc.findings;
    assert.equal(v1.readings.agree, false);
    assert.equal(v1.supports.side, 'undecided');
    assert.equal(retries.dismissed, true);
  });

  test('one reading undecided: the decided one gives the side, marked as one reading', async () => {
    const { complete } = scripted({ extract: EXTRACT, reread: '{"real":true,"supports":"undecided","reason":"cannot tell"}' });
    const doc = await runChecks({ ...cfg, precedence: [] }, snapshot, { complete });
    const [v1] = doc.findings;
    assert.equal(v1.readings.agree, false);
    assert.deepEqual([v1.supports.side, v1.supports.by], ['confluence-raas', 'one-reading']);
  });

  test('a failed call leaves the item pending and the run goes on', async () => {
    const { complete } = scripted({ extract: () => { throw new Error('proxy down'); }, reread: '' });
    const doc = await runChecks(cfg, snapshot, { complete });
    assert.deepEqual(doc.pending, [{ target: 'pack-raas:content/jobs.md', stage: 'extract', error: 'proxy down' }]);
    assert.equal(doc.findings.length, 0);
  });

  test('against the previous run: still open, new, resolved', async () => {
    const first = await runChecks(cfg, snapshot, { complete: scripted({ extract: EXTRACT, reread: '{"real":true,"supports":"A","reason":"r"}' }).complete });
    const onlyV1 = JSON.stringify({ findings: [JSON.parse(EXTRACT).findings[0]] });
    // --full: the same texts would otherwise reuse the first run's answers
    const second = await runChecks(cfg, snapshot, { complete: scripted({ extract: onlyV1, reread: '{"real":true,"supports":"A","reason":"r"}' }).complete, previous: first, full: true });
    assert.equal(second.findings[0].status, 'still-open');
    assert.equal(second.resolved.length, 1);
    assert.equal(second.resolved[0].kind, 'contradiction');
  });

  const rereadA = (m) => (m[1].content.includes('Passage: Jobs are submitted') ? '{"real":true,"supports":"A","reason":"v2 only"}' : '{"real":true,"supports":"undecided","reason":"cannot tell"}');

  test('incremental: nothing changed → no model call, same findings, still open', async () => {
    const first = await runChecks(cfg, snapshot, { complete: scripted({ extract: EXTRACT, reread: rereadA }).complete });
    assert.deepEqual(first.run.units, { total: 1, reused: 0, judged: 1, full: false });
    const again = scripted({ extract: () => { throw new Error('must not be asked'); }, reread: () => { throw new Error('must not be asked'); } });
    const second = await runChecks(cfg, snapshot, { complete: again.complete, previous: first });
    assert.equal(again.calls.length, 0);
    assert.deepEqual(second.run.units, { total: 1, reused: 1, judged: 0, full: false });
    assert.deepEqual(second.findings.map((f) => [f.id, f.status, f.supports.side]), first.findings.map((f) => [f.id, 'still-open', f.supports.side]));
    assert.equal(second.resolved.length, 0);
    // a finding names the unit and the texts it rests on
    const [v1] = second.findings;
    assert.equal(v1.dependsOn.unit, second.checked[0].key);
    assert.deepEqual(Object.keys(v1.dependsOn.items), ['pack-raas:content/jobs.md', 'confluence:1001']);
  });

  test('incremental: a changed context text, judge setting or --full re-judges; config is applied to reused answers', async () => {
    const first = await runChecks(cfg, snapshot, { complete: scripted({ extract: EXTRACT, reread: rereadA }).complete });
    const edited = { ...snapshot, items: snapshot.items.map((i) => (i.id === 'code:JobController.java' ? { ...i, text: `${i.text}\n// retries: 6` } : i)) };
    for (const [c, snap, opts] of [[cfg, edited, {}], [{ ...cfg, judge: { ...cfg.judge, complexity: 'low' } }, snapshot, {}], [cfg, snapshot, { full: true }]]) {
      const s = scripted({ extract: EXTRACT, reread: rereadA });
      const doc = await runChecks(c, snap, { complete: s.complete, previous: first, ...opts });
      assert.equal(s.calls.length, 3);
      assert.equal(doc.run.units.reused, 0);
    }
    // precedence is not part of the key: reused answers, new direction
    const s = scripted({ extract: EXTRACT, reread: rereadA });
    const noPrec = await runChecks({ ...cfg, precedence: [] }, snapshot, { complete: s.complete, previous: first });
    assert.equal(s.calls.length, 0);
    assert.equal(noPrec.findings[1].supports.by, 'judge');
    assert.deepEqual(noPrec.findings[1].proposal, []);
  });

  test('incremental: a unit with a failed call is asked again', async () => {
    let n = 0;
    const flaky = scripted({ extract: EXTRACT, reread: (m) => { if (n++ === 0) throw new Error('proxy blip'); return rereadA(m); } });
    const first = await runChecks(cfg, snapshot, { complete: flaky.complete });
    assert.equal(first.checked[0].complete, false);
    const s = scripted({ extract: EXTRACT, reread: rereadA });
    const second = await runChecks(cfg, snapshot, { complete: s.complete, previous: first });
    assert.equal(s.calls.length, 3);
    assert.equal(second.pending.length, 0);
  });

  test('identity: a re-worded finding the judge calls the same issue keeps its id; later runs carry it without asking', async () => {
    const one = { ...cfg, judge: { ...cfg.judge, readings: 1 } };
    const first = await runChecks(one, snapshot, { complete: scripted({ extract: EXTRACT, reread: '' }).complete });
    const [v1, retries] = first.findings;
    // a fresh judgment words the v1 quote differently → another raw id
    const reworded = JSON.parse(EXTRACT);
    reworded.findings[0].target_quote = 'Submit jobs with POST /v1/jobs';
    const asked = [];
    const s = scripted({ extract: JSON.stringify(reworded), reread: (m) => { asked.push(m[0].content); return '{"same":true,"reason":"both: v1 endpoint"}'; } });
    const second = await runChecks(one, snapshot, { complete: s.complete, previous: first, full: true });
    assert.equal(asked.length, 1);
    assert.match(asked[0], /SAME issue/);
    assert.equal(second.findings[0].id, v1.id);
    assert.notEqual(second.findings[0].rawId, v1.rawId);
    assert.deepEqual(second.findings.map((f) => f.status), ['still-open', 'still-open']);
    assert.equal(second.resolved.length, 0);
    assert.equal(second.findings[1].id, retries.id); // same raw id: no call
    // next run reuses the answers: same raw id → the carried id, nothing asked
    const t = scripted({ extract: () => { throw new Error('no'); }, reread: () => { throw new Error('no'); } });
    const third = await runChecks(one, snapshot, { complete: t.complete, previous: second });
    assert.equal(t.calls.length, 0);
    assert.equal(third.findings[0].id, v1.id);
  });

  test('identity: one new finding covering two earlier ones keeps the first id; the second is covered, not resolved', async () => {
    const one = { ...cfg, judge: { ...cfg.judge, readings: 1 } };
    const two = JSON.parse(EXTRACT);
    two.findings[1] = { ...two.findings[0], target_quote: 'Submit jobs', other_quote: 'Jobs are submitted' };
    const first = await runChecks(one, snapshot, { complete: scripted({ extract: JSON.stringify(two), reread: '' }).complete });
    const merged = { findings: [{ ...two.findings[0], target_quote: 'Submit jobs with POST /v1/jobs' }] };
    const second = await runChecks(one, snapshot, { complete: scripted({ extract: JSON.stringify(merged), reread: '{"same":true,"reason":"covers it"}' }).complete, previous: first, full: true });
    assert.equal(second.findings[0].id, first.findings[0].id);
    assert.deepEqual(second.findings[0].covers, [first.findings[1].id]);
    assert.equal(second.resolved.length, 0);
  });

  test('identity: a different issue stays new, and the earlier one is resolved', async () => {
    const one = { ...cfg, judge: { ...cfg.judge, readings: 1 } };
    const first = await runChecks(one, snapshot, { complete: scripted({ extract: EXTRACT, reread: '' }).complete });
    const reworded = JSON.parse(EXTRACT);
    reworded.findings[0].target_quote = 'Submit jobs with POST /v1/jobs';
    const second = await runChecks(one, snapshot, { complete: scripted({ extract: JSON.stringify(reworded), reread: '{"same":false,"reason":"other fact"}' }).complete, previous: first, full: true });
    assert.equal(second.findings[0].status, 'new');
    assert.equal(second.resolved.length, 1);
  });

  test('standalone: prompts are emitted, answered, and the run replays with the answers', async () => {
    const cfg1 = { ...cfg, judge: { ...cfg.judge, readings: 1 } };
    const missing = [];
    const dry = await runChecks(cfg1, snapshot, { complete: answersComplete({}, missing) });
    assert.equal(dry.pending.length, 1);
    assert.equal(missing.length, 1);
    const answers = { [promptKey(missing[0].messages)]: EXTRACT };
    const doc = await runChecks(cfg1, snapshot, { complete: answersComplete(answers) });
    assert.equal(doc.findings.length, 2);
    assert.equal(doc.findings[0].readings.second, null);
  });

  test('report groups by the source to change', async () => {
    const doc = await runChecks(cfg, snapshot, { complete: scripted({ extract: EXTRACT, reread: '{"real":true,"supports":"A","reason":"r"}' }).complete });
    const md = renderMarkdown(doc);
    assert.match(md, /## Changes to pack-raas/);
    assert.match(md, /### P1 · outdated · behaviour · new/);
    assert.match(md, /Proposed \(pull-request\): Submit jobs with POST \/v2\/jobs\./);
    assert.match(md, /page 1001 v7 "RaaS API - Job"/);
  });
});

describe('snapshot on disk', () => {
  test('take, then read the latest', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'align-snap-'));
    const cfg = { workdir: dir, sources: [{ id: 'c', kind: 'confluence', pages: ['1'] }] };
    const run = () => 'Page:    P\nID:      1\nVersion: 2\nURL:     u\n\n--- Content ---\n\nbody';
    takeSnapshot(cfg, { run, now: new Date('2026-12-14T10:00:00Z') });
    const s = readSnapshot(cfg);
    assert.equal(s.items[0].version, '2');
    assert.equal(s.meta.count, 1);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
