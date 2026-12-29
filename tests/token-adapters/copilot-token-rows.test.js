/**
 * tests/token-adapters/copilot-token-rows.test.js
 *
 * Phase 69, Plan 69-04, Task 1 — per-session-aggregate row extraction from
 * `session.shutdown.modelMetrics` (ADAPT-02 / D-04).
 *
 * Covers:
 *   1. buildCopilotTokenRows emits exactly one `per-session-aggregate` row per
 *      model in the Wave-0 events fixture (two models in session.shutdown).
 *   2. Each row carries the coalesced input/output token counts,
 *      total_tokens = input + output, granularity_tier='per-session-aggregate',
 *      agent='copilot', provider='copilot', user_hash='copadt', and a
 *      session-scoped tool_call_id `<sessionUuid>:<model>` (CR-02).
 *   3. The model whose usage OMITS reasoningTokens (claude-sonnet-4.6) coalesces
 *      to reasoning_tokens===0 — never NaN/null (Pitfall 5).
 *   4. The model carrying reasoningTokens (claude-opus-4.6) preserves it.
 *   5. A malformed JSONL line is skipped without throwing.
 *   6. A non-existent / unreadable file yields [] without throwing.
 *
 * The fixture's session.shutdown event nests
 * `data.modelMetrics.<model>.usage.{inputTokens,outputTokens,reasoningTokens?}`.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.join(__dirname, 'fixtures', 'copilot-events-sample.jsonl');

const { buildCopilotTokenRows } = await import(
  '../../lib/lsl/token/copilot-token-rows.mjs'
);

/** Copy a fixture into a temp dir so the file is owned by the test user (uid gate passes). */
function ownedCopy(srcPath, name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-token-rows-'));
  const dst = path.join(dir, name);
  fs.copyFileSync(srcPath, dst);
  return { dir, dst };
}

test('one per-session-aggregate row per model, with coalesced counts', () => {
  const { dir, dst } = ownedCopy(FIXTURE, 'events.jsonl');
  try {
    const rows = buildCopilotTokenRows(dst);
    const agg = rows.filter((r) => r.granularity_tier === 'per-session-aggregate');

    // session.shutdown.modelMetrics has exactly two models.
    expect(agg.length).toBe(2);

    // CR-02: the fixture's session.start carries this data.sessionId.
    const SESSION_ID = '00000000-0000-4000-a000-000000000000';

    for (const r of agg) {
      expect(r.agent).toBe('copilot');
      expect(r.provider).toBe('copilot');
      expect(r.process).toBe('token-adapter-copilot');
      expect(r.user_hash).toBe('copadt');
      // Session-scoped natural key: `<sessionUuid>:<model>` (CR-02).
      expect(r.tool_call_id).toBe(`${SESSION_ID}:${r.model}`);
      expect(typeof r.input_tokens).toBe('number');
      expect(typeof r.output_tokens).toBe('number');
      expect(typeof r.reasoning_tokens).toBe('number');
      expect(Number.isNaN(r.reasoning_tokens)).toBe(false);
      expect(r.total_tokens).toBe(r.input_tokens + r.output_tokens);
    }

    // claude-opus-4.6: 232866 prompt = 203106 cache read + 29750 cache write + 10
    // fresh / 1282 out / 115 reasoning. Copilot's inputTokens includes the cache;
    // input_tokens is fresh input only, the cache columns add on top.
    const opus = agg.find((r) => r.model === 'claude-opus-4.6');
    expect(opus).toBeTruthy();
    expect(opus.input_tokens).toBe(10);
    expect(opus.cache_read_tokens).toBe(203106);
    expect(opus.cache_write_tokens).toBe(29750);
    expect(opus.output_tokens).toBe(1282);
    expect(opus.total_tokens).toBe(10 + 1282);
    expect(opus.reasoning_tokens).toBe(115);

    // claude-sonnet-4.6: 51002 prompt = 40110 cache read + 10892 fresh / 640 out /
    // NO reasoningTokens key → 0.
    const sonnet = agg.find((r) => r.model === 'claude-sonnet-4.6');
    expect(sonnet).toBeTruthy();
    expect(sonnet.input_tokens).toBe(10892);
    expect(sonnet.cache_read_tokens).toBe(40110);
    expect(sonnet.output_tokens).toBe(640);
    expect(sonnet.total_tokens).toBe(10892 + 640);
    // Pitfall 5: reasoningTokens absent → coalesced to 0 (not NaN/null/undefined).
    expect(sonnet.reasoning_tokens).toBe(0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a malformed JSONL line is skipped without throwing', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-token-rows-bad-'));
  const dst = path.join(dir, 'events.jsonl');
  try {
    const lines = fs.readFileSync(FIXTURE, 'utf-8').trim().split('\n');
    const shutdownLine = lines[lines.length - 1]; // the session.shutdown event
    fs.writeFileSync(dst, `{ this is not json }\n${shutdownLine}\n`);

    let rows;
    expect(() => {
      rows = buildCopilotTokenRows(dst);
    }).not.toThrow();
    const agg = rows.filter((r) => r.granularity_tier === 'per-session-aggregate');
    // The bad line is skipped; the shutdown line still yields two model rows.
    expect(agg.length).toBe(2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a non-existent / unreadable file yields [] without throwing', () => {
  let rows;
  expect(() => {
    rows = buildCopilotTokenRows('/nonexistent/does-not-exist.jsonl');
  }).not.toThrow();
  expect(Array.isArray(rows)).toBe(true);
  expect(rows.length).toBe(0);
});

describe('BYOK calls (coding routes them through the proxy)', () => {
  const SID = '11111111-0000-4000-a000-000000000000';
  const usage = (model, isByok, i, o, cr = 0) => ({
    type: 'session.usage_record',
    data: { usage: { model, isByok, inputTokens: i, outputTokens: o, cacheReadTokens: cr, cacheWriteTokens: 0 } },
  });
  const shutdown = (metrics) => ({
    type: 'session.shutdown',
    timestamp: '2026-10-12T11:38:21.000Z',
    data: { modelMetrics: metrics },
  });
  function write(events) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-token-rows-'));
    const dst = path.join(dir, 'events.jsonl');
    const start = { type: 'session.start', data: { sessionId: SID, context: { cwd: dir } } };
    fs.writeFileSync(dst, [start, ...events].map((e) => JSON.stringify(e)).join('\n'));
    return { dir, dst };
  }

  test('an all-BYOK session yields no rows — the proxy rows already count it', () => {
    const { dir, dst } = write([
      usage('claude-opus-5', true, 13639, 190, 41617),
      usage('claude-opus-5', true, 41617, 0, 0),
      shutdown({ 'claude-opus-5': { usage: { inputTokens: 55256, outputTokens: 190, cacheReadTokens: 41617, cacheWriteTokens: 0 } } }),
    ]);
    try {
      expect(buildCopilotTokenRows(dst, { project: 'p' })).toEqual([]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a call that does not say if it is BYOK (Copilot 1.0.129) is left out when the proxy recorded it', async () => {
    const { proxyMeteredCalls } = await import('../../lib/lsl/token/token-db.mjs');
    const Database = (await import('better-sqlite3')).default;
    const db = new Database(':memory:');
    db.exec(`CREATE TABLE token_usage (timestamp TEXT, agent TEXT, process TEXT, granularity_tier TEXT,
      input_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER, output_tokens INTEGER)`);
    const row = db.prepare("INSERT INTO token_usage VALUES (?, 'copilot', ?, ?, ?, ?, 0, ?)");
    row.run('2026-12-29T09:31:37.889Z', 'copilot', 'per-llm-call', 26172, 0, 93);
    row.run('2026-12-29T09:31:39.840Z', 'copilot', 'per-llm-call', 417, 25873, 50);
    // The adapter's own row, and a call of the same size at another time, prove nothing.
    row.run('2026-12-29T09:31:40.160Z', 'token-adapter-copilot', 'per-session-aggregate', 500, 0, 5);
    row.run('2026-12-29T08:00:00.000Z', 'copilot', 'per-llm-call', 500, 0, 5);
    const at = (timestamp, i, o, cr) => ({ ...usage('proxy-auto', undefined, i, o, cr), timestamp });
    const calls = [at('2026-12-29T09:31:37.911Z', 26172, 93), at('2026-12-29T09:31:39.846Z', 26290, 50, 25873)];
    const other = at('2026-12-29T09:31:40.000Z', 500, 5);
    const total = (i, o) => shutdown({ 'proxy-auto': { usage: { inputTokens: i, outputTokens: o, cacheReadTokens: 25873, cacheWriteTokens: 0 } } });
    const build = (events, ctx) => {
      const { dir, dst } = write(events);
      try {
        return buildCopilotTokenRows(dst, { project: 'p', ...ctx }).map((r) => [r.input_tokens, r.cache_read_tokens, r.output_tokens]);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    };
    const all = [...calls, total(52462, 143)];
    expect(build(all, { proxyMetered: proxyMeteredCalls(db) })).toEqual([]);
    expect(build([...calls, other, total(52962, 148)], { proxyMetered: proxyMeteredCalls(db) })).toEqual([[500, 0, 5]]);
    // One recorded row answers for one call.
    expect(build([calls[0], calls[0], total(52344, 186)], { proxyMetered: proxyMeteredCalls(db) }).length).toBe(1);
    expect(build(all, {})).toEqual([[26589, 25873, 143]]);
    db.close();
  });

  test('a mixed session keeps only the non-BYOK share', () => {
    const { dir, dst } = write([
      usage('m', true, 1000, 10),
      usage('m', false, 500, 5),
      shutdown({ m: { usage: { inputTokens: 1500, outputTokens: 15 } } }),
    ]);
    try {
      const rows = buildCopilotTokenRows(dst, { project: 'p' });
      expect(rows.length).toBe(1);
      expect(rows[0].input_tokens).toBe(500);
      expect(rows[0].output_tokens).toBe(5);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a resumed session gets a row per closing, with what was added since the one before', () => {
    const closing = (at, metrics) => ({ ...shutdown(metrics), timestamp: at });
    const { dir, dst } = write([
      // Totals as the CLI wrote them on 2026-12-23: each closing repeats those before.
      closing('2026-12-23T07:29:17.561Z', { m: { usage: { inputTokens: 97938, outputTokens: 290, cacheReadTokens: 0, reasoningTokens: 79 } } }),
      { type: 'session.resume', data: {} },
      closing('2026-12-23T07:29:24.679Z', { m: { usage: { inputTokens: 118901, outputTokens: 297, cacheReadTokens: 19968, reasoningTokens: 79 } } }),
      { type: 'session.resume', data: {} },
      // Nothing used: no row, but it was a closing.
      closing('2026-12-23T07:29:26.000Z', { m: { usage: { inputTokens: 118901, outputTokens: 297, cacheReadTokens: 19968, reasoningTokens: 79 } } }),
      { type: 'session.resume', data: {} },
      usage('m', true, 1000, 10), // a BYOK call after a resume stays the proxy's
      closing('2026-12-23T07:29:30.873Z', {
        m: { usage: { inputTokens: 169958, outputTokens: 410, cacheReadTokens: 19968, reasoningTokens: 115 } },
        other: { usage: { inputTokens: 7, outputTokens: 1 } },
      }),
      { type: 'session.resume', data: {} },
      // Counted from zero again: all of it is new.
      closing('2026-12-23T08:00:00.000Z', { m: { usage: { inputTokens: 1500, outputTokens: 20 } } }),
    ]);
    try {
      const rows = buildCopilotTokenRows(dst, { project: 'p' });
      expect(rows.map((r) => [r.tool_call_id.slice(SID.length), r.timestamp.slice(11, 19), r.input_tokens, r.cache_read_tokens, r.output_tokens, r.reasoning_tokens])).toEqual([
        [':m', '07:29:17', 97938, 0, 290, 79],
        [':m:2', '07:29:24', 995, 19968, 7, 0],
        [':m:4', '07:29:30', 50057, 0, 103, 36],
        [':other:4', '07:29:30', 7, 0, 1, 0],
        [':m:5', '08:00:00', 1500, 0, 20, 0],
      ]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('byokMetered: false keeps BYOK calls (glass, where nothing else recorded them)', () => {
    const { dir, dst } = write([
      usage('m', true, 1000, 10),
      shutdown({ m: { usage: { inputTokens: 1000, outputTokens: 10 } } }),
    ]);
    try {
      const rows = buildCopilotTokenRows(dst, { project: 'p', byokMetered: false });
      expect(rows.length).toBe(1);
      expect(rows[0].input_tokens).toBe(1000);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("linkCopilotCalls: a session's calls the proxy stored without a task_id", () => {
  const A = 'c9c820eb-fc5c-4ec1-92f3-bd9de76951ff';
  const B = '20cb3e49-d8cd-4ed0-aae9-5add256d4818';
  const call = (timestamp, prompt, output) => ({ timestamp, prompt, output });
  // Times and tokens of a box session on 2026-12-29: the slot was bound after the second call.
  const CALLS = [
    call('2026-12-29T15:27:41.077Z', 31093, 73),
    call('2026-12-29T15:27:42.991Z', 31214, 101),
    call('2026-12-29T15:27:46.032Z', 33035, 138),
  ];
  let db;
  let linkCopilotCalls;
  beforeEach(async () => {
    ({ linkCopilotCalls } = await import('../../lib/lsl/token/token-db.mjs'));
    const Database = (await import('better-sqlite3')).default;
    db = new Database(':memory:');
    db.exec(`CREATE TABLE token_usage (timestamp TEXT, agent TEXT, process TEXT, granularity_tier TEXT, task_id TEXT,
      input_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER, output_tokens INTEGER)`);
  });
  afterEach(() => db.close());
  const row = (timestamp, taskId, input, cacheRead, output, process = 'copilot', tier = 'per-llm-call') =>
    db.prepare("INSERT INTO token_usage VALUES (?, 'copilot', ?, ?, ?, ?, ?, 0, ?)")
      .run(timestamp, process, tier, taskId, input, cacheRead, output);
  const ids = () => db.prepare('SELECT task_id FROM token_usage ORDER BY rowid').all().map((r) => r.task_id);
  const session = (third) => {
    row('2026-12-29T15:27:41.061Z', '', 31093, 0, 73);
    row('2026-12-29T15:27:42.982Z', '', 420, 30794, 101);
    row('2026-12-29T15:27:46.010Z', third, 1823, 31212, 138);
  };

  test('the first calls join the session; a second pass changes nothing', () => {
    session(A);
    row('2026-12-29T15:27:42.500Z', '', 999, 0, 7); // another session's call
    row('2026-12-29T15:20:41.061Z', '', 31093, 0, 73); // the same size, minutes earlier
    row('2026-12-29T15:27:41.061Z', '', 31093, 0, 73, 'token-adapter-copilot', 'per-session-aggregate');
    expect(linkCopilotCalls(db, A, CALLS)).toBe(2);
    expect(ids()).toEqual([A, A, A, '', '', '']);
    expect(linkCopilotCalls(db, A, CALLS)).toBe(0);
  });

  test('a row filed under another session keeps it', () => {
    session(B);
    expect(linkCopilotCalls(db, A, CALLS)).toBe(2);
    expect(ids()).toEqual([A, A, B]);
  });

  test('a session measured under a deliberate span is left as it is', () => {
    session('exp-routing-1');
    expect(linkCopilotCalls(db, A, CALLS)).toBe(0);
    expect(ids()).toEqual(['', '', 'exp-routing-1']);
  });

  test('two sessions with calls of the same size: each gets the call nearest its own', () => {
    row('2026-12-29T15:27:41.000Z', '', 100, 0, 5);
    row('2026-12-29T15:27:41.500Z', '', 100, 0, 5);
    expect(linkCopilotCalls(db, B, [call('2026-12-29T15:27:41.512Z', 100, 5)])).toBe(1);
    expect(linkCopilotCalls(db, A, [call('2026-12-29T15:27:41.010Z', 100, 5)])).toBe(1);
    expect(ids()).toEqual([A, B]);
  });

  test('a failing database links nothing and does not throw', () => {
    db.exec('DROP TABLE token_usage');
    expect(linkCopilotCalls(db, A, CALLS)).toBe(0);
  });
});
