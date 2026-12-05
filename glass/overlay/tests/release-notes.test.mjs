/**
 * Release notes: the body the release workflow writes from EXTRACTED.json, and
 * `glass release-notes` reading the last releases back. gh is faked.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { notesMarkdown, parseLast, showReleaseNotes } = await import('../lib/glass/release-notes.mjs');

const extracted = {
  sources: { coding: { sha: 'efac6c5e0000' }, proxy: { sha: '955c1d900000' } },
  release: {
    version: '0.1.108',
    since: { version: '0.1.107', coding: 'e8f58ec3' },
    summary: 'kgbench calls under kgbench-<agent>',
    changes: [{ title: 'kgbench: label opencode cells\' calls', ref: 'fwornle/coding#66' }],
  },
};

test('the release body: summary, changes since the previous release, provenance', () => {
  assert.equal(notesMarkdown(extracted), [
    'kgbench calls under kgbench-<agent>',
    '',
    'Changes since 0.1.107:',
    "- kgbench: label opencode cells' calls (fwornle/coding#66)",
    '',
    'Extracted from:',
    '- coding@efac6c5e',
    '- proxy@955c1d90',
    '',
    'Install: see README.md (Node >= 22.13, no build step, no registry access needed).',
  ].join('\n'));
});

test('an EXTRACTED.json without release notes still gives provenance and install', () => {
  const body = notesMarkdown({ sources: extracted.sources });
  assert.match(body, /^Extracted from:\n- coding@efac6c5e\n- proxy@955c1d90\n\nInstall:/);
});

test('-n N / --last N, default 5; anything else is refused', () => {
  assert.equal(parseLast([]), 5);
  assert.equal(parseLast(['-n', '3']), 3);
  assert.equal(parseLast(['--last', '12']), 12);
  assert.equal(parseLast(['-n', '0']), null);
  assert.equal(parseLast(['-n']), null);
  assert.equal(parseLast(['3']), null);
});

function fakeGh(releases, { fail } = {}) {
  const calls = [];
  const exec = (cmd, args) => {
    calls.push(args.join(' '));
    if (fail === 'missing') return { error: Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' }) };
    if (fail === 'auth') return { status: 1, stdout: '', stderr: 'HTTP 401: Bad credentials' };
    if (args[1] === 'list') {
      const limit = Number(args[args.indexOf('--limit') + 1]);
      return { status: 0, stdout: JSON.stringify(releases.slice(0, limit).map(({ tagName, publishedAt }) => ({ tagName, publishedAt }))) };
    }
    const r = releases.find((x) => x.tagName === args[2]);
    return { status: 0, stdout: `${r.body}\n` };
  };
  return { exec, calls };
}

const RELEASES = ['0.1.108', '0.1.107', '0.1.106'].map((v, i) => ({
  tagName: `v${v}`, publishedAt: `2026-12-0${5 - i}T08:47:32Z`,
  body: `change in ${v}\n\nExtracted from:\n- coding@abc\n\nInstall: see README.md (Node >= 22.13, no build step, no registry access needed).`,
}));

function io() {
  const lines = { out: [], err: [] };
  return { lines, out: (l) => lines.out.push(l), err: (l) => lines.err.push(l) };
}

test('the newest N releases, the installed one marked, the install line left out', () => {
  const { exec, calls } = fakeGh(RELEASES);
  const o = io();
  assert.equal(showReleaseNotes({ exec, repo: 'github.com/o/glass', version: '0.1.107', last: 2, ...o }), 0);
  assert.match(calls[0], /--limit 2/);
  assert.deepEqual(o.lines.out, [
    'glass 0.1.108 · 2026-12-05', '  change in 0.1.108', '', '  Extracted from:', '  - coding@abc',
    '',
    'glass 0.1.107 · 2026-12-04  (installed)', '  change in 0.1.107', '', '  Extracted from:', '  - coding@abc',
  ]);
});

test('after an update: only the releases newer than the version it replaced', () => {
  const { exec } = fakeGh(RELEASES);
  const o = io();
  showReleaseNotes({ exec, repo: 'github.com/o/glass', version: '0.1.108', after: '0.1.106', ...o });
  assert.deepEqual(o.lines.out.filter((l) => l.startsWith('glass ')), ['glass 0.1.108 · 2026-12-05  (installed)', 'glass 0.1.107 · 2026-12-04']);
});

test('no gh, or gh refused: exit 1 with what to do', () => {
  const missing = io();
  assert.equal(showReleaseNotes({ exec: fakeGh([], { fail: 'missing' }).exec, repo: 'github.com/o/glass', version: '1.0.0', ...missing }), 1);
  assert.match(missing.lines.err[0], /needs the GitHub CLI.*https:\/\/github\.com\/o\/glass\/releases/);
  const auth = io();
  assert.equal(showReleaseNotes({ exec: fakeGh([], { fail: 'auth' }).exec, repo: 'github.com/o/glass', version: '1.0.0', hint: () => '  logged in?', ...auth }), 1);
  assert.deepEqual(auth.lines.err, ['glass: could not list the releases of github.com/o/glass: HTTP 401: Bad credentials', '  logged in?']);
});
