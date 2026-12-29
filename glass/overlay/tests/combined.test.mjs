// tests/combined.test.mjs — glass's usage views with coding's figures added:
// finding coding's token DB, the read-only union, and coding's copies of glass
// sessions counted once.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const { initTokenDb, resolveTokenDbPath, getSummary, getRecent } = await import('../proxy/dist/token-usage.js');
const combinedMod = await import('../lib/glass/combined.mjs');
const { codingTokenDb, openCombined, createUsageSource } = combinedMod;

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'glass-combined-'));
const now = Date.now();
const at = (minAgo) => new Date(now - minAgo * 60_000).toISOString();

function seed(dir, rows) {
  const h = initTokenDb(dir);
  const ins = h.db.prepare(`INSERT INTO token_usage (id, timestamp, provider, model, process, input_tokens, output_tokens, total_tokens, user_hash, task_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  rows.forEach((r, i) => ins.run(i + 1, r.at, r.provider, 'm', r.process ?? 'p', r.input, 0, r.input, 'cladpt', r.task ?? ''));
  h.db.close();
  return resolveTokenDbPath(dir);
}

function pair() {
  const glass = seed(tmp(), [
    { at: at(5), provider: 'claude-code-max', input: 100, task: 'glass-claude-1' },
    { at: at(4), provider: 'gh-copilot', input: 10, task: 'glass-copilot-2' },
    // An unbound call: its empty task id must not match coding's untagged rows.
    { at: at(4), provider: 'gh-copilot', input: 1 },
  ]);
  const coding = seed(tmp(), [
    // glass forwarded this one through coding's proxy: the same call, recorded twice.
    { at: at(5), provider: 'claude-code-max', input: 100, task: 'glass-claude-1' },
    // coding's own work, and a glass session from before this glass home existed.
    { at: at(3), provider: 'gh-copilot', input: 1000, process: 'bg-ukb' },
    { at: at(2), provider: 'claude-code-max', input: 7, task: 'coding-session-9' },
    { at: at(1), provider: 'anthropic-api', input: 50, task: 'glass-opencode-old' },
  ]);
  return { glass, coding };
}

test('the union: glass rows plus coding\'s, with coding\'s copy of a glass session dropped', () => {
  const { glass, coding } = pair();
  const h = openCombined(glass, coding);
  const s = getSummary(h, { hours: 1 });
  assert.equal(s.total_calls, 6, '3 glass + 3 coding-only; the shared call once');
  assert.equal(s.total_input, 100 + 10 + 1 + 1000 + 7 + 50);
  assert.deepEqual(getRecent(h, { limit: 10 }).data.map((r) => r.task_id).filter((t) => t === 'glass-claude-1'), ['glass-claude-1']);
  // The account selection filters the union like any other read.
  assert.equal(getSummary(h, { hours: 1, exclude: ['gh-copilot'] }).total_calls, 3);
  h.db.close();
});

test("coding's rebuild of a glass session from the agent's own files is dropped; a concurrent session elsewhere is kept", () => {
  const rows = (dir, list) => {
    const h = initTokenDb(dir);
    const ins = h.db.prepare(`INSERT INTO token_usage (id, timestamp, provider, model, process, input_tokens, output_tokens, total_tokens, user_hash, task_id, agent, project)
      VALUES (?, ?, 'github-copilot', 'm', ?, ?, 0, ?, ?, ?, 'opencode', ?)`);
    list.forEach((r, i) => ins.run(i + 1, r.at, r.process, r.input, r.input, r.hash, r.task ?? '', r.project));
    h.db.close();
    return resolveTokenDbPath(dir);
  };
  // glass measured an opencode session in repo "rec" on the wire, 20 to 10 min ago.
  const glass = rows(tmp(), [
    { at: at(20), process: 'opencode', input: 1, hash: 'opcadt', task: 'glass-opencode-1', project: 'rec' },
    { at: at(10), process: 'opencode', input: 2, hash: 'opcadt', task: 'glass-opencode-1', project: 'rec' },
  ]);
  const coding = rows(tmp(), [
    // coding's opencode adapter rebuilt the same session: dropped (inside ±2 min).
    { at: at(21), process: 'token-adapter-opencode', input: 100, hash: 'opnadt', project: 'rec' },
    { at: at(15), process: 'token-adapter-opencode', input: 200, hash: 'opnadt', project: 'rec' },
    // A second session at the same time, in another repo: kept.
    { at: at(15), process: 'token-adapter-opencode', input: 1000, hash: 'opnadt', project: 'other' },
    // Same repo, but after the glass session ended: kept.
    { at: at(2), process: 'token-adapter-opencode', input: 10000, hash: 'opnadt', project: 'rec' },
    // A wire row coding's proxy recorded in the window is not a rebuild: kept.
    { at: at(15), process: 'opencode', input: 100000, hash: 'opcadt', project: 'rec' },
  ]);
  const c = openCombined(glass, coding);
  try {
    const { total } = c.db.prepare('SELECT SUM(input_tokens) AS total FROM token_usage').get();
    assert.equal(total, 1 + 2 + 1000 + 10000 + 100000);
  } finally {
    c.db.close();
  }
});

test("coding's totals of a glass Copilot session are dropped by their tokens: outside a repo, and closed long after the last call", () => {
  const rows = (dir, list) => {
    const h = initTokenDb(dir);
    const ins = h.db.prepare(`INSERT INTO token_usage (id, timestamp, provider, model, process, input_tokens, cache_read_tokens, output_tokens, total_tokens, user_hash, task_id, tool_call_id, agent, project, granularity_tier)
      VALUES (?, ?, 'copilot', ?, 'token-adapter-copilot', ?, ?, ?, 0, 'copadt', ?, ?, 'copilot', ?, ?)`);
    list.forEach((r, i) => ins.run(i + 1, r.at, r.model ?? 'm', r.input, r.cached ?? 0, r.output, r.task, `${r.task}:${i}`, r.project, r.tier ?? 'per-session-aggregate'));
    h.db.close();
    return resolveTokenDbPath(dir);
  };
  const wire = { tier: 'per-llm-call' };
  const glass = rows(tmp(), [
    // Run in a plain folder: glass files the folder's name, coding no project.
    { ...wire, at: at(300), task: 'glass-copilot-1', project: 'live', input: 24330, output: 79 },
    { ...wire, at: at(299), task: 'glass-copilot-1', project: 'live', input: 24401, output: 18 },
    // Run in a repo with two models and a side call, then left open for hours.
    { ...wire, at: at(290), task: 'glass-copilot-2', project: 'rec', input: 1000, cached: 200000, output: 1000 },
    { ...wire, at: at(280), task: 'glass-copilot-2', project: 'rec', input: 2000, cached: 98000, output: 1000 },
    { ...wire, at: at(290), task: 'glass-copilot-2', project: 'rec', input: 1400, output: 50 },
  ]);
  const coding = rows(tmp(), [
    { at: at(299), task: 'copy-1', project: '', model: 'asked-for', input: 48731, output: 97 },
    { at: at(60), task: 'copy-2', project: 'rec', model: 'a', input: 1000, cached: 200000, output: 1000 },
    { at: at(60), task: 'copy-2', project: 'rec', model: 'b', input: 2000, cached: 98000, output: 1000 },
    // Sessions of their own: other tokens, another repo, closed before glass's ran, or calls seen on a wire.
    { at: at(299), task: 'other-tokens', project: '', input: 41307, output: 60 },
    { at: at(60), task: 'other-repo', project: 'elsewhere', input: 48731, output: 97 },
    { at: at(400), task: 'earlier', project: '', input: 48731, output: 97 },
    { ...wire, at: at(60), task: 'wire', project: '', input: 48731, output: 97 },
  ]);
  const c = openCombined(glass, coding);
  try {
    const tasks = c.db.prepare('SELECT DISTINCT task_id FROM token_usage ORDER BY task_id').all().map((r) => r.task_id);
    assert.deepEqual(tasks, ['earlier', 'glass-copilot-1', 'glass-copilot-2', 'other-repo', 'other-tokens', 'wire']);
  } finally {
    c.db.close();
  }
});

test("coding's totals of each Copilot conversation in one glass session are dropped: they are the sum of consecutive main calls", () => {
  const rows = (dir, list) => {
    const h = initTokenDb(dir);
    const ins = h.db.prepare(`INSERT INTO token_usage (id, timestamp, provider, model, process, input_tokens, output_tokens, total_tokens, user_hash, task_id, tool_call_id, agent, project, granularity_tier, call_kind)
      VALUES (?, ?, 'copilot', 'm', 'token-adapter-copilot', ?, ?, 0, 'copadt', ?, ?, 'copilot', ?, ?, ?)`);
    list.forEach((r, i) => ins.run(i + 1, r.at, r.input, r.output, r.task, `${r.task}:${i}`, r.project, r.kind ? 'per-llm-call' : 'per-session-aggregate', r.kind ?? ''));
    h.db.close();
    return resolveTokenDbPath(dir);
  };
  const call = (minAgo, input, output, kind = 'main') => ({ at: at(minAgo), input, output, kind, task: 'glass-copilot-1', project: 'live' });
  // Two conversations (/new between them) as recorded on 2026-12-23, with the CLI's side calls.
  const glass = rows(tmp(), [
    call(60, 220, 13, 'side'), call(59, 26576, 82), call(58, 26648, 57), call(57, 2046, 356, 'side'), call(56, 26824, 16),
    call(50, 229, 13, 'side'), call(49, 26585, 65), call(48, 26660, 61), call(47, 26732, 77),
  ]);
  const total = (task, input, output, o = {}) => ({ at: at(40), task, input, output, project: '', ...o });
  const coding = rows(tmp(), [
    total('first', 80048, 155), total('second', 79977, 203),
    // Not a run of calls: calls 1 and 3 without 2, other output, another repo, closed before the calls.
    total('gap', 26576 + 26824, 98), total('other-output', 79977, 204),
    total('other-repo', 79977, 203, { project: 'elsewhere' }), total('earlier', 80048, 155, { at: at(90) }),
  ]);
  const c = openCombined(glass, coding);
  try {
    const tasks = c.db.prepare('SELECT DISTINCT task_id FROM token_usage ORDER BY task_id').all().map((r) => r.task_id);
    assert.deepEqual(tasks, ['earlier', 'gap', 'glass-copilot-1', 'other-output', 'other-repo']);
  } finally {
    c.db.close();
  }
});

test("a Copilot session with a retried call is known by the CLI's own call log; a log that cannot be read leaves the totals to decide", async () => {
  const { createRequire } = await import('node:module');
  const { openDb } = createRequire(import.meta.url)('../proxy/proxy-bridge/db-open.cjs');
  const seedRows = (dir, list) => {
    const h = initTokenDb(dir);
    const ins = h.db.prepare(`INSERT INTO token_usage (id, timestamp, provider, model, process, input_tokens, cache_read_tokens, output_tokens, total_tokens, user_hash, task_id, tool_call_id, agent, project, granularity_tier, call_kind)
      VALUES (?, ?, 'copilot', 'm', 'token-adapter-copilot', ?, ?, ?, 0, 'copadt', ?, ?, 'copilot', ?, ?, ?)`);
    const add = (r, id) => ins.run(id, r.at, r.input, r.cached ?? 0, r.output, r.task, `${r.task}:${id}`, r.project, r.kind ? 'per-llm-call' : 'per-session-aggregate', r.kind ?? '');
    list.forEach((r, i) => add(r, i + 1));
    return { h, add, file: resolveTokenDbPath(dir) };
  };
  const call = (minAgo, input, output, cached = 0) => ({ at: at(minAgo), input, output, cached, kind: 'main', task: 'glass-copilot-1', project: 'live' });
  const glass = seedRows(tmp(), [
    call(59, 1000, 82), call(58, 1100, 40), call(57.9, 1100, 57), call(56, 200, 16, 1000), // the second was cut off and retried
    call(49, 2000, 65), call(48, 2100, 9), call(47.9, 2100, 61),
  ]);
  const total = (task, input, output) => ({ at: at(40), task, input, output, project: '' });
  const coding = seedRows(tmp(), [total('first', 3300, 155), total('outside', 3300, 156), total('mostly-outside', 9000, 100)]);

  const storeFile = path.join(tmp(), 'session-store.db');
  const store = openDb(storeFile);
  store.exec('CREATE TABLE assistant_usage_events (session_id TEXT, model TEXT, input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER, reasoning_tokens INTEGER, created_at TEXT)');
  const log = (session, minAgo, input, output, { model = 'm', cached = null } = {}) => store.prepare('INSERT INTO assistant_usage_events VALUES (?, ?, ?, ?, ?, NULL, NULL, ?)')
    .run(session, model, input, output, cached, new Date(Date.parse(at(minAgo)) + 10).toISOString());
  log('first', 59, 1000, 82); log('first', 57.9, 1100, 57); log('first', 56, 1200, 16);
  // The same tokens at another time are other calls; of a session with one shared call, the others count.
  log('outside', 30, 1000, 82); log('outside', 29, 1100, 57); log('outside', 28, 1200, 17);
  log('mostly-outside', 59, 1000, 82); log('mostly-outside', 20, 4000, 9, { cached: 3000 }); log('mostly-outside', 19, 4000, 9);
  log('mostly-outside', 18, 7000, 7, { model: 'byok' }); // recorded by coding's proxy: no such model in its rebuilt rows

  const tasks = (h) => h.db.prepare("SELECT DISTINCT task_id FROM token_usage WHERE task_id NOT LIKE 'glass-%' ORDER BY task_id").all().map((r) => r.task_id);
  const c = openCombined(glass.file, coding.file, { copilotStore: () => storeFile, recheckMs: 0 });
  assert.deepEqual(tasks(c), ['mostly-outside', 'outside']);
  // Resumed outside glass after coding stored it: the calls made there, at their own time, and no others.
  const outside = () => c.db.prepare("SELECT timestamp, input_tokens AS i, cache_read_tokens AS c, output_tokens AS o, total_tokens AS t, granularity_tier AS g FROM token_usage WHERE task_id = 'mostly-outside' ORDER BY timestamp").all().map((r) => ({ ...r }));
  const later = (minAgo) => new Date(Date.parse(at(minAgo)) + 10).toISOString();
  assert.deepEqual(outside(), [
    { timestamp: later(20), i: 1000, c: 3000, o: 9, t: 1009, g: 'per-llm-call' },
    { timestamp: later(19), i: 4000, c: 0, o: 9, t: 4009, g: 'per-llm-call' },
  ]);

  // coding rebuilds the second conversation while the handle is open.
  coding.add(total('second', 4100, 126), 50);
  log('second', 49, 2000, 65); log('second', 47.9, 2100, 61);
  assert.deepEqual(tasks(c), ['mostly-outside', 'outside', 'second']);
  c.refresh();
  assert.deepEqual(tasks(c), ['mostly-outside', 'outside']);
  c.db.close();

  store.exec('DROP TABLE assistant_usage_events');
  for (const copilotStore of [() => storeFile, () => null]) {
    const without = openCombined(glass.file, coding.file, { copilotStore });
    assert.deepEqual(tasks(without), ['first', 'mostly-outside', 'outside', 'second']);
    without.db.close();
  }
  store.close(); glass.h.db.close(); coding.h.db.close();
});

test('a Copilot session under --no-intercept is counted once: closings by key, with or without the CLI\'s call log', async () => {
  const { createRequire } = await import('node:module');
  const { openDb } = createRequire(import.meta.url)('../proxy/proxy-bridge/db-open.cjs');
  const rows = (dir, list) => {
    const h = initTokenDb(dir);
    const ins = h.db.prepare(`INSERT INTO token_usage (id, timestamp, provider, model, process, input_tokens, output_tokens, total_tokens, user_hash, task_id, tool_call_id, agent, project, granularity_tier)
      VALUES (?, ?, 'copilot', 'm', 'token-adapter-copilot', ?, ?, 0, 'copadt', ?, ?, 'copilot', '', ?)`);
    list.forEach((r, i) => ins.run(i + 1, r.at, r.input, r.output, r.task, r.key, r.tier ?? 'per-session-aggregate'));
    h.db.close();
    return resolveTokenDbPath(dir);
  };
  const glass = rows(tmp(), [
    { at: at(50), task: 'glass-copilot-1', key: 's:m', input: 3000, output: 30 }, // --no-intercept, two calls
    { at: at(40), task: 'glass-copilot-2', key: 'wire-1', input: 1600, output: 7, tier: 'per-llm-call' }, // resumed, intercepted
  ]);
  const coding = rows(tmp(), [
    { at: at(50), task: 's', key: 's:m', input: 3000, output: 30 },
    { at: at(40), task: 's', key: 's:m:2', input: 1600, output: 7 },
    { at: at(30), task: 's', key: 's:m:3', input: 3500, output: 9 }, // resumed outside glass, two calls
  ]);
  const storeFile = path.join(tmp(), 'session-store.db');
  const store = openDb(storeFile);
  store.exec('CREATE TABLE assistant_usage_events (session_id TEXT, model TEXT, input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER, reasoning_tokens INTEGER, created_at TEXT)');
  for (const [minAgo, input, output] of [[51, 1400, 10], [50, 1600, 20], [40, 1600, 7], [31, 1700, 4], [30, 1800, 5]]) {
    store.prepare("INSERT INTO assistant_usage_events VALUES ('s', 'm', ?, ?, NULL, NULL, NULL, ?)").run(input, output, at(minAgo));
  }
  store.close();
  const read = (copilotStore) => {
    const c = openCombined(glass, coding, { copilotStore });
    try { return c.db.prepare('SELECT task_id AS t, input_tokens AS i FROM token_usage ORDER BY timestamp').all().map((r) => [r.t, r.i]); } finally { c.db.close(); }
  };
  assert.deepEqual(read(() => storeFile), [['glass-copilot-1', 3000], ['glass-copilot-2', 1600], ['s', 1700], ['s', 1800]]);
  // Without the log the intercepted resume cannot be told from coding's copy; the closing glass has still can.
  assert.deepEqual(read(() => null).filter(([, i]) => i === 3000), [['glass-copilot-1', 3000]]);
});

test("a Copilot session the call log does not have is read from its own events.jsonl", async () => {
  const { createRequire } = await import('node:module');
  const { openDb } = createRequire(import.meta.url)('../proxy/proxy-bridge/db-open.cjs');
  const session = '6cdf425d-4eb6-4da4-9c73-653aeb26c3ad';
  const rows = (dir, list) => {
    const h = initTokenDb(dir);
    const ins = h.db.prepare(`INSERT INTO token_usage (id, timestamp, provider, model, process, input_tokens, output_tokens, user_hash, task_id, tool_call_id, agent, project, granularity_tier)
      VALUES (?, ?, 'copilot', 'm', 'token-adapter-copilot', ?, ?, 'copadt', ?, ?, 'copilot', '', ?)`);
    list.forEach((r, i) => ins.run(i + 1, r.at, r.input, r.output, r.task, `${r.task}:${i}`, r.tier ?? 'per-session-aggregate'));
    h.db.close();
    return resolveTokenDbPath(dir);
  };
  // Of three calls glass measured one; the session was resumed outside glass for the others.
  const glass = rows(tmp(), [{ at: at(50), task: 'glass-copilot-1', input: 1400, output: 10, tier: 'per-llm-call' }]);
  const coding = rows(tmp(), [{ at: at(30), task: session, input: 4900, output: 19 }]);
  const home = tmp();
  const storeFile = path.join(home, 'session-store.db');
  const store = openDb(storeFile);
  store.exec('CREATE TABLE assistant_usage_events (session_id TEXT, model TEXT, input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER, reasoning_tokens INTEGER, created_at TEXT)');
  store.close();
  const read = () => {
    const c = openCombined(glass, coding, { copilotStore: () => storeFile });
    try {
      return { problem: c.copilotLogProblem(), rows: c.db.prepare('SELECT task_id AS t, input_tokens AS i, cache_read_tokens AS c FROM token_usage ORDER BY timestamp').all().map((r) => [r.t, r.i, r.c]) };
    } finally { c.db.close(); }
  };
  assert.match(read().problem, /no calls of the latest session, 6cdf425d/);

  const dir = path.join(home, 'session-state', session);
  fs.mkdirSync(dir, { recursive: true });
  const call = (minAgo, inputTokens, outputTokens, more = {}) => JSON.stringify({ type: 'session.usage_record', timestamp: at(minAgo), data: { usage: { model: 'm', inputTokens, outputTokens, ...more } } });
  fs.writeFileSync(path.join(dir, 'events.jsonl'), [
    JSON.stringify({ type: 'session.start', data: {} }), call(50, 1400, 10), call(31, 1700, 4, { cacheReadTokens: 1000 }), call(30, 1800, 5), '{"type":"session.usage_record","da',
  ].join('\n'));
  assert.deepEqual(read(), { problem: '', rows: [['glass-copilot-1', 1400, 0], [session, 700, 1000], [session, 1800, 0]] });
});

test("an unusable Copilot call log is said once, and again when it is back; one the CLI stopped writing counts as unusable", async () => {
  const { createRequire } = await import('node:module');
  const { openDb } = createRequire(import.meta.url)('../proxy/proxy-bridge/db-open.cjs');
  const session = '3fb5633e-dfb5-417a-9f7f-22f6a8cb7e3d';
  const own = initTokenDb(tmp());
  const glass = own.db.prepare('PRAGMA database_list').all()[0].file;
  const codingDir = tmp();
  const coding = initTokenDb(codingDir);
  const add = (id, task, minAgo) => coding.db.prepare(`INSERT INTO token_usage (id, timestamp, provider, model, process, input_tokens, output_tokens, user_hash, task_id, tool_call_id, agent, granularity_tier)
    VALUES (?, ?, 'copilot', 'm', 'token-adapter-copilot', 10, 1, 'copadt', ?, ?, 'copilot', 'per-session-aggregate')`).run(id, at(minAgo), task, `${task}:m`);
  add(1, 'an-experiment--r0', 30);
  let store = null;
  const logs = [];
  const src = createUsageSource({
    own: () => own, glassDbPath: glass, wanted: () => true, locate: () => resolveTokenDbPath(codingDir), copilotStore: () => store, recheckMs: 0, log: (l) => logs.push(l),
  });
  const warning = () => { src.handle(); return src.state().warning ?? ''; };
  assert.equal(warning(), '', 'no session of the CLI: nothing to look up');
  add(2, session, 20);
  assert.match(warning(), /not found.*counted twice/);
  assert.match(warning(), /not found/);

  store = path.join(tmp(), 'session-store.db');
  const log = openDb(store);
  log.exec('CREATE TABLE something_else (x)');
  assert.match(warning(), /no such table/);
  log.exec('CREATE TABLE assistant_usage_events (session_id TEXT, model TEXT, input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER, reasoning_tokens INTEGER, created_at TEXT)');
  assert.match(warning(), /no calls of the latest session, 3fb5633e/);
  log.prepare("INSERT INTO assistant_usage_events VALUES (?, 'm', 10, 1, 0, 0, 0, ?)").run(session, at(20));
  assert.equal(warning(), '');

  // The CLI writing at that moment is no problem, until it lasts.
  log.exec('BEGIN EXCLUSIVE');
  assert.deepEqual([1, 2, 3, 4].map(warning), ['', '', '', '']);
  assert.match(warning(), /locked/);
  log.exec('COMMIT');
  assert.equal(warning(), '');
  const said = logs.filter((l) => /call log/.test(l));
  assert.deepEqual(said.map((l) => /again/.test(l)), [false, false, false, true, false, true]);
  src.close(); log.close(); coding.db.close(); own.db.close();
});

test('the model mix marks calls nothing answered, rather than crediting the last provider tried', async () => {
  const { modelMix } = await import('../lib/glass/ui-api.mjs');
  const rows = (dir, list) => {
    const h = initTokenDb(dir);
    const ins = h.db.prepare(`INSERT INTO token_usage (id, timestamp, provider, model, process, input_tokens, output_tokens, total_tokens, user_hash, task_id, agent, attempt_trail)
      VALUES (?, ?, ?, 'claude-haiku-5.5', 'kb-relevance-judge', ?, 0, ?, 'u', '', '', ?)`);
    list.forEach((r, i) => ins.run(i + 1, at(5), r.provider, r.input, r.input, r.trail));
    h.db.close();
    return resolveTokenDbPath(dir);
  };
  const exhausted = JSON.stringify({ attempts: [{ provider: 'gh-copilot', error: 'timeout' }, { provider: 'anthropic-api', error: 'network_error' }], finalStatus: 'chain_exhausted' });
  const glass = rows(tmp(), []);
  const coding = rows(tmp(), [
    { provider: 'anthropic-api', input: 0, trail: exhausted },
    { provider: 'anthropic-api', input: 0, trail: exhausted },
    // Answered by the metered key after copilot failed: a real answer, not a failure.
    { provider: 'anthropic-api', input: 40, trail: JSON.stringify({ attempts: [{ provider: 'gh-copilot', error: 'timeout' }] }) },
    { provider: 'gh-copilot', input: 30, trail: '' },
  ]);
  const c = openCombined(glass, coding);
  try {
    const got = modelMix(c.db, { hours: 1 }).groups.map((g) => [g.provider, g.failed, g.calls]);
    assert.deepEqual(got.sort(), [['anthropic-api', 0, 1], ['anthropic-api', 1, 2], ['gh-copilot', 0, 1]].sort());
  } finally {
    c.db.close();
  }
});

test("the model mix names coding's background jobs by process; an unbound glass call stays agentless", async () => {
  const { modelMix } = await import('../lib/glass/ui-api.mjs');
  const rows = (dir, list) => {
    const h = initTokenDb(dir);
    const ins = h.db.prepare(`INSERT INTO token_usage (id, timestamp, provider, model, process, input_tokens, output_tokens, total_tokens, user_hash, task_id, agent)
      VALUES (?, ?, 'gh-copilot', 'm', ?, 1, 0, 1, 'u', '', ?)`);
    list.forEach((r, i) => ins.run(i + 1, at(5), r.process, r.agent));
    h.db.close();
    return resolveTokenDbPath(dir);
  };
  const glass = rows(tmp(), [{ process: 'token-adapter-unknown', agent: 'unknown' }, { process: 'token-adapter-claude', agent: 'claude' }]);
  const coding = rows(tmp(), [{ process: 'consolidator-mentions', agent: '' }, { process: 'consolidator-mentions', agent: '' }, { process: 'observation-writer', agent: '' }]);
  const c = openCombined(glass, coding);
  try {
    const got = modelMix(c.db, { hours: 1 }).groups.map((g) => [g.agent, g.process, g.calls]);
    assert.deepEqual(got.sort(), [
      ['', 'consolidator-mentions', 2], ['', 'observation-writer', 1], ['claude', '', 1], ['unknown', '', 1],
    ].sort());
  } finally {
    c.db.close();
  }
});

test('the model mix files a kgbench cell\'s calls under kgbench-<agent>, not as a session of yours', async () => {
  const { modelMix } = await import('../lib/glass/ui-api.mjs');
  const rows = (dir, list) => {
    const h = initTokenDb(dir);
    const ins = h.db.prepare(`INSERT INTO token_usage (id, timestamp, provider, model, process, input_tokens, output_tokens, total_tokens, user_hash, task_id, agent)
      VALUES (?, ?, 'gh-copilot', 'm', ?, 1, 0, 1, 'u', ?, ?)`);
    list.forEach((r, i) => ins.run(i + 1, at(5), r.process, r.task, r.agent));
    h.db.close();
    return resolveTokenDbPath(dir);
  };
  const glass = rows(tmp(), [{ process: 'opencode', agent: 'opencode', task: 'glass-opencode-20261205-0800-ab12' }]);
  const coding = rows(tmp(), [
    { process: 'opencode', agent: 'opencode', task: 'coding-v1-box2--opencode-rapid-proxy-claude-sonnet-5--grep-L1-r1' },
    { process: 'opencode', agent: 'opencode', task: 'coding-v1-box2--opencode-rapid-proxy-claude-sonnet-5--hybrid-B2-r2' },
    { process: 'token-adapter-claude-subagent', agent: 'claude', task: 'coding-v1-box2--claude-claude-sonnet-5--grep-L1-r1' },
    // an agent name elsewhere in the id is not a kgbench cell of that agent
    { process: 'token-adapter-claude', agent: 'claude', task: 'x--opencode-m--a-b-r1' },
    { process: 'kgbench-judge', agent: '', task: '' },
  ]);
  const c = openCombined(glass, coding);
  try {
    const got = modelMix(c.db, { hours: 1 }).groups.map((g) => [g.agent, g.process, g.calls, g.sessions]);
    assert.deepEqual(got.sort(), [
      ['', 'kgbench-judge', 1, 0], ['claude', '', 1, 1], ['claude', 'kgbench-claude', 1, 1],
      ['opencode', '', 1, 1], ['opencode', 'kgbench-opencode', 2, 2],
    ].sort());
  } finally {
    c.db.close();
  }
});

test('read-only: nothing can be written to either file through the combined handle', () => {
  const { glass, coding } = pair();
  const h = openCombined(glass, coding);
  assert.throws(() => h.db.exec(`INSERT INTO coding.token_usage (id, timestamp, provider, model) VALUES (99, 'x', 'y', 'z')`), /readonly/i);
  assert.throws(() => h.db.exec(`INSERT INTO main.token_usage (id, timestamp, provider, model) VALUES (99, 'x', 'y', 'z')`), /readonly/i);
  h.db.close();
});

test('finding coding\'s DB: an explicit path, else the most recently written scope — never CODING_DATA_HOME (glass\'s own in the daemon)', () => {
  const home = tmp();
  assert.equal(codingTokenDb({}, home), null, 'no coding here');
  const mk = (scope) => {
    const f = path.join(home, '.coding', 'data', scope, 'var', 'llm-proxy', 'token-usage.db');
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, '');
    return f;
  };
  const a = mk('coding');
  const b = mk('other');
  fs.utimesSync(a, new Date(now - 60_000), new Date(now - 60_000));
  assert.equal(codingTokenDb({}, home), b);
  fs.writeFileSync(`${a}-wal`, 'x'); // a live proxy writes the WAL, not the DB file
  assert.equal(codingTokenDb({}, home), a);
  assert.equal(codingTokenDb({ CODING_DATA_HOME: path.join(home, '.coding', 'data', 'other') }, home), a);
  assert.equal(codingTokenDb({ GLASS_CODING_TOKEN_DB: path.join(home, 'nope.db') }, home), null);
  assert.equal(codingTokenDb({ GLASS_CODING_TOKEN_DB: b }, home), b);
});

test('the usage source: combined while wanted and present, glass\'s own otherwise or when coding\'s is unreadable', () => {
  const { glass, coding } = pair();
  const own = initTokenDb(path.dirname(path.dirname(glass)));
  let wanted = true;
  let where = coding;
  const src = createUsageSource({ own: () => own, glassDbPath: glass, wanted: () => wanted, locate: () => where, recheckMs: 0 });
  assert.equal(getSummary(src.handle(), { hours: 1 }).total_calls, 6);
  assert.deepEqual(src.state(), { found: true, included: true, path: coding });
  wanted = false;
  assert.equal(src.handle(), own);
  assert.equal(src.state().included, false);
  wanted = true;
  where = null;
  assert.equal(src.handle(), own, 'coding removed');
  where = glass;
  assert.equal(src.handle(), own, 'glass\'s own DB is never added to itself');
  const broken = path.join(tmp(), 'broken.db');
  fs.writeFileSync(broken, 'not a database');
  where = broken;
  const logs = [];
  const loud = createUsageSource({ own: () => own, glassDbPath: glass, wanted: () => true, locate: () => where, recheckMs: 0, log: (l) => logs.push(l) });
  assert.equal(loud.handle(), own);
  assert.equal(loud.handle(), own);
  assert.equal(logs.length, 1, 'said once');
  src.close(); loud.close(); own.db.close();
});

test("VS Code's estimated rows leave the views when switched off, with or without coding's", () => {
  const dir = tmp();
  const h = initTokenDb(dir);
  const ins = h.db.prepare(`INSERT INTO token_usage (id, timestamp, provider, model, process, input_tokens, output_tokens, total_tokens, user_hash, task_id, agent)
    VALUES (?, ?, 'github-copilot', 'm', ?, ?, 0, ?, 'cladpt', ?, ?)`);
  ins.run(1, at(5), 'p', 10, 10, 'glass-copilot-1', 'copilot');
  ins.run(2, at(4), 'token-adapter-vscode', 900, 900, '', 'vscode');
  const glass = resolveTokenDbPath(dir);
  const { coding } = pair();
  let vscode = true;
  let codingOn = true;
  const src = createUsageSource({ own: () => h, glassDbPath: glass, wanted: () => codingOn, vscodeWanted: () => vscode, locate: () => coding, recheckMs: 0 });
  const total = () => getSummary(src.handle(), { hours: 1 }).total_input;
  const codingOnly = 1000 + 7 + 50 + 100; // pair()'s coding rows; none of glass's task ids match these
  assert.equal(total(), 10 + 900 + codingOnly);
  vscode = false;
  assert.equal(total(), 10 + codingOnly, 'combined, without VS Code');
  codingOn = false;
  assert.notEqual(src.handle(), h, 'glass alone, filtered: a read-only handle of its own');
  assert.equal(total(), 10);
  vscode = true;
  assert.equal(src.handle(), h, 'nothing to filter: glass\'s live handle');
  assert.equal(openCombined(glass, null, { vscode: false }).db.prepare('SELECT COUNT(*) n FROM token_usage').get().n, 1);
  src.close(); h.db.close();
});

test('the offload target is one account: a router\'s name for the same host reads as the target, at every address it used', () => {
  const rows = (dir, list) => {
    const h = initTokenDb(dir);
    const ins = h.db.prepare(`INSERT INTO token_usage (id, timestamp, provider, model, process, input_tokens, output_tokens, total_tokens, user_hash, task_id, upstream)
      VALUES (?, ?, ?, 'm', 'p', ?, 0, ?, 'cladpt', ?, ?)`);
    list.forEach((r, i) => ins.run(i + 1, at(5), r.provider, r.input, r.input, r.task ?? '', r.upstream ?? ''));
    h.db.close();
    return resolveTokenDbPath(dir);
  };
  const glass = rows(tmp(), [
    { provider: 'local', upstream: '10.0.0.5:8000', input: 1, task: 'glass-pi-1' },
    // glass sent this one through coding's proxy, which answered under its own name.
    { provider: 'cluster', upstream: '127.0.0.1:12435', input: 10, task: 'glass-pi-2' },
  ]);
  const coding = rows(tmp(), [
    { provider: 'cluster', upstream: '10.0.0.5:8000', input: 100 },
    { provider: 'cluster', upstream: '10.0.0.9:8000', input: 1000 }, // an earlier address of the same cluster
    { provider: 'cluster', input: 10000 },                            // no upstream recorded
    { provider: 'gh-copilot', upstream: 'api.githubcopilot.com', input: 100000 },
  ]);
  const target = { name: 'local', host: '10.0.0.5:8000' };
  const byProvider = (h) => Object.fromEntries(getSummary(h, { hours: 1 }).by_provider.map((p) => [p.provider, p.input_tokens]));

  const h = openCombined(glass, coding, { target });
  assert.deepEqual(byProvider(h), { local: 11111, 'gh-copilot': 100000 });
  assert.equal(getSummary(h, { hours: 1, exclude: ['local'] }).total_calls, 1, 'the account selection sees one account too');
  h.db.close();

  // The names are read once and kept, not looked up in every row by every query; a refresh finds a new one.
  const kept = openCombined(glass, coding, { target, recheckMs: 0 });
  const plan = kept.db.prepare("EXPLAIN QUERY PLAN SELECT provider FROM token_usage WHERE task_id = 'x'").all().map((p) => p.detail).join('; ');
  assert.match(plan, /target_aliases/);
  assert.doesNotMatch(plan, /SCAN (c|coding\.token_usage)\b/, "coding's rows are not read through");
  const late = initTokenDb(path.dirname(path.dirname(coding)));
  late.db.prepare(`INSERT INTO token_usage (id, timestamp, provider, model, process, input_tokens, output_tokens, total_tokens, user_hash, task_id, upstream)
    VALUES (99, ?, 'third-name', 'm', 'p', 7, 0, 7, 'cladpt', '', '10.0.0.5:8000')`).run(at(5));
  late.db.close();
  assert.equal(byProvider(kept)['third-name'], 7);
  kept.refresh();
  assert.equal(byProvider(kept)['third-name'], undefined);
  assert.equal(byProvider(kept).local, 11118);
  kept.db.close();
  const undo = initTokenDb(path.dirname(path.dirname(coding)));
  undo.db.prepare('DELETE FROM token_usage WHERE id = 99').run();
  undo.db.close();

  // glass's own figures alone: nothing there says the router's name reached the
  // target's host (that row went to 127.0.0.1), so it stands as recorded.
  const own = openCombined(glass, null, { target });
  assert.deepEqual(byProvider(own), { local: 1, cluster: 10 });
  own.db.close();

  // Without a target, every name stands as recorded.
  const plain = openCombined(glass, coding);
  assert.deepEqual(byProvider(plain), { local: 1, cluster: 11110, 'gh-copilot': 100000 });
  plain.db.close();

  // A target on another host claims nobody else's rows.
  const elsewhere = openCombined(glass, coding, { target: { name: 'local', host: '10.0.0.7:8000' } });
  assert.deepEqual(byProvider(elsewhere), { local: 1, cluster: 11110, 'gh-copilot': 100000 });
  elsewhere.db.close();
});

test('the usage source names the offload target as the config does, also with coding\'s figures off', () => {
  const dir = tmp();
  const h = initTokenDb(dir);
  h.db.prepare(`INSERT INTO token_usage (id, timestamp, provider, model, process, input_tokens, output_tokens, total_tokens, user_hash, upstream)
    VALUES (1, ?, 'cluster', 'm', 'p', 5, 0, 5, 'cladpt', '10.0.0.5:8000')`).run(at(1));
  let target = { provider: 'local', url: 'http://10.0.0.5:8000/v1' };
  const src = createUsageSource({ own: () => h, glassDbPath: resolveTokenDbPath(dir), wanted: () => false, target: () => target, recheckMs: 0 });
  assert.deepEqual(getSummary(src.handle(), { hours: 1 }).by_provider.map((p) => p.provider), ['local']);
  target = { provider: 'local', url: '' }; // no endpoint configured: glass's own live handle, names as recorded
  assert.equal(src.handle(), h);
  assert.deepEqual(getSummary(src.handle(), { hours: 1 }).by_provider.map((p) => p.provider), ['cluster']);
  src.close();
  h.db.close();
});

test('offloadTargetOf: the provider id the target\'s rows carry and its host, or null', () => {
  const { offloadTargetOf } = combinedMod;
  assert.deepEqual(offloadTargetOf({ provider: 'local', url: 'http://10.0.0.5:8000/v1' }), { name: 'local', host: '10.0.0.5:8000' });
  assert.deepEqual(offloadTargetOf({ provider: 'team-box', url: '10.0.0.5:8000' }), { name: 'team-box', host: '10.0.0.5:8000' });
  assert.equal(offloadTargetOf({ provider: 'local', url: '' }), null);
  assert.equal(offloadTargetOf({ url: 'http://h/v1' }), null);
  assert.equal(offloadTargetOf(null), null);
});
