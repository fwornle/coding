/**
 * coding release-notes (lib/install/update.mjs releaseNotes, lib/release/release-notes.mjs):
 * the newest releases' notes from GitHub's release API, curl faked.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { releaseNotes, releasesApi } from '../../lib/install/update.mjs';
import { parseLast, printReleases } from '../../lib/release/release-notes.mjs';

const body = (v, prev) => `## coding ${v}\n\nChanges since v${prev}.\n\n### Fixes\n\n- **x:** fix in ${v} (abc1234)\n\n### Install\n\nNew machine:\n\n\`\`\`bash\ncurl …\n\`\`\`\n`;
const API = [
  { tag_name: 'v8.2.3', published_at: '2026-12-05T08:17:41Z', body: body('8.2.3', '8.2.2') },
  { tag_name: 'v8.2.4-rc', published_at: '2026-12-05T09:00:00Z', body: 'draft', draft: true },
  { tag_name: 'v8.2.2', published_at: '2026-12-04T16:21:09Z', body: body('8.2.2', '8.2.1') },
  { tag_name: 'v8.2.1', published_at: '2026-12-02T15:41:26Z', body: body('8.2.1', '8.2.0') },
];

function fakeCurl(answer = { ok: true, stdout: JSON.stringify(API), stderr: '' }) {
  const calls = [];
  return { calls, exec: async (cmd, args) => { calls.push([cmd, ...args]); return answer; } };
}

function io() {
  const lines = { out: [], err: [] };
  return { lines, out: (l) => lines.out.push(l), err: (l) => lines.err.push(l) };
}

test('the API of a GitHub releases URL; any other base has none', () => {
  assert.equal(releasesApi('https://github.com/fwornle/coding/releases'), 'https://api.github.com/repos/fwornle/coding/releases');
  assert.equal(releasesApi('file:///tmp/server'), null);
  assert.equal(releasesApi('https://example.com/o/r/releases'), null);
});

test('-n N / --last N, default 5', () => {
  assert.equal(parseLast([]), 5);
  assert.equal(parseLast(['-n', '2']), 2);
  assert.equal(parseLast(['--last', '9']), 9);
  assert.equal(parseLast(['-n', '0']), null);
  assert.equal(parseLast(['two']), null);
});

test('the newest N releases (drafts left out), installed marked, heading and Install section dropped', async () => {
  const { exec, calls } = fakeCurl();
  const o = io();
  const code = await releaseNotes({ last: 2, version: '8.2.2', exec, env: {}, ...o });
  assert.equal(code, 0);
  assert.equal(calls[0].at(-1), 'https://api.github.com/repos/fwornle/coding/releases?per_page=2');
  assert.deepEqual(o.lines.out, [
    'coding 8.2.3 · 2026-12-05', '  Changes since v8.2.2.', '', '  ### Fixes', '', '  - **x:** fix in 8.2.3 (abc1234)',
    '',
    'coding 8.2.2 · 2026-12-04  (installed)', '  Changes since v8.2.1.', '', '  ### Fixes', '', '  - **x:** fix in 8.2.2 (abc1234)',
  ]);
});

test('after an update: only the releases newer than the one it replaced', async () => {
  const o = io();
  await releaseNotes({ after: '8.2.1', version: '8.2.3', exec: fakeCurl().exec, env: {}, ...o });
  assert.deepEqual(o.lines.out.filter((l) => l.startsWith('coding ')), ['coding 8.2.3 · 2026-12-05  (installed)', 'coding 8.2.2 · 2026-12-04']);
});

test('a failed read, or a base with no release API: exit 1, said why', async () => {
  const down = io();
  assert.equal(await releaseNotes({ exec: fakeCurl({ ok: false, status: 22, stderr: 'curl: (22) 403' }).exec, env: {}, ...down }), 1);
  assert.match(down.lines.err[0], /could not read https:\/\/api\.github\.com\/repos\/fwornle\/coding\/releases: curl: \(22\) 403/);
  const file = io();
  assert.equal(await releaseNotes({ exec: fakeCurl().exec, env: { CODING_RELEASE_URL: 'file:///srv' }, ...file }), 1);
  assert.match(file.lines.err[0], /file:\/\/\/srv is not a GitHub releases URL/);
});

test('printReleases: a release whose body could not be read says so and the rest still print', () => {
  const o = io();
  printReleases([{ tag: 'v2.0.0', error: 'HTTP 502' }, { tag: 'v1.0.0', publishedAt: '2026-01-01T00:00:00Z', body: 'one\n' }], { product: 'p', ...o });
  assert.deepEqual(o.lines.out, ['p 2.0.0 · ', '', 'p 1.0.0 · 2026-01-01', '  one']);
  assert.deepEqual(o.lines.err, ['  could not read the notes of v2.0.0: HTTP 502']);
});

test('a token in GH_TOKEN is sent; a 403 without one names the anonymous limit', async () => {
  const { exec, calls } = fakeCurl();
  await releaseNotes({ exec, env: { GH_TOKEN: 't0k' }, ...io() });
  assert.ok(calls[0].includes('Authorization: Bearer t0k'));
  const o = io();
  await releaseNotes({ exec: fakeCurl({ ok: false, status: 22, stderr: 'curl: (22) The requested URL returned error: 403' }).exec, env: {}, ...o });
  assert.match(o.lines.err[1], /60 an hour per IP: set GH_TOKEN/);
});
