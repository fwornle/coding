#!/usr/bin/env node
/**
 * Release notes from the conventional commits since the previous release.
 *
 *   node scripts/release/notes.mjs [--version x.y.z] [--since <ref>] [--repo .]
 *
 * "Previous release" = the highest `v<x.y.z>` tag at or above the release line's
 * start (FIRST_RELEASE) that is older than this version. The v7.x tags are
 * milestones, not releases, so the FIRST release counts from the newest tag
 * there is (the last milestone) and says so.
 *
 * Merge commits are skipped (--no-merges): the branch commits they bring in are
 * what carry the conventional subjects, and listing both would name each
 * change twice. Subjects that are not conventional commits are left out.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { isMainModule as isMainEntry } from '../../lib/utils/esm-cli.js';

const require = createRequire(import.meta.url);
const { compareVersions, VERSION_RE } = require('../../lib/install/layout.cjs');

export const FIRST_RELEASE = '8.0.0';
const SECTIONS = [
  ['feat', 'Features'],
  ['fix', 'Fixes'],
  ['perf', 'Performance'],
];
// A feature built up in `wip(...)` commits has no `feat` commit of its own —
// 8.0.1's notes left out coding-install.sh that way. Such commits are listed
// with the features.
const SECTION_OF = { wip: 'feat' };
// Every other conventional type (ci, install, hooks, docs, …) goes under one
// "Other changes" section after these. Without it a release made only of such
// commits (8.2.3: an installer offer, CI and hook changes) had notes that said
// "Changes since v8.2.2." and listed nothing. The version bump itself is not a
// change worth listing.
const isReleaseBump = (c) => c.type === 'chore' && c.scope === 'release';
// A first release spans months of work; listing every fix there buries the features.
const MAX_LISTED = 60;

const git = (repo, args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', maxBuffer: 1 << 28 }).trim();

export function previousRelease(repo, version) {
  const tags = git(repo, ['tag', '--list', 'v*'])
    .split('\n')
    .map((t) => t.slice(1))
    .filter((v) => VERSION_RE.test(v) && compareVersions(v, FIRST_RELEASE) >= 0 && compareVersions(v, version) < 0)
    .sort(compareVersions);
  return tags.length ? `v${tags.at(-1)}` : null;
}

const CC = /^(?<type>[a-z]+)(?:\((?<scope>[^)]+)\))?(?<bang>!)?:\s*(?<subject>.+)$/;

export function parseCommits(lines) {
  const out = [];
  for (const line of lines) {
    const [sha, subject, body = ''] = line.split('\x1f');
    if (!subject) continue;
    const m = CC.exec(subject);
    if (!m) continue;
    const breaking = !!m.groups.bang || /^BREAKING[ -]CHANGE:/m.test(body);
    out.push({ sha, type: m.groups.type, scope: m.groups.scope ?? null, subject: m.groups.subject, breaking });
  }
  return out;
}

/** Conventional commits reachable from HEAD but not from `since`, merges unfolded. */
function commitsSince(repo, since) {
  const range = since ? [`${since}..HEAD`] : ['HEAD'];
  const raw = git(repo, ['log', '--no-merges', '--format=%h%x1f%s%x1f%b%x1e', ...range]);
  return parseCommits(raw.split('\x1e').map((s) => s.trim()).filter(Boolean));
}

export function renderNotes({ version, since, sinceIsMilestone, commits }) {
  const line = (c) => `- ${c.scope ? `**${c.scope}:** ` : ''}${c.subject} (${c.sha})`;
  const parts = [`## coding ${version}`, ''];
  if (!since) parts.push('First release.', '');
  else if (sinceIsMilestone) parts.push(`First release of the ${version.split('.')[0]}.x line. Changes since the ${since} milestone.`, '');
  else parts.push(`Changes since ${since}.`, '');

  const breaking = commits.filter((c) => c.breaking);
  if (breaking.length) parts.push('### Breaking changes', '', ...breaking.map(line), '');

  const section = (title, list, render) => {
    if (!list.length) return;
    parts.push(`### ${title}`, '');
    if (list.length > MAX_LISTED) {
      parts.push(...list.slice(0, MAX_LISTED).map(render), `- …and ${list.length - MAX_LISTED} more`, '');
    } else parts.push(...list.map(render), '');
  };
  const sectioned = new Set(SECTIONS.map(([type]) => type));
  for (const [type, title] of SECTIONS) {
    section(title, commits.filter((c) => (SECTION_OF[c.type] ?? c.type) === type), line);
  }
  // Labelled with the type as well, since the section heading no longer says it.
  const otherLine = (c) => `- **${c.type}${c.scope ? `(${c.scope})` : ''}:** ${c.subject} (${c.sha})`;
  section(
    'Other changes',
    commits.filter((c) => !sectioned.has(SECTION_OF[c.type] ?? c.type) && !isReleaseBump(c)),
    otherLine,
  );
  parts.push(
    '### Install',
    '',
    'New machine:',
    '',
    '```bash',
    'curl -fsSL https://github.com/fwornle/coding/releases/latest/download/coding-install.sh | bash',
    '```',
    '',
    'It downloads `coding-' + version + '.tar.gz`, checks it against the `.sha256` file, installs it into',
    '`~/.coding/releases/' + version + '` and runs its installer (options such as `--features=learning` pass through).',
    'Then check the install with `bash ~/.coding/releases/current/scripts/release/verify-install.sh`.',
    '',
    'Already installed: `coding update` (or the **Update** button / the `⬆` on the status line); `coding update --rollback` goes back.',
    '',
    'Service images: `ghcr.io/fwornle/coding-services:' + version + '` (linux/amd64, linux/arm64).',
    '',
  );
  return parts.join('\n');
}

/**
 * The highest-numbered `v*` milestone tag merged into HEAD (other than this
 * version's own tag). By version, not by `git describe`: describe measures
 * distance through merge history and picked v7.3 over v7.6 for 8.0.0.
 * Milestone tags are loose (`v7.6`), so they are compared as number lists.
 */
export function lastMilestone(repo, version) {
  const nums = (t) => t.slice(1).split(/[.-]/).map((x) => (/^\d+$/.test(x) ? Number(x) : -1));
  const cmp = (a, b) => {
    const x = nums(a);
    const y = nums(b);
    for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
    return 0;
  };
  const tags = git(repo, ['tag', '--merged', 'HEAD', '--list', 'v*'])
    .split('\n')
    .filter((t) => /^v\d+(\.\d+)*$/.test(t) && t !== `v${version}`)
    .sort(cmp);
  return tags.at(-1) ?? null;
}

export function buildNotes({ repo, version, since } = {}) {
  repo = path.resolve(repo ?? path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..'));
  version ??= JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8')).version;
  let sinceIsMilestone = false;
  if (!since) {
    since = previousRelease(repo, version);
    if (!since) {
      since = lastMilestone(repo, version);
      sinceIsMilestone = !!since;
    }
  }
  return renderNotes({ version, since, sinceIsMilestone, commits: commitsSince(repo, since) });
}

if (isMainEntry(import.meta.url)) {
  const args = process.argv.slice(2);
  const opt = (n) => {
    const i = args.indexOf(`--${n}`);
    return i >= 0 ? args[i + 1] : undefined;
  };
  process.stdout.write(buildNotes({ repo: opt('repo'), version: opt('version'), since: opt('since') }));
}
