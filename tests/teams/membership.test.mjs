/**
 * `coding team` end to end on throwaway machines: real git, bare repos as the
 * remotes, no obs-api.
 */
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'team-test-')));
after(() => fs.rmSync(root, { recursive: true, force: true }));
for (const k of ['AUTHOR', 'COMMITTER']) { process.env[`GIT_${k}_NAME`] = 't'; process.env[`GIT_${k}_EMAIL`] = 't@localhost'; }

const team = await import('../../lib/teams/membership.mjs');
const share = await import('../../lib/history/share.mjs');
const sync = await import('../../lib/history/sync.mjs');
const { readRegistry } = await import('../../lib/history/repo-link.mjs');
const { repoKbDir, projectKbDirs } = await import('../../lib/kb/layout.mjs');
const { projectsOfTeams } = await import('../../lib/teams/scope.mjs');
const { loadTeams, writeUserTeams } = createRequire(import.meta.url)('../../lib/teams/config.cjs');

const git = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8' });
const yes = async () => true;
const remote = (name) => path.join(root, 'remotes', `${name}.git`);
const TEAM = remote('raas-team');

/** A home folder; `projects` = {folder: [entity ids learned there]}. */
function machine(name, projects) {
  const home = path.join(root, name);
  const dir = (p) => path.join(home, p);
  const addProject = (p, ids, code = remote(`code-${p}`)) => {
    fs.mkdirSync(dir(p), { recursive: true });
    git(dir(p), 'init', '-q', '-b', 'main');
    git(dir(p), 'remote', 'add', 'origin', code);
    if (!ids) return;
    const file = path.join(dir(p), '.coding', 'kb', 'knowledge-graph', `${p}.json`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const nodes = ids.map((id) => ({ key: id, attributes: { id, name: id, ontologyClass: 'Insight', updatedAt: '2026-12-01T00:00:00.000Z', metadata: { project: p } } }));
    fs.writeFileSync(file, JSON.stringify({ attributes: {}, options: {}, nodes, edges: [] }, null, 2));
  };
  const repoRoot = path.join(home, 'tools');
  fs.mkdirSync(path.join(repoRoot, 'config', 'teams'), { recursive: true });
  fs.copyFileSync(new URL('../../config/job-classes.yaml', import.meta.url), path.join(repoRoot, 'config', 'job-classes.yaml'));
  for (const [p, ids] of Object.entries(projects)) addProject(p, ids);
  const dataHome = path.join(home, 'data');
  const opts = {
    home, env: {}, repoRoot, dataHome, reload: false, confirm: yes, teams: true,
    sharedRoot: path.join(dataHome, 'shared'), cachePath: path.join(dataHome, 'projects.json'),
    bindingsFile: path.join(dataHome, 'bindings.json'),
    knowledgeUrl: (id) => remote(`${id}-knowledge`),
  };
  return { home, dir, opts, addProject };
}
const idsIn = (kb, p) => JSON.parse(fs.readFileSync(path.join(kb, 'knowledge-graph', `${p}.json`), 'utf8')).nodes.map((n) => n.key).sort();
const entry = (m, id) => loadTeams({ ...m.opts, force: true }).teams[id];
const actions = (r) => Object.fromEntries((r.projects || r.plan.projects).map((p) => [p.id, p.action]));

describe('a team from start to end', () => {
  const A = machine('a', { api: ['a1'], web: ['w1'] });
  const B = machine('b', { api: ['b1'] });

  test('a preview changes nothing, here or there', async () => {
    const r = await team.create('raas', TEAM, { ...A.opts, repoDirs: [A.dir('api')], dryRun: true });
    assert.equal(r.joined, false);
    assert.equal(r.plan.projects[0].preview.newThere, 1);
    assert.equal(fs.existsSync(path.join(root, 'remotes')), false);
    assert.equal(entry(A, 'raas'), undefined);
  });

  test('create shares the project, and uploads names but no knowledge', async () => {
    const r = await team.create('raas', TEAM, { ...A.opts, label: 'RaaS', jobClasses: true, repoDirs: [A.dir('api')] });
    assert.equal(r.joined, true);
    const m = team.parseManifest(git(TEAM, 'show', 'main:team.yaml'));
    assert.deepEqual(m, { id: 'raas', label: 'RaaS', projects: [{ id: 'api', knowledge: remote('api-knowledge'), code: remote('code-api') }] });
    assert.equal(git(remote('api-knowledge'), 'for-each-ref').trim(), '');
    assert.equal(entry(A, 'raas').jobClasses.repo, TEAM);
    assert.equal(JSON.parse(fs.readFileSync(A.opts.bindingsFile)).projects.api.tag, 'job-classes-raas-v' + JSON.parse(fs.readFileSync(A.opts.bindingsFile)).projects.api.tag.split('-v')[1]);
  });

  test('a teammate who joins too early is told so, and nothing is linked', async () => {
    const r = await team.join(TEAM, B.opts);
    assert.deepEqual(actions(r), { api: 'waiting' });
    assert.equal(fs.existsSync(path.join(B.dir('api'), '.coding', 'knowledge', '.git')), false);
  });

  test('upload sends the knowledge; joining again takes it up', async () => {
    assert.deepEqual(team.upload([{ id: 'api', repo: A.dir('api') }], A.opts).map((u) => u.pushed), [true]);
    const r = await team.join('raas', B.opts);
    assert.deepEqual(actions(r), { api: 'link' });
    assert.deepEqual(idsIn(repoKbDir(B.dir('api')), 'api'), ['a1', 'b1']);
    assert.equal(readRegistry(B.opts).repos[B.dir('api')].summarise, 'elsewhere');
    assert.deepEqual(entry(B, 'raas').repos, [{ path: B.dir('api') }]);
    assert.equal(JSON.parse(fs.readFileSync(B.opts.bindingsFile)).projects.api.team, 'raas', 'the job classes came with it');
  });

  test('a project added later arrives read-only where it is not checked out', async () => {
    const added = await team.add('raas', { ...A.opts, repoDirs: [A.dir('web')], upload: true });
    assert.deepEqual(added.uploaded.map((u) => [u.id, u.pushed]), [['web', true]]);
    const r = await team.join('raas', B.opts);
    assert.deepEqual(actions(r), { api: 'done', web: 'clone' });
    const kb = projectKbDirs({ ...B.opts, codingRoot: undefined, teamsDoc: loadTeams({ ...B.opts, force: true }) });
    assert.equal(kb.get('web').kind, 'shared');
    assert.deepEqual(idsIn(kb.get('web').kbDir, 'web'), ['w1']);
    assert.ok(projectsOfTeams(['raas'], { teamsDoc: loadTeams({ ...B.opts, force: true }), repos: [] }).projects.has('web'));
    assert.deepEqual(team.teamStatus(B.opts)[0].projects.map((p) => p.state), ['joined', 'read-only']);
  });

  test('its first launch there joins it, once', async () => {
    B.addProject('web', null);
    assert.deepEqual(await team.attach(B.dir('web'), B.opts), { team: 'raas', project: 'web' });
    assert.deepEqual(idsIn(repoKbDir(B.dir('web')), 'web'), ['w1']);
    assert.equal(fs.existsSync(path.join(B.opts.sharedRoot, 'web')), false, 'the read-only clone is gone');
    await share.leave(B.dir('web'), B.opts);
    assert.equal(await team.attach(B.dir('web'), B.opts), null, 'taken out by hand stays out');
  });

  test('leaving undoes the join and keeps what was learned', async () => {
    const r = await team.leave('raas', B.opts);
    assert.deepEqual(r.projects.map((p) => p.id), ['api']);
    assert.deepEqual(idsIn(repoKbDir(B.dir('api')), 'api'), ['a1', 'b1']);
    assert.equal(repoKbDir(B.dir('api')), path.join(B.dir('api'), '.coding', 'kb'));
    assert.equal(entry(B, 'raas'), undefined);
    assert.deepEqual(readRegistry(B.opts).repos, {});
    assert.deepEqual(fs.readdirSync(B.opts.sharedRoot), []);
    assert.deepEqual(JSON.parse(fs.readFileSync(B.opts.bindingsFile)).projects, {});
    assert.equal(team.parseManifest(git(TEAM, 'show', 'main:team.yaml')).projects.length, 2, 'the team itself is untouched');
    await assert.rejects(team.leave('raas', B.opts), /not joined/);
  });
});

test('a team the user had already keeps its own members and classes', async () => {
  const C = machine('c', { api: ['c1'], mine: ['m1'] });
  writeUserTeams({ active: ['other'], teams: { other: { repos: [] }, raas: { label: 'My name', repos: [{ path: C.dir('mine') }], jobClasses: { repo: remote('my-classes') } } } }, C.opts);
  const r = await team.join(TEAM, C.opts);
  assert.ok(r.notes.some((n) => /keeps .*my-classes/.test(n)), JSON.stringify(r.notes));
  const t = entry(C, 'raas');
  assert.equal(t.label, 'My name');
  assert.deepEqual(t.repos.map((x) => x.path || x.id), [C.dir('mine'), C.dir('api'), 'web']);
  assert.deepEqual(loadTeams({ ...C.opts, force: true }).active, ['other', 'raas']);
  await team.leave('raas', C.opts);
  const back = entry(C, 'raas');
  assert.deepEqual([back.label, back.repos.map((x) => x.path), back.jobClasses.repo, back.shared], ['My name', [C.dir('mine')], remote('my-classes'), undefined]);
  assert.deepEqual(loadTeams({ ...C.opts, force: true }).active, ['other']);
});

test('a project shared by two teams stays shared until both are left', async () => {
  const D = machine('d', { api: ['d1'] });
  const second = remote('ops-team');
  await team.join(TEAM, D.opts);
  await team.create('ops', second, { ...D.opts, repoDirs: [D.dir('api')] });
  const r = await team.leave('raas', D.opts);
  assert.ok(r.notes.some((n) => /api stays shared: team ops/.test(n)));
  assert.ok(readRegistry(D.opts).repos[D.dir('api')].knowledge);
  assert.deepEqual((await team.leave('ops', D.opts)).projects.map((p) => p.id), ['api']);
});

test('a folder of another name is found by its code repo', async () => {
  const E = machine('e', {});
  E.addProject('api-work', null, remote('code-api'));
  fs.mkdirSync(path.join(E.dir('api-work'), '.coding'), { recursive: true });
  const r = await team.join(TEAM, E.opts);
  assert.equal(actions(r).api, 'link');
  assert.deepEqual(entry(E, 'raas').repos[0], { path: E.dir('api-work'), id: 'api' });

  const F = machine('f', {});
  F.addProject('api-work', ['f1'], remote('code-api'));
  const api = (await team.join(TEAM, F.opts)).projects.find((p) => p.id === 'api');
  assert.match(api.reason, /Rename the folder to api/);
});

test('the classes repo can become the team repo', async () => {
  const G = machine('g', { api: ['g1'] });
  const seed = path.join(root, 'classes');
  fs.mkdirSync(path.join(seed, 'job-classes'), { recursive: true });
  fs.writeFileSync(path.join(seed, 'job-classes', 'note'), 'x');
  git(seed, 'init', '-q', '-b', 'main'); git(seed, 'add', '-A'); git(seed, 'commit', '-q', '-m', 'x');
  git(root, 'clone', '-q', '--bare', seed, remote('x-classes'));
  await assert.rejects(team.join(remote('x-classes'), G.opts), /not a team repo.*coding team create/);
  assert.deepEqual(fs.readdirSync(G.opts.sharedRoot), [], 'a refused repo leaves no clone');
  await team.create('x', remote('x-classes'), { ...G.opts, repoDirs: [G.dir('api')] });
  assert.match(git(remote('x-classes'), 'ls-tree', '-r', '--name-only', 'main'), /job-classes\/note\nteam.yaml/);
});

test('a team.yaml is not trusted', () => {
  const m = (p) => `id: x\nprojects:\n  - ${p}\n`;
  assert.throws(() => team.parseManifest(m('{id: ../../etc, knowledge: /a/b}')), /invalid project id/);
  assert.throws(() => team.parseManifest(m('{id: a, knowledge: "--upload-pack=touch /tmp/x"}')), /not a repo address/);
  assert.throws(() => team.parseManifest(m('{id: a, knowledge: "ext::sh -c x"}')), /not a repo address/);
  assert.throws(() => team.parseManifest('id: "../x"'), /invalid team id/);
  assert.throws(() => team.parseManifest(`${m('{id: a, knowledge: /a/b}')}  - {id: A, knowledge: /a/c}\n`), /listed twice/);
});

test('the command line: preview, join, status, leave; the launch pull joins a new checkout', () => {
  const H = machine('h', { api: ['h1'] });
  const env = { ...process.env, HOME: H.home, CODING_HOME: H.home, CODING_DATA_HOME: path.join(H.home, 'data'), CODING_REPO: H.opts.repoRoot, CODING_TOOLS_PATH: H.opts.repoRoot, OBSERVATIONS_API_PORT: '1' };
  const cli = (file, ...a) => spawnSync('node', [new URL(`../../lib/${file}`, import.meta.url).pathname, ...a], { env, cwd: H.home, encoding: 'utf8' });
  const coding = (...a) => cli('teams/membership.mjs', ...a);
  assert.match(coding().stdout, /No team joined here/);
  assert.match(coding('join', TEAM, '--dry-run').stdout, /api +joins .*receive 1 item,.*\n.*web +not on this machine.*\n[\s\S]*Dry run/);
  const unasked = coding('join', TEAM);
  assert.match(unasked.stdout, /Nothing changed/, 'no terminal and no --yes: not joined');
  const joined = coding('join', TEAM, '--yes');
  assert.equal(joined.status, 0, joined.stderr + joined.stdout);
  assert.match(joined.stdout, /Joined RaaS/);
  assert.match(coding('status').stdout, /api +joined[\s\S]*web +read-only/);
  H.addProject('web', null);
  const pull = cli('history/sync.mjs', 'pull', '--repo', H.dir('web'));
  assert.match(pull.stdout, /joined the knowledge of web \(team raas\)/, pull.stderr + pull.stdout);
  assert.match(coding('leave', 'raas', '--yes').stdout, /Left raas/);
  assert.match(coding('bogus').stderr, /unknown command/);
});
