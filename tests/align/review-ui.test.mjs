// align without a KB (deployments step 2): the local review store behind
// submit / apply / stats, and align ui's server (API + page).
import { describe, test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { reviewStore } from '../../lib/align/review-store.mjs';
import { createHandler } from '../../lib/align/ui-server.mjs';
import { existingChangesets, getSettings, putSettings, recordOutcome, submitRun, withdrawResolved } from '../../lib/align/changesets.mjs';
import { alignmentStats } from '../../lib/align/precision.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'align-review-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const side = (role, source, sourceKind, itemId, quote) => ({ role, source, sourceKind, itemId, title: itemId, url: `https://x/${itemId}`, locator: {}, quote, quoteVerified: true });
const finding = (id) => ({
  id, rawId: id, kind: 'outdated', topic: 'behaviour', priority: 'P1', status: 'new', dismissed: false,
  sides: [side('target', 'pack', 'pack', 'pack:jobs.md', 'POST /v1/jobs'), side('other', 'conf', 'confluence', 'conf:1', 'POST /v2/jobs')],
  supports: { side: 'conf', reason: 'r', by: 'judge' },
  proposal: [{ source: 'pack', sourceKind: 'pack', itemId: 'pack:jobs.md', current: 'POST /v1/jobs', proposed: 'POST /v2/jobs', action: 'pull-request' }],
  readings: { first: {}, second: {}, agree: true },
});
const run = (id, findings, extra = {}) => ({ run: { id, startedAt: '2026-12-14T10:00:00Z', judge: {} }, findings, ...extra });

describe('local review store (no KB)', () => {
  const file = path.join(tmp, 'a', 'review.json');
  const url = pathToFileURL(file).href;

  test('submit holds, a second submit adds nothing; decisions, settings, outcomes and withdraw work as on a KB', async () => {
    assert.deepEqual((await submitRun(run('r1', [finding('f1'), finding('f2'), finding('f3')]), { kbUrl: url })).map((r) => r.result), ['held', 'held', 'held']);
    assert.deepEqual((await submitRun(run('r2', [finding('f1')]), { kbUrl: url })).map((r) => r.result), ['exists (held)']);
    const store = reviewStore(file);
    const [a, b] = (await existingChangesets(url)).sort((x, y) => x.finding.id.localeCompare(y.finding.id));
    assert.equal((await store('POST', `/changesets/${a.id}/accept`, { by: 'frank' })).body.data.status, 'accepted');
    assert.equal((await store('POST', `/changesets/${b.id}/reject`, { by: 'frank', note: 'no' })).body.data.review.note, 'no');
    assert.equal((await store('POST', `/changesets/${b.id}/accept`, { by: 'frank' })).status, 409);
    await recordOutcome(url, a.id, { edit: 0, action: 'pull-request', status: 'done', ref: 'https://g/pull/1', by: 'align' });
    assert.equal(await getSettings(url), null);
    await putSettings(url, { actions: { pack: { default: 'issue' } } }, 'frank');
    assert.deepEqual([(await getSettings(url)).settings.actions.pack.default, (await getSettings(url)).by], ['issue', 'frank']);
    const gone = await withdrawResolved(run('r3', [], { resolved: [finding('f3')] }), { kbUrl: url });
    assert.deepEqual(gone.map((g) => g.result), ['withdrawn']);
    const s = alignmentStats(await existingChangesets(url));
    assert.deepEqual([s.accepted, s.rejected, s.held, s.discarded, s.outcomes.done], [1, 1, 0, 1, 1]);
  });

  test('summary, filters, unknown ids and what a local review cannot do', async () => {
    const store = reviewStore(path.join(tmp, 'b', 'review.json'));
    assert.equal((await store('GET', '/changesets/summary')).body.data.held, 0);
    assert.equal((await store('POST', '/changesets', { kind: 'add', ops: [] })).status, 400);
    assert.deepEqual((await store('GET', '/changesets/nope')).body, { success: false, error: 'changeset nope not found' });
    assert.equal((await store('GET', '/entities/x')).status, 404);
  });
});

describe('align ui server', () => {
  test('serves the page and the local API; a KB is passed through', async () => {
    const ui = path.join(tmp, 'ui');
    fs.mkdirSync(path.join(ui, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(ui, 'index.html'), '<div id="root"></div>');
    fs.writeFileSync(path.join(ui, 'assets', 'a.js'), 'x');
    const kb = http.createServer((req, res) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ success: true, data: { via: 'kb', path: req.url, who: req.headers['x-reviewer'] ?? null } })); });
    await new Promise((r) => kb.listen(0, '127.0.0.1', r));
    const listen = async (handler) => {
      const s = http.createServer(handler);
      await new Promise((r) => s.listen(0, '127.0.0.1', r));
      return [s, `http://127.0.0.1:${s.address().port}`];
    };
    const [local, lu] = await listen(createHandler({ cfg: { workdir: path.join(tmp, 'c') }, ui }));
    const [proxied, pu] = await listen(createHandler({ cfg: { workdir: path.join(tmp, 'd') }, kbUrl: `http://127.0.0.1:${kb.address().port}`, ui }));
    try {
      assert.match(await (await fetch(`${lu}/?scope=sources`)).text(), /id="root"/);
      assert.equal(await (await fetch(`${lu}/assets/a.js`)).text(), 'x');
      assert.match(await (await fetch(`${lu}/some/route`)).text(), /id="root"/); // SPA fallback
      assert.equal((await fetch(`${lu}/..%2f..%2fetc/passwd`)).status !== 500, true);
      assert.equal((await (await fetch(`${lu}/api/v1/changesets/summary`)).json()).data.kb, 'local');
      // another host name (DNS rebinding) or a foreign Origin is refused
      const asked = (headers) => new Promise((resolve) => {
        http.get(`${lu}/api/v1/changesets/summary`, { headers }, (r) => { r.resume(); resolve(r.statusCode); });
      });
      assert.equal(await asked({ host: 'evil.example:80' }), 403);
      assert.equal(await asked({ origin: 'https://evil.example' }), 403);
      assert.equal(await asked({ origin: lu }), 200);
      const put = await fetch(`${lu}/api/v1/changesets/settings/source-alignment`, { method: 'PUT', headers: { 'content-type': 'application/json', 'x-reviewer': 'ann' }, body: JSON.stringify({ settings: { actions: {} } }) });
      assert.equal((await put.json()).data.by, 'ann');
      const via = (await (await fetch(`${pu}/api/v1/changesets?source=source-alignment`, { headers: { 'x-reviewer': 'ann' } })).json()).data;
      assert.deepEqual(via, { via: 'kb', path: '/api/v1/changesets?source=source-alignment', who: 'ann' });
    } finally {
      for (const s of [local, proxied, kb]) await new Promise((r) => s.close(r));
    }
  });
});
