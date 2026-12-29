/**
 * `coding share` end to end on throwaway machines: real git, a bare repo as the
 * remote, no obs-api.
 */
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'share-test-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));
for (const k of ['AUTHOR', 'COMMITTER']) { process.env[`GIT_${k}_NAME`] = 't'; process.env[`GIT_${k}_EMAIL`] = 't@localhost'; }

const share = await import('../../lib/history/share.mjs');
const sync = await import('../../lib/history/sync.mjs');
const { readRegistry, record } = await import('../../lib/history/repo-link.mjs');
const { shareable } = await import('../../lib/kb/share-filter.mjs');
const { repoKbDir } = await import('../../lib/kb/layout.mjs');
const { projectsSummarisedElsewhere, summarisedHere } = await import('../../lib/knowledge/summariser.mjs');

const NO_TEAMS = { teams: {}, active: [] };
const node = (id, cls, extra = {}) => ({
  key: id,
  attributes: { id, name: id, ontologyClass: cls, updatedAt: '2026-12-01T00:00:00.000Z', metadata: { project: 'demo', ...extra } },
});
const graph = (...nodes) => JSON.stringify({ attributes: {}, options: {}, nodes, edges: [] }, null, 2);
const git = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8' });

function machine(name, nodes) {
  const home = path.join(root, name);
  const repo = path.join(home, 'demo');
  fs.mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  const file = path.join(repo, '.coding', 'kb', 'knowledge-graph', 'demo.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, graph(...nodes));
  const opts = { home, env: {}, dataHome: path.join(home, 'data'), teamsDoc: NO_TEAMS, teams: false, reload: false, summarise: undefined };
  return { repo: fs.realpathSync(repo), opts, file };
}
const yes = async () => true;
const ids = (repo) => JSON.parse(fs.readFileSync(path.join(repoKbDir(repo), 'knowledge-graph', 'demo.json'), 'utf8')).nodes.map((n) => n.key).sort();
const bare = path.join(root, 'demo-knowledge.git');

describe('two machines that started separately', () => {
  const said = randomUUID(); // stands for what a person typed
  const A = machine('a', [node('a1', 'Observation', { messages: [{ text: said }], transcriptPath: '/home/a/x' }), node('same', 'Insight')]);
  const B = machine('b', [node('b1', 'Observation', { messages: said }), node('same', 'Insight')]);

  test('a dry run and a declined question change nothing', async () => {
    const r = await share.join(A.repo, bare, { ...A.opts, dryRun: true, confirm: yes });
    assert.equal(r.joined, false);
    assert.equal(r.preview.newThere, 2);
    assert.equal((await share.join(A.repo, bare, { ...A.opts, confirm: async () => false })).joined, false);
    assert.equal(fs.existsSync(bare), false, 'no remote was created');
    assert.equal(fs.existsSync(path.join(A.repo, '.coding', 'knowledge')), false);
    assert.deepEqual(readRegistry(A.opts).repos, {});
  });

  test('the first machine creates the repo and pushes only when asked', async () => {
    const r = await share.join(A.repo, bare, { ...A.opts, confirm: yes });
    assert.equal(r.joined, true);
    assert.equal(git(bare, 'for-each-ref').trim(), '', 'join does not push');
    assert.ok(fs.existsSync(path.join(r.backup, 'kb', 'knowledge-graph', 'demo.json')));
    assert.equal(git(A.repo, 'status', '--porcelain').trim(), '', 'the project itself stays clean');
    const row = sync.syncAll('push', { ...A.opts, repo: A.repo }).repos.find((x) => x.selected);
    assert.equal(row.pushed, true, JSON.stringify(row));
  });

  test('raw messages and local paths never reach the repo, but stay here', () => {
    const shared = git(bare, 'show', 'main:kb/knowledge-graph/demo.json');
    assert.ok(!shared.includes(said) && !shared.includes('/home/a/x'));
    assert.ok(shared.includes('"a1"'));
    assert.ok(fs.readFileSync(path.join(repoKbDir(A.repo), 'knowledge-graph', 'demo.json'), 'utf8').includes(said));
    assert.equal(sync.status(path.join(A.repo, '.coding', 'knowledge')).dirty, false);
  });

  test('the second machine merges both sides, and the first receives it', async () => {
    const r = await share.join(B.repo, bare, { ...B.opts, confirm: yes });
    assert.deepEqual([r.preview.both, r.preview.newHere, r.preview.newThere], [1, 1, 1]);
    assert.deepEqual(ids(B.repo), ['a1', 'b1', 'same']);
    sync.syncAll('push', { ...B.opts, repo: B.repo });
    const pulled = sync.syncAll('pull', { ...A.opts, repo: A.repo }).repos.find((x) => x.selected);
    assert.equal(pulled.error, undefined, JSON.stringify(pulled));
    assert.deepEqual(ids(A.repo), ['a1', 'b1', 'same']);
  });

  test('only the first machine summarises, until told otherwise', () => {
    assert.deepEqual([...projectsSummarisedElsewhere(A.opts)], []);
    assert.deepEqual([...projectsSummarisedElsewhere(B.opts)], ['demo']);
    const here = summarisedHere(B.opts);
    assert.equal(here({ project: 'demo' }), false);
    assert.equal(here({ project: 'other' }), true);
    share.setSummariser(B.repo, 'here', B.opts);
    assert.equal(summarisedHere(B.opts)({ project: 'demo' }), true);
    assert.ok(readRegistry(B.opts).repos[B.repo].knowledge, 'the link is kept');
  });

  test('joining twice is refused; leaving keeps everything here', async () => {
    await assert.rejects(share.join(B.repo, bare, { ...B.opts, confirm: yes }), /already shares/);
    const r = await share.leave(B.repo, B.opts);
    assert.deepEqual(ids(B.repo), ['a1', 'b1', 'same']);
    assert.equal(repoKbDir(B.repo), path.join(B.repo, '.coding', 'kb'));
    assert.ok(fs.existsSync(path.join(r.backup, 'knowledge', '.git')));
    assert.equal(readRegistry(B.opts).repos[B.repo], undefined);
    assert.equal((await share.join(B.repo, bare, { ...B.opts, confirm: yes })).joined, true, 'and can be undone');
  });
});

test('a linked history checkout never commits the nested knowledge checkout', async () => {
  const C = machine('c', [node('c1', 'Insight')]);
  const h = path.join(C.repo, '.coding');
  git(h, 'init', '-q', '-b', 'main');
  record(C.repo, { remote: '/x/demo-history.git' }, C.opts);
  await share.join(C.repo, path.join(root, 'c-knowledge.git'), { ...C.opts, confirm: yes });
  sync.commit(h, C.opts);
  assert.ok(!git(h, 'ls-files').includes('knowledge/'), git(h, 'ls-files'));
  const e = readRegistry(C.opts).repos[C.repo];
  assert.equal(e.remote, '/x/demo-history.git');
  assert.deepEqual(sync.checkouts(C.opts).map((c) => c.project), ['demo', 'demo (knowledge)']);
});

test('public and unreadable repos are refused', async () => {
  const D = machine('d', []);
  const gh = (isPrivate) => (cmd, a, o) => (cmd === 'git' && a[0] === 'rev-parse'
    ? { code: 0, stdout: `${o.cwd}\n`, stderr: '' }
    : a[0] === 'auth' ? { code: isPrivate === undefined ? 1 : 0, stdout: '', stderr: '' }
      : cmd === 'gh' ? { code: 0, stdout: JSON.stringify({ isEmpty: true, isPrivate }), stderr: '' }
        : { code: 1, stdout: '', stderr: '' });
  const url = 'https://github.com/x/demo-knowledge.git';
  await assert.rejects(share.join(D.repo, url, { ...D.opts, run: gh(false), confirm: yes }), /PUBLIC/);
  await assert.rejects(share.join(D.repo, url, { ...D.opts, run: gh(undefined), confirm: yes }), /not certain/);
});

test('a folder without git needs --init-git', async () => {
  const home = path.join(root, 'e');
  const dir = path.join(home, 'plain');
  fs.mkdirSync(dir, { recursive: true });
  const opts = { ...machine('e2', []).opts, home };
  const url = path.join(root, 'e-knowledge.git');
  await assert.rejects(share.join(dir, url, { ...opts, confirm: yes }), /--init-git/);
  assert.equal((await share.join(dir, url, { ...opts, initGit: true, confirm: yes })).joined, true);
});

test('two Project entities of one project become the older one', async () => {
  const kb = path.join(root, 'fold');
  const file = path.join(kb, 'knowledge-graph', 'demo.json');
  const month = path.join(kb, 'knowledge-graph', 'history', 'demo', '2026-12.json');
  const project = (id, createdAt) => ({ key: id, attributes: { id, name: 'Demo', ontologyClass: 'Project', createdAt, metadata: { project: 'demo' } } });
  const about = (source, target) => ({ key: `${source}\u0000about\u0000${target}`, source, target, attributes: { type: 'about', from: source, to: target } });
  fs.mkdirSync(path.dirname(month), { recursive: true });
  fs.writeFileSync(file, graph(project('newer', '2026-12-05'), project('older', '2026-03-01')));
  fs.writeFileSync(month, JSON.stringify({ attributes: {}, options: {}, nodes: [node('o', 'Observation')], edges: [about('o', 'newer'), about('o', 'older')] }));
  assert.equal(share.foldProjects(kb), 1);
  const g = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(g.nodes.map((n) => n.key), ['older']);
  const m = JSON.parse(fs.readFileSync(month, 'utf8'));
  assert.deepEqual(m.edges.map((e) => [e.target, e.attributes.to]), [['older', 'older']], 're-pointed, not doubled');
  // A store that still holds the newer one drops it on the next merge.
  const { mergeGraphs } = await import('../../lib/km-core/dist/store/merge.js');
  const live = { attributes: {}, options: {}, nodes: [project('newer', '2026-12-05')], edges: [] };
  assert.deepEqual(mergeGraphs([live, g]).graph.nodes.map((n) => n.key), ['older']);
  assert.equal(share.foldProjects(kb), 0, 'idempotent');
});

test('the filter', () => {
  const plain = '{"nodes": [ {"key":"x"} ]}\n';
  assert.equal(shareable(plain), plain, 'untouched byte for byte');
  assert.ok(!shareable('[{"id":1,"messages":"m","metadata":{"source_file":"p"}}]').match(/messages|source_file/));
  assert.throws(() => shareable('{broken'), /refusing/);
  const cli = spawnSync('node', [new URL('../../lib/kb/share-filter.mjs', import.meta.url).pathname], { input: '{broken' });
  assert.equal(cli.status, 1);
});
