// tests/usage-summary-worker.test.mjs — glass's summary worker answers what the
// daemon would have computed inline: the same union (glass + coding, VS Code rows
// in or out), byte for byte, off the daemon's thread.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const { initTokenDb, resolveTokenDbPath, getSummary } = await import('../proxy/dist/token-usage.js');
const { openCombined } = await import('../lib/glass/combined.mjs');
const { createSummaryRunner } = await import('../proxy/proxy-bridge/usage-summary-runner.mjs');

const dirs = [];
const runners = [];
const handles = [];
after(async () => {
  // Close every connection first: Windows refuses to delete an open file (EBUSY).
  // The workers hold their own; closing a runner terminates its worker, which
  // releases them once it has exited.
  for (const h of handles) { try { h.db.close(); } catch { /* already closed */ } }
  for (const r of runners) r.close();
  await new Promise((resolve) => setTimeout(resolve, 250));
  for (const d of dirs) {
    try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* a temp dir; the OS cleans it */ }
  }
});
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'glass-summary-worker-')); dirs.push(d); return d; };
const now = Date.now();
const at = (minAgo) => new Date(now - minAgo * 60_000).toISOString();

function seed(dir, rows) {
  const h = initTokenDb(dir);
  handles.push(h);
  const ins = h.db.prepare(`INSERT INTO token_usage (id, timestamp, provider, model, process, input_tokens, output_tokens, total_tokens, user_hash, task_id, agent)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  rows.forEach((r, i) => ins.run(i + 1, r.at, r.provider, 'm', r.process ?? 'p', r.input, 0, r.input, 'cladpt', r.task ?? '', r.agent ?? ''));
  return { handle: h, path: resolveTokenDbPath(dir) };
}

function fixture() {
  const glass = seed(tmp(), [
    { at: at(5), provider: 'claude-code-max', input: 100, task: 'glass-claude-1', agent: 'claude' },
    { at: at(4), provider: 'gh-copilot', input: 10, task: 'glass-copilot-2', agent: 'copilot' },
    // VS Code's estimated Copilot Chat rows: counted unless includeVscode is false.
    { at: at(3), provider: 'gh-copilot', input: 40, agent: 'vscode' },
  ]);
  const coding = seed(tmp(), [
    { at: at(5), provider: 'claude-code-max', input: 100, task: 'glass-claude-1', agent: 'claude' },
    { at: at(3), provider: 'gh-copilot', input: 1000, process: 'bg-ukb' },
  ]);
  return { glass, coding };
}

function runner(glassPath) {
  const r = createSummaryRunner({
    dbPath: glassPath,
    workerUrl: new URL('../lib/glass/usage-summary-worker.mjs', import.meta.url),
  });
  runners.push(r);
  return r;
}

const OPTS = [{ hours: 24 }, { hours: 87_600, cells: true }, { hours: 24, scope: 'fg', exclude: ['gh-copilot'] }];

test('glass alone, VS Code counted: the worker answers getSummary over glass\'s own table', async () => {
  const { glass } = fixture();
  const summarize = runner(glass.path);
  for (const opts of OPTS) {
    assert.equal(await summarize({ ...opts, source: { coding: null, vscode: true } }), JSON.stringify(getSummary(glass.handle, opts)));
  }
});

test('VS Code left out, and coding included: the worker answers the same union the daemon builds', async () => {
  const { glass, coding } = fixture();
  const summarize = runner(glass.path);
  for (const source of [{ coding: null, vscode: false }, { coding: coding.path, vscode: true }, { coding: coding.path, vscode: false }]) {
    const inline = openCombined(glass.path, source.coding, { vscode: source.vscode });
    try {
      for (const opts of OPTS) {
        assert.equal(await summarize({ ...opts, source }), JSON.stringify(getSummary(inline, opts)), JSON.stringify({ source, opts }));
      }
    } finally { inline.db.close(); }
  }
  // the selection really changes the answer, so the worker did reopen
  const all = JSON.parse(await summarize({ hours: 24, source: { coding: coding.path, vscode: true } })).total_tokens;
  const glassOnly = JSON.parse(await summarize({ hours: 24, source: { coding: null, vscode: true } })).total_tokens;
  assert.equal(all - glassOnly, 1000, 'coding\'s own bg-ukb row is in the union, its copy of the glass call is not');
});

test('an unreadable coding DB falls back to glass\'s own table, as the daemon does', async () => {
  const { glass } = fixture();
  const summarize = runner(glass.path);
  const got = await summarize({ hours: 24, source: { coding: path.join(tmp(), 'missing.db'), vscode: true } });
  assert.equal(got, JSON.stringify(getSummary(glass.handle, { hours: 24 })));
});
