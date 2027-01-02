#!/usr/bin/env node
/**
 * `coding team` — join or leave a team in one step.
 *
 * A team repo is one private git repo that says what the team shares:
 *   team.yaml      id, label, and per project its knowledge repo
 *   job-classes/   the team's job classes, when it has its own
 *                  (lib/job-classes/package.mjs)
 * It holds names and repo addresses, never learned data. The data stays in
 * each project's knowledge repo, so access is still granted per project.
 *
 *   # team.yaml
 *   id: raas
 *   label: RaaS
 *   jobClasses: <url>        only when the classes live in another repo
 *   projects:
 *     - id: rapid-automations      the project's id, normally its folder name
 *       knowledge: <url>           what `coding share join` joins
 *       code: <url>                finds the project in a folder of another name
 *
 * Joining reads it and does, for every project: the project is on this machine
 * → lib/history/share.mjs joins its knowledge repo; it is not → a pull-only
 * clone (lib/teams/shared.mjs). Then it writes the membership and the job-class
 * binding to ~/.coding/teams.yaml. What a join added is recorded there under
 * `shared:`, so leaving undoes exactly that.
 *
 * A project that only comes to this machine later is joined at its first launch
 * (`attach`, called by the launch pull).
 *
 *   coding team [status]                     the teams joined here
 *   coding team create <id> [<url>]          start a team with this folder's project
 *        [--label <text>] [--job-classes]
 *   coding team add <id>                     add this folder's project to a team
 *   coding team join <url | id>              join, or take up what was added since
 *   coding team leave <id>                   stop sharing; keeps your own data
 *   --repo <dir>  (repeatable: create, add)  other projects than this folder's
 *   --upload      also upload the knowledge of the projects added
 *   --dry-run     preview only    --yes  do not ask    --json
 *
 * Learned data is uploaded only with --upload, after asking, or by
 * `coding sync --push`. create and add do upload team.yaml: without it there is
 * nothing to join.
 */

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { createRequire } from 'node:module';

import { CODING_DIR, cloneInto, createRemote, defaultRun, privateRepoUrl, readRegistry, repoKey } from '../history/repo-link.mjs';
import { check, join as joinKnowledge, leave as leaveKnowledge } from '../history/share.mjs';
import { commit, notifyReload, pull, push } from '../history/sync.mjs';
import { KNOWLEDGE_SUBDIR } from '../kb/layout.mjs';
import { PACKAGE_DIR, TAXONOMY_FILE, seedPackage, writeBindingsIndex } from '../job-classes/package.mjs';
import { discover } from './discover.mjs';
import { sharedName, sharedRoot } from './shared.mjs';
import { isMainModule } from '../utils/esm-cli.js';

const require = createRequire(import.meta.url);
const teamsConfig = require('./config.cjs');
const dataHome = require('../paths/data-home.cjs');
const yaml = require('../features/vendor/js-yaml.cjs');

export const MANIFEST = 'team.yaml';
const ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export class TeamError extends Error {}

const sameRemote = (a, b) => Boolean(a && b) && teamsConfig.remoteKey(a) === teamsConfig.remoteKey(b);
const isRepo = (dir) => fs.existsSync(path.join(dir, '.git'));
const knowledgeDir = (repo) => path.join(repo, CODING_DIR, KNOWLEDGE_SUBDIR);

// ── team.yaml ────────────────────────────────────────────────────────────────

/** Parse and check a team.yaml. A teammate wrote it, so nothing in it is trusted. */
export function parseManifest(text) {
  let doc;
  try { doc = yaml.load(text); } catch (err) { throw new TeamError(`${MANIFEST}: ${err.message.split('\n')[0]}`); }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw new TeamError(`${MANIFEST}: expected a mapping`);
  const id = String(doc.id || '').toLowerCase();
  if (!ID.test(id)) throw new TeamError(`${MANIFEST}: invalid team id '${doc.id ?? ''}'`);
  if (doc.projects != null && !Array.isArray(doc.projects)) throw new TeamError(`${MANIFEST}: projects must be a list`);
  const url = (v, what) => {
    // A remote starting with `-` would be read by git as an option, and
    // `ext::` runs a command.
    if (typeof v !== 'string' || !/^(https:\/\/|ssh:\/\/|file:\/\/|\/|[\w.-]+@[\w.-]+:)[^\s]+$/.test(v)) throw new TeamError(`${MANIFEST}: ${what} is not a repo address`);
    return v;
  };
  const projects = (doc.projects || []).map((p) => {
    if (!PROJECT_ID.test(String(p?.id || ''))) throw new TeamError(`${MANIFEST}: invalid project id '${p?.id ?? ''}'`);
    return { id: String(p.id), knowledge: url(p.knowledge, `knowledge of ${p.id}`), ...(p.code ? { code: url(p.code, `code of ${p.id}`) } : {}) };
  });
  const twice = projects.find((p, i) => projects.findIndex((q) => q.id.toLowerCase() === p.id.toLowerCase()) !== i);
  if (twice) throw new TeamError(`${MANIFEST}: project ${twice.id} is listed twice`);
  return {
    id,
    label: typeof doc.label === 'string' && doc.label.trim() ? doc.label.trim() : id,
    ...(doc.jobClasses ? { jobClasses: url(doc.jobClasses, 'jobClasses') } : {}),
    projects,
  };
}

function writeManifest(dir, m) {
  fs.writeFileSync(path.join(dir, MANIFEST), `# What this team shares. Written by \`coding team\`; joined with \`coding team join <this repo>\`.\n${yaml.dump(m, { lineWidth: 200 })}`);
}

const readManifest = (dir) => parseManifest(fs.readFileSync(path.join(dir, MANIFEST), 'utf8'));

// ── this machine ─────────────────────────────────────────────────────────────

const teamDir = (url, opts) => path.join(sharedRoot(opts), sharedName(url));

/** The user's own teams.yaml entry, as written (loadTeams expands it). */
function rawEntry(id, opts) {
  try { return (yaml.load(fs.readFileSync(teamsConfig.configPaths(opts).user, 'utf8'))?.teams || {})[id] || null; } catch { return null; }
}

function setTeam(id, patch, opts) {
  teamsConfig.writeUserTeams({ teams: { [id]: patch } }, opts);
}

const loadTeams = (opts) => teamsConfig.loadTeams({ ...opts, force: true });
const refPath = (ref, opts) => teamsConfig.normaliseRepoRef(ref, opts)?.path || null;
const refRemote = (ref, opts) => teamsConfig.normaliseRepoRef(ref, opts)?.remote || null;

/** Teams joined through a team repo: [id, {repo, linked, added, …}]. */
export function joinedTeams(opts = {}) {
  return Object.entries(loadTeams(opts).teams).filter(([, t]) => t.shared?.repo).map(([id, t]) => [id, t.shared]);
}

function originOf(dir, opts) {
  const r = (opts.run || defaultRun)('git', ['remote', 'get-url', 'origin'], { cwd: dir });
  return r.code === 0 ? r.stdout.trim() : '';
}

/** Repos here, with the project id and remote a manifest can name. */
function localRepos(opts) {
  const repos = discover({ ...opts, teamsDoc: loadTeams(opts), refresh: true }).repos.map((r) => ({ path: r.path, code: r.outerRemote }));
  for (const dir of opts.repoDirs || []) {
    const top = (opts.run || defaultRun)('git', ['rev-parse', '--show-toplevel'], { cwd: path.resolve(dir) });
    if (top.code !== 0) continue;
    const p = repoKey(top.stdout.trim());
    if (!repos.some((r) => repoKey(r.path) === p)) repos.push({ path: p, code: originOf(p, opts) });
  }
  return repos.map((r) => ({ ...r, id: teamsConfig.projectIdFor(r.path, { ...opts, teamsDoc: loadTeams(opts) }) }));
}

/** A checkout of `url` at its place under var/shared, up to date. */
function checkoutTeamRepo(url, opts) {
  const dir = teamDir(url, opts);
  if (isRepo(dir)) {
    if (!sameRemote(originOf(dir, opts), url)) throw new TeamError(`${dir} is a clone of another repo (${originOf(dir, opts)})`);
    const r = pull(dir, { ...opts, kind: 'shared' });
    if (r.error) throw new TeamError(`${url}: ${r.error}`);
    return dir;
  }
  let why = '';
  if (!cloneInto(dir, url, { ...opts, log: (m) => { why = m; } })) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw new TeamError(why || `could not clone ${url}`);
  }
  return dir;
}

/** Move a clone this team no longer needs out of the way. */
function retireClone(dir, opts) {
  if (!isRepo(dir)) return;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const to = path.join(dataHome.varDir(opts), 'share-backups', `${path.basename(dir)}-clone-${stamp}`);
  fs.mkdirSync(path.dirname(to), { recursive: true, mode: 0o700 });
  fs.cpSync(dir, to, { recursive: true });
  fs.rmSync(dir, { recursive: true });
}

// ── join ─────────────────────────────────────────────────────────────────────

const ABSENT = 'its knowledge repo does not exist, or you have no access to it. Ask the team for access, then join again';

/** What joining would do with one project. Changes nothing. */
async function planProject(p, repos, opts) {
  const here = repos.find((r) => r.id.toLowerCase() === p.id.toLowerCase());
  const renamed = !here && p.code ? repos.find((r) => sameRemote(r.code, p.code)) : null;
  const repo = here || renamed;
  const entry = repo ? readRegistry(opts).repos[repoKey(repo.path)] : null;
  const base = { ...p, repo: repo?.path || null };
  if (entry?.knowledge && isRepo(knowledgeDir(repo.path))) {
    return sameRemote(entry.knowledge, p.knowledge) ? { ...base, action: 'done' }
      : { ...base, action: 'blocked', reason: `it already shares its knowledge through ${entry.knowledge}` };
  }
  if (renamed && fs.existsSync(path.join(repo.path, CODING_DIR, 'kb', 'knowledge-graph'))) {
    return { ...base, action: 'blocked', reason: `its folder here is called ${path.basename(repo.path)}, and knowledge was already collected under that name. Rename the folder to ${p.id} and join again` };
  }
  const c = check(p.knowledge, opts);
  if (!c.usable) return { ...base, action: 'blocked', reason: c.reason };
  if (c.state === 'absent') return { ...base, action: 'waiting', reason: ABSENT };
  if (c.state === 'empty') return { ...base, action: 'waiting', reason: 'nothing was uploaded for it yet. Join again once it is' };
  if (repo) {
    const { preview } = await joinKnowledge(repo.path, p.knowledge, { ...opts, dryRun: true });
    return { ...base, action: 'link', renamed: Boolean(renamed), preview };
  }
  const dir = teamDir(p.knowledge, opts);
  if (isRepo(dir)) {
    return sameRemote(originOf(dir, opts), p.knowledge) ? { ...base, action: 'done' }
      : { ...base, action: 'blocked', reason: `${dir} is a clone of another repo` };
  }
  return { ...base, action: 'clone' };
}

/**
 * Join the team at `target` (its repo, or the id of a team joined before).
 * `opts.confirm(plan)` decides; without it nothing but the preview happens.
 */
export async function join(target, opts = {}) {
  const known = joinedTeams(opts).find(([id]) => id === String(target).toLowerCase());
  const url = known ? known[1].repo : target;
  const c = check(url, opts);
  if (!c.usable) throw new TeamError(c.reason);
  if (c.state === 'absent') throw new TeamError(`${url} does not exist, or you have no access to it`);
  if (c.state === 'empty') throw new TeamError(`${url} is empty. Start the team with: coding team create <id> ${url}`);

  const before = isRepo(teamDir(url, opts));
  const dir = checkoutTeamRepo(url, opts);
  let done = false;
  try {
    if (!fs.existsSync(path.join(dir, MANIFEST))) throw new TeamError(`${url} is not a team repo: it has no ${MANIFEST}. Make it one with: coding team create <id> ${url}`);
    const m = readManifest(dir);
    const other = loadTeams(opts).teams[m.id]?.shared?.repo;
    if (other && !sameRemote(other, url)) throw new TeamError(`a team '${m.id}' is already joined here, through ${other}. Leave it first`);
    const repos = localRepos(opts);
    const projects = [];
    for (const p of m.projects) projects.push(await planProject(p, repos, opts));
    const classes = m.jobClasses || (fs.existsSync(path.join(dir, PACKAGE_DIR, TAXONOMY_FILE)) ? url : null);
    const plan = { team: m.id, label: m.label, url, projects, jobClasses: classes, known: Boolean(other) };
    if (opts.dryRun || !opts.confirm || !(await opts.confirm(plan))) return { joined: false, plan };

    const results = [];
    for (const p of projects) results.push(await applyProject(p, opts));
    const notes = bind(m, url, classes, results, opts);
    done = true;
    return { joined: true, plan, projects: results, ...(await settle(notes, opts)) };
  } finally {
    if (!done && !before) fs.rmSync(dir, { recursive: true, force: true }); // a preview leaves nothing
  }
}

async function applyProject(p, opts) {
  try {
    if (p.action === 'link') {
      const r = await joinKnowledge(p.repo, p.knowledge, { ...opts, reload: false, confirm: async () => true });
      return { ...p, linked: true, backup: r.backup };
    }
    if (p.action === 'clone') {
      checkoutTeamRepo(p.knowledge, opts);
      return { ...p, cloned: true };
    }
  } catch (err) {
    // One project must not undo the others: the rest of the team is joined, and
    // joining again takes this one up.
    return { ...p, action: 'blocked', reason: err.message };
  }
  return p;
}

/** Write membership and job-class binding, and remember what was added. */
function bind(m, url, classes, results, opts) {
  const notes = [];
  const raw = rawEntry(m.id, opts);
  const doc = loadTeams(opts);
  const before = raw?.shared || {};
  const shared = {
    repo: url,
    linked: [...(before.linked || [])],
    added: [...(before.added || [])],
    ...(raw && !before.created ? {} : { created: true }),
    ...(before.activated ? { activated: true } : {}),
    ...(before.boundClasses ? { boundClasses: before.boundClasses } : {}),
  };
  const repos = [...(raw?.repos || [])];
  // A team without `repos:` means the repo named like it. Keep that one: the
  // list written below would otherwise replace it.
  if (!repos.length && !raw?.include?.length && doc.teams[m.id]) {
    const implied = localRepos(opts).find((r) => path.basename(r.path).toLowerCase() === m.id);
    if (implied && !results.some((p) => p.repo === implied.path)) repos.push({ path: implied.path });
  }
  for (const p of results) {
    if (p.linked && !shared.linked.includes(p.id)) shared.linked.push(p.id);
    if (!['link', 'clone', 'done'].includes(p.action)) continue;
    const at = repos.findIndex((r) => (p.repo && refPath(r, opts) && repoKey(refPath(r, opts)) === repoKey(p.repo)) || (refRemote(r, opts) && sameRemote(refRemote(r, opts), p.knowledge)));
    const ref = p.repo ? { path: p.repo, ...(p.renamed ? { id: p.id } : {}) } : { remote: p.knowledge, id: p.id };
    if (at < 0) {
      repos.push(ref);
      if (!shared.added.includes(p.id)) shared.added.push(p.id);
    } else if (p.repo && !refPath(repos[at], opts)) repos[at] = ref; // it came to this machine since
  }
  const patch = { repos, shared, ...(shared.created ? { label: m.label, kind: 'team' } : {}) };
  const bound = doc.teams[m.id]?.jobClasses?.repo;
  if (classes && !bound) {
    patch.jobClasses = { repo: classes };
    shared.boundClasses = classes;
  } else if (classes && !sameRemote(bound, classes)) notes.push(`job classes: this machine keeps ${bound}; the team uses ${classes}`);
  if (doc.activeSource === '~/.coding/teams.yaml' && doc.active.length && !doc.active.includes(m.id)) {
    teamsConfig.writeUserTeams({ active: [...doc.active, m.id] }, opts);
    shared.activated = true;
  }
  setTeam(m.id, patch, opts);
  return notes;
}

/** Fetch the classes if they are elsewhere, rewrite the proxy's index, tell the store. */
async function settle(notes, opts) {
  const classes = new Set(Object.values(loadTeams(opts).teams).filter((t) => t.shared && t.jobClasses).map((t) => t.jobClasses.repo));
  const index = () => writeBindingsIndex({ ...opts, repos: discover({ ...opts, refresh: true }).repos });
  let doc = index();
  for (const t of Object.values(doc.teams)) {
    if (t.state !== 'missing' || !classes.has(t.repo)) continue;
    try { checkoutTeamRepo(t.repo, opts); } catch (err) { notes.push(`job classes: ${err.message}`); }
    doc = index();
  }
  for (const c of doc.conflicts) notes.push(`job classes: ${c.project} is in ${c.teams.join(' and ')}, which use different ones, so it gets no labels`);
  const reload = opts.reload === false ? null : await notifyReload(opts);
  if (reload?.error) notes.push(`the running store could not reload (${reload.error}); it does at its next start`);
  return { notes };
}

// ── create and add ───────────────────────────────────────────────────────────

/** What would be shared of one local project. Changes nothing. */
async function planShare(dir, opts) {
  const top = (opts.run || defaultRun)('git', ['rev-parse', '--show-toplevel'], { cwd: path.resolve(dir) });
  if (top.code !== 0) throw new TeamError(`${path.resolve(dir)} is not a git repository. Run this in the project's folder, or name it with --repo <dir>`);
  const repo = repoKey(top.stdout.trim());
  const id = teamsConfig.projectIdFor(repo, { ...opts, teamsDoc: loadTeams(opts) });
  const code = originOf(repo, opts);
  const base = { id, repo, ...(code ? { code: code.replace(/^(https?:\/\/)[^@/]+@/, '$1') } : {}) };
  const entry = readRegistry(opts).repos[repo];
  if (entry?.knowledge && isRepo(knowledgeDir(repo))) return { ...base, knowledge: entry.knowledge, action: 'done' };
  const url = opts.knowledgeUrl?.(id) || privateRepoUrl(`${id}-knowledge`, opts);
  if (!url) throw new TeamError('it is not known where your private repos go. Set it with install.sh, or share the project first: coding share join <url>');
  const { preview } = await joinKnowledge(repo, url, { ...opts, dryRun: true });
  return { ...base, knowledge: url, action: 'link', preview };
}

/** Write projects into team.yaml and push that file. */
function publish(dir, url, m, projects, opts) {
  const list = [...m.projects];
  for (const { id, knowledge, code } of projects) {
    const at = list.findIndex((p) => p.id.toLowerCase() === id.toLowerCase());
    const p = { id, knowledge, ...(code ? { code } : {}) };
    if (at < 0) list.push(p); else if (sameRemote(list[at].knowledge, knowledge)) list[at] = p;
    else throw new TeamError(`the team already has a project ${id}, shared through ${list[at].knowledge}`);
  }
  const next = parseManifest(yaml.dump({ ...m, projects: list }));
  writeManifest(dir, next);
  const c = commit(dir, { ...opts, message: `team: ${projects.map((p) => p.id).join(', ') || next.id}` });
  if (c.error) throw new TeamError(`commit: ${c.error}`);
  const sent = push(dir, opts);
  if (!sent.pushed) throw new TeamError(`${MANIFEST} could not be uploaded to ${url}: ${sent.error}. Nobody can see the change yet; run the command again`);
  return next;
}

async function shareProjects(projects, opts) {
  const out = [];
  for (const p of projects) {
    const r = p.action === 'link' ? await joinKnowledge(p.repo, p.knowledge, { ...opts, reload: false, confirm: async () => true }) : null;
    out.push({ ...p, linked: Boolean(r), ...(r ? { backup: r.backup } : {}) });
  }
  return out;
}

/** Upload only the knowledge checkouts: never the transcripts beside them. */
export function upload(projects, opts = {}) {
  return projects.map((p) => {
    const dir = knowledgeDir(p.repo);
    const c = commit(dir, opts);
    return { id: p.id, ...(c.error ? { pushed: false, error: c.error } : push(dir, opts)) };
  });
}

/** Start a team. `url` may be a new repo, or the repo of the team's job classes. */
export async function create(id, url, opts = {}) {
  const team = String(id || '').toLowerCase();
  if (!ID.test(team)) throw new TeamError('coding team create <id> [<url>]: the id is lowercase letters, digits, dots and hyphens');
  const joined = joinedTeams(opts).find(([t]) => t === team);
  if (joined) throw new TeamError(`team '${team}' exists already, through ${joined[1].repo}. Add a project with: coding team add ${team}`);
  const repo = url || privateRepoUrl(`${team}-team`, opts);
  if (!repo) throw new TeamError('it is not known where your private repos go. Name the team repo: coding team create <id> <url>');
  const c = check(repo, opts);
  if (!c.usable) throw new TeamError(c.reason);

  const dir = teamDir(repo, opts);
  const before = isRepo(dir);
  let done = false;
  try {
    if (c.state === 'populated') {
      checkoutTeamRepo(repo, opts);
      if (fs.existsSync(path.join(dir, MANIFEST))) throw new TeamError(`${repo} is a team already. Join it with: coding team join ${repo}`);
    }
    const projects = [];
    for (const d of opts.repoDirs || []) projects.push(await planShare(d, opts));
    const bound = loadTeams(opts).teams[team]?.jobClasses?.repo;
    const own = opts.jobClasses || fs.existsSync(path.join(dir, PACKAGE_DIR, TAXONOMY_FILE));
    if (opts.jobClasses && bound && !sameRemote(bound, repo)) throw new TeamError(`team '${team}' already has job classes, in ${bound}`);
    const elsewhere = bound && !sameRemote(bound, repo) ? bound : null;
    const plan = { create: true, team, label: opts.label || loadTeams(opts).teams[team]?.label || team, url: repo, state: c.state, projects, jobClasses: own ? repo : elsewhere };
    if (opts.dryRun || !opts.confirm || !(await opts.confirm(plan))) return { joined: false, plan };

    if (c.state === 'absent' && !createRemote(repo, opts)) throw new TeamError(`could not create ${repo} as a private repo`);
    if (c.state !== 'populated') {
      const run = opts.run || defaultRun;
      fs.mkdirSync(dir, { recursive: true });
      run('git', ['init', '-q', '-b', 'main'], { cwd: dir });
      run('git', ['remote', 'add', 'origin', repo], { cwd: dir });
      fs.writeFileSync(path.join(dir, 'README.md'), `# Team ${plan.label}\n\nWhat this team shares through \`coding\`: names and repo addresses, no learned data.\nKeep it private. Join with:\n\n    coding team join ${repo}\n`);
    }
    if (opts.jobClasses) seedPackage(dir, team, opts);
    const results = await shareProjects(projects, opts);
    const m = publish(dir, repo, { id: team, label: plan.label, ...(elsewhere ? { jobClasses: elsewhere } : {}), projects: [] }, results, opts);
    const notes = bind(m, repo, plan.jobClasses, results, opts);
    done = true;
    const uploaded = opts.upload ? upload(results, opts) : [];
    return { joined: true, plan, projects: results, uploaded, ...(await settle(notes, opts)) };
  } finally {
    if (!done && !before) fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Add local projects to a team joined here. */
export async function add(id, opts = {}) {
  const mine = joinedTeams(opts);
  const team = String(id || (mine.length === 1 ? mine[0][0] : '')).toLowerCase();
  const found = mine.find(([t]) => t === team);
  if (!found) throw new TeamError(`coding team add <id>: ${mine.length ? `one of ${mine.map(([t]) => t).join(', ')}` : 'no team is joined here yet'}`);
  const url = found[1].repo;
  const dir = checkoutTeamRepo(url, opts);
  const m = readManifest(dir);
  const projects = [];
  for (const d of opts.repoDirs || []) {
    const listed = m.projects.find((p) => p.id.toLowerCase() === teamsConfig.projectIdFor(repoKey(d), { ...opts, teamsDoc: loadTeams(opts) }).toLowerCase());
    if (listed && !readRegistry(opts).repos[repoKey(d)]?.knowledge) throw new TeamError(`${listed.id} is in the team already. Take it up with: coding team join ${team}`);
    projects.push(await planShare(d, opts));
  }
  const plan = { add: true, team, label: m.label, url, state: 'populated', projects, jobClasses: null };
  if (opts.dryRun || !opts.confirm || !(await opts.confirm(plan))) return { joined: false, plan };
  const results = await shareProjects(projects, opts);
  const next = publish(dir, url, m, results, opts);
  const notes = bind(next, url, null, results, opts);
  const uploaded = opts.upload ? upload(results, opts) : [];
  return { joined: true, plan, projects: results, uploaded, ...(await settle(notes, opts)) };
}

// ── later, and leaving ───────────────────────────────────────────────────────

/**
 * A team project that was not on this machine when the team was joined, and is
 * now being launched: join its knowledge, which the user agreed to with the
 * team. Without this its fresh, empty checkout would hide the team's clone.
 * A project the user took out of sharing by hand has a `path:` entry, so it is
 * not joined again.
 * @returns {Promise<{team: string, project: string}|null>}
 */
export async function attach(dir, opts = {}) {
  const teams = joinedTeams(opts);
  if (!teams.length) return null;
  const top = (opts.run || defaultRun)('git', ['rev-parse', '--show-toplevel'], { cwd: path.resolve(dir) });
  if (top.code !== 0) return null;
  const repo = repoKey(top.stdout.trim());
  if (isRepo(knowledgeDir(repo))) return null;
  const project = teamsConfig.projectIdFor(repo, { ...opts, teamsDoc: loadTeams(opts) });
  for (const [team, shared] of teams) {
    const repos = [...(rawEntry(team, opts)?.repos || [])];
    const at = repos.findIndex((r) => !refPath(r, opts) && refRemote(r, opts) && String(r.id || '').toLowerCase() === project.toLowerCase());
    if (at < 0) continue;
    const url = refRemote(repos[at], opts);
    const r = await joinKnowledge(repo, url, { ...opts, reload: false, confirm: async () => true });
    if (!r.joined) return null;
    repos[at] = { path: repo };
    setTeam(team, { repos, shared: { ...shared, linked: [...new Set([...(shared.linked || []), project])] } }, opts);
    retireClone(teamDir(url, opts), opts);
    return { team, project };
  }
  return null;
}

/** Undo what joining added. The user's own data, and the team's repos, stay. */
export async function leave(id, opts = {}) {
  const team = String(id || '').toLowerCase();
  const shared = joinedTeams(opts).find(([t]) => t === team)?.[1];
  if (!shared) throw new TeamError(`team '${team}' was not joined here${joinedTeams(opts).length ? ` (joined: ${joinedTeams(opts).map(([t]) => t).join(', ')})` : ''}`);
  const raw = rawEntry(team, opts);
  const others = Object.entries(loadTeams(opts).teams).filter(([t]) => t !== team);
  const nameOf = (r) => r.id || (refPath(r, opts) ? teamsConfig.projectIdFor(refPath(r, opts), { ...opts, teamsDoc: loadTeams(opts) }) : sharedName(refRemote(r, opts)));
  const elsewhere = (r) => others.find(([, t]) => t.shared && (t.repos || []).some((o) => (refPath(r, opts) && o.path && repoKey(o.path) === repoKey(refPath(r, opts))) || sameRemote(o.remote, refRemote(r, opts))));
  const kept = [];
  const left = [];
  const notes = [];
  for (const r of raw.repos || []) {
    const name = nameOf(r);
    const other = elsewhere(r);
    const p = refPath(r, opts);
    if (p && (shared.linked || []).includes(name) && isRepo(knowledgeDir(p))) {
      if (other) {
        // The other team needs the link too: from now on it is that team's.
        notes.push(`${name} stays shared: team ${other[0]} uses it too`);
        setTeam(other[0], { shared: { ...other[1].shared, linked: [...new Set([...(other[1].shared.linked || []), name])] } }, opts);
      } else {
        const l = await leaveKnowledge(p, { ...opts, reload: false });
        left.push({ id: name, backup: l.backup, unpushed: l.unpushed });
      }
    } else if (!p && !other) retireClone(teamDir(refRemote(r, opts), opts), opts);
    if (!(shared.added || []).includes(name)) kept.push(r);
  }
  const patch = { repos: kept.length ? kept : null, shared: null };
  if (shared.boundClasses && sameRemote(raw.jobClasses?.repo, shared.boundClasses)) patch.jobClasses = null;
  setTeam(team, shared.created && !kept.length ? null : patch, opts);
  const doc = loadTeams(opts);
  if (shared.activated && doc.activeSource === '~/.coding/teams.yaml') teamsConfig.writeUserTeams({ active: doc.active.filter((t) => t !== team) }, opts);
  const used = (url) => Object.values(loadTeams(opts).teams).some((t) => sameRemote(t.jobClasses?.repo, url) || sameRemote(t.shared?.repo, url));
  for (const url of new Set([shared.repo, shared.boundClasses].filter(Boolean))) if (!used(url)) retireClone(teamDir(url, opts), opts);
  return { team, url: shared.repo, projects: left, ...(await settle(notes, opts)) };
}

/** Joined teams, and how each of their projects is used here. */
export function teamStatus(opts = {}) {
  return joinedTeams(opts).map(([team, shared]) => {
    const row = { team, url: shared.repo, projects: [] };
    try {
      const m = readManifest(teamDir(shared.repo, opts));
      const raw = rawEntry(team, opts);
      row.label = m.label;
      row.jobClasses = raw?.jobClasses?.repo || null;
      const registry = readRegistry(opts).repos;
      row.projects = m.projects.map((p) => {
        const repo = Object.keys(registry).find((r) => sameRemote(registry[r]?.knowledge, p.knowledge) && isRepo(knowledgeDir(r)));
        const cloned = isRepo(teamDir(p.knowledge, opts));
        return { ...p, repo: repo || null, state: repo ? 'joined' : cloned ? 'read-only' : 'open' };
      });
    } catch (err) { row.error = err.message; }
    return row;
  });
}

// ── CLI ──────────────────────────────────────────────────────────────────────

const out = (s) => process.stdout.write(`${s}\n`);

const items = (n) => `${n} item${n === 1 ? '' : 's'}`;

function describeProject(p, plan) {
  const name = `  ${p.id.padEnd(24)}`;
  if (p.action === 'link') {
    const n = p.preview;
    if (plan.create || plan.add) return `${name} ${items(n.newThere)} to share through ${p.knowledge}${n.state === 'absent' ? ' (will be created, private)' : ''}`;
    return `${name} joins ${p.repo}: you receive ${items(n.newHere)}, they receive ${n.newThere} once you upload`;
  }
  if (p.action === 'clone') return `${name} not on this machine: you get its knowledge, read-only`;
  if (p.action === 'done') return `${name} ${plan.create || plan.add ? 'already shared through' : 'already joined:'} ${p.knowledge}`;
  return `${name} ${p.action === 'waiting' ? 'not yet' : 'NOT JOINED'}: ${p.reason}`;
}

function describe(plan) {
  const write = plan.create || plan.add;
  return [
    plan.create ? `Create team ${plan.label} in ${plan.url}${plan.state === 'absent' ? ' (will be created, private)' : ''}`
      : plan.add ? `Add to team ${plan.label} (${plan.url})` : `Join team ${plan.label} (${plan.url})`,
    ...plan.projects.map((p) => describeProject(p, plan)),
    ...(plan.projects.length ? [] : ['  no projects yet']),
    ...(plan.jobClasses ? [`  ${'job classes'.padEnd(24)} ${plan.jobClasses === plan.url ? 'in the team repo' : plan.jobClasses}`] : []),
    `  uploaded now: ${write ? `${MANIFEST} (project names and repo addresses)` : 'nothing'}`,
    '  never shared: transcripts, raw messages, local file paths, keys',
  ].join('\n');
}

async function ask(question) {
  if (!process.stdin.isTTY) return false;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const a = await new Promise((r) => { rl.question(question, r); });
  rl.close();
  return /^y(es)?$/i.test(a.trim());
}

const USAGE = `coding team [status]              the teams joined here
coding team create <id> [<url>]   start a team with this folder's project (--label <text>, --job-classes)
coding team add <id>              add this folder's project to a team
coding team join <url | id>       join, or take up what was added since
coding team leave <id>            stop sharing; keeps your own data
  --repo <dir>   another project than this folder's (create, add; repeatable)
  --upload       also upload the knowledge of the projects added
  --dry-run      preview only     --yes  do not ask     --json`;

export async function main(argv, base = {}) {
  const args = argv.slice(2);
  const flag = (f) => args.includes(f);
  const vals = (f) => args.flatMap((a, i) => (a === f && args[i + 1] ? [args[i + 1]] : []));
  const [action = 'status', arg, second] = args.filter((a, i) => !a.startsWith('-') && !['--repo', '--label'].includes(args[i - 1]));
  const json = flag('--json');
  if (flag('--help') || flag('-h') || action === 'help') { out(USAGE); return 0; }
  const given = vals('--repo');
  const opts = { ...base, dryRun: flag('--dry-run'), label: vals('--label')[0], jobClasses: flag('--job-classes'), upload: flag('--upload'), repoDirs: given.length ? given : [process.cwd()] };
  const show = (doc, text) => out(json ? JSON.stringify(doc, null, 2) : text);
  let asked = false;
  opts.confirm = async (plan) => {
    asked = true;
    if (!json) out(describe(plan));
    return flag('--yes') || ask(plan.create ? 'Create? [y/N] ' : plan.add ? 'Add? [y/N] ' : 'Join? [y/N] ');
  };
  const nothing = (r) => show(r, asked ? 'Nothing changed.' : `${describe(r.plan)}\nDry run: nothing changed.`);

  if (action === 'status') {
    const rows = teamStatus(opts);
    const word = { joined: 'joined', 'read-only': 'read-only, not on this machine', open: `not joined yet: coding team join` };
    show(rows, rows.length ? rows.map((r) => [
      `${r.label || r.team}  ${r.url}`,
      ...(r.error ? [`  ERROR ${r.error}`] : []),
      ...r.projects.map((p) => `  ${p.id.padEnd(24)} ${word[p.state]}${p.state === 'open' ? ` ${r.team}` : ''}${p.repo ? `  ${p.repo}` : ''}`),
      ...(r.jobClasses ? [`  ${'job classes'.padEnd(24)} ${r.jobClasses}`] : []),
    ].join('\n')).join('\n') : 'No team joined here. Join one with: coding team join <url>\nStart one with: coding team create <id>');
    return rows.some((r) => r.error) ? 1 : 0;
  }
  if (action === 'join') {
    if (!arg) throw new TeamError('coding team join <url>');
    const r = await join(arg, opts);
    if (!r.joined) { nothing(r); return 0; }
    const open = r.projects.filter((p) => ['blocked', 'waiting'].includes(p.action));
    const mine = r.projects.filter((p) => p.linked);
    show(r, [
      `Joined ${r.plan.label}.`,
      ...open.map((p) => describeProject(p, r.plan)),
      ...r.notes.map((n) => `  ${n}`),
      ...mine.map((p) => `  share your side of ${p.id}: coding sync --push --repo ${p.repo}`),
      ...(open.length ? [`  then, for the open ones: coding team join ${r.plan.team}`] : []),
    ].join('\n'));
    return open.some((p) => p.action === 'blocked') ? 1 : 0;
  }
  if (action === 'create' || action === 'add') {
    const r = action === 'create' ? await create(arg, second, opts) : await add(arg, opts);
    if (!r.joined) { nothing(r); return 0; }
    if (!opts.upload && !json && r.projects.length && await ask(`Upload the knowledge of ${r.projects.map((p) => p.id).join(', ')} now? Teammates get nothing before that. [y/N] `)) r.uploaded = upload(r.projects, opts);
    const sent = new Set(r.uploaded.filter((u) => u.pushed).map((u) => u.id));
    show(r, [
      action === 'create' ? `Created team ${r.plan.label}.` : `Added to team ${r.plan.label}.`,
      ...r.uploaded.map((u) => `  ${u.id}: ${u.pushed ? 'uploaded' : `NOT uploaded, ${u.error}`}`),
      ...r.projects.filter((p) => !sent.has(p.id)).map((p) => `  not uploaded yet: coding sync --push --repo ${p.repo}`),
      ...r.notes.map((n) => `  ${n}`),
      `Teammates join with: coding team join ${r.plan.url}`,
      'Give them access, with write permission, to:',
      ...[r.plan.url, ...r.projects.map((p) => p.knowledge)].map((u) => `  ${u}`),
    ].join('\n'));
    return r.uploaded.some((u) => !u.pushed) ? 1 : 0;
  }
  if (action === 'leave') {
    if (!arg) throw new TeamError('coding team leave <id>');
    if (opts.dryRun) throw new TeamError('leave has no preview; coding team status shows what is joined');
    if (!flag('--yes') && !(await ask(`Leave team ${arg}? What you learned stays on this machine. [y/N] `))) { out('Nothing changed.'); return 0; }
    const r = await leave(arg, opts);
    show(r, [
      `Left ${r.team}. Your own data stays here; the team's repos are unchanged.`,
      ...r.projects.map((p) => `  ${p.id}: no longer shared${p.unpushed ? ', and some of it was never uploaded' : ''}`),
      ...r.notes.map((n) => `  ${n}`),
    ].join('\n'));
    return 0;
  }
  throw new TeamError(`unknown command: ${action}\n${USAGE}`);
}

if (isMainModule(import.meta.url)) {
  main(process.argv).then((code) => { process.exitCode = code; }, (err) => {
    process.stderr.write(`coding team: ${err.message}\n`);
    process.exitCode = 1;
  });
}
