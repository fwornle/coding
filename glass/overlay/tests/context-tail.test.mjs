// tests/context-tail.test.mjs — the status line's incremental read of a live
// session's context-turns log (lib/glass/context-tail.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createContextTail } from '../lib/glass/context-tail.mjs';
import { statuslineData, conversationTurn } from '../lib/glass/statusline.mjs';

const TASK = 'glass-claude-20261222-101500-abcdef';
const turn = (i, { tools = true, pad = 0 } = {}) => JSON.stringify({
  ts: `2026-12-22T10:${String(i).padStart(2, '0')}:00.000Z`, task_id: TASK, model: tools ? 'claude-opus-5-5' : 'claude-haiku-4.5',
  usage: { input: i, output: 1, cache_read: 100 * i, cache_write: 0 },
  categories: [{ key: 'tools', label: 'Tool Descriptions', bytes: tools ? 500 : 0 }, { key: 'msgs', label: 'x'.repeat(pad), bytes: 10 }],
}) + '\n';
const setup = () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'glass-ctx-tail-'));
  fs.mkdirSync(path.join(root, TASK));
  return { root, file: path.join(root, TASK, 'context-turns.jsonl') };
};

test('counts the turns, keeps the last time and the latest main-loop turn', () => {
  const { root, file } = setup();
  fs.writeFileSync(file, turn(1) + turn(2) + turn(3, { tools: false }));
  const s = createContextTail({ root })(TASK);
  assert.equal(s.count, 3);
  assert.equal(s.lastTs, '2026-12-22T10:03:00.000Z');
  assert.equal(s.turn.model, 'claude-opus-5-5');
  assert.equal(s.turn.usage.input, 2, 'a side call (no tools) is not the gauge turn');
});

test('a refresh reads only what was appended; a line still being written waits', () => {
  const { root, file } = setup();
  const tail = createContextTail({ root });
  fs.writeFileSync(file, turn(1) + turn(2));
  assert.equal(tail(TASK).count, 2);
  // Rewrite the first, already-read line in place: an incremental read cannot see it.
  const text = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, text.replace('"input":1,', '"input":9,'));
  const half = turn(3);
  fs.appendFileSync(file, half.slice(0, 40));
  const mid = tail(TASK);
  assert.equal(mid.count, 2, 'a partial line is not a turn yet');
  fs.appendFileSync(file, half.slice(40));
  const after = tail(TASK);
  assert.equal(after.count, 3);
  assert.equal(after.turn.usage.input, 3);
});

test('lines split across read chunks are joined; a truncated log is read again', () => {
  const { root, file } = setup();
  const body = turn(1, { pad: 300 }) + turn(2, { pad: 900 }) + turn(3, { tools: false, pad: 50 });
  fs.writeFileSync(file, body);
  const tail = createContextTail({ root, chunk: 64 });
  const s = tail(TASK);
  const all = body.trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(s.count, all.length);
  assert.equal(s.turn.usage.input, conversationTurn(all).usage.input);
  fs.writeFileSync(file, turn(7));
  assert.equal(tail(TASK).count, 1, 'a shorter log starts over');
});

test('no plaintext log, or an id that is not one, gives null', () => {
  const { root } = setup();
  const tail = createContextTail({ root });
  assert.equal(tail(TASK), null);
  assert.equal(tail('../etc'), null);
  assert.equal(tail('a/b'), null);
});

test('statuslineData gives the same line with the incremental read as with the full one', () => {
  const { root, file } = setup();
  fs.writeFileSync(file, turn(1) + turn(2, { tools: false }) + turn(3) + turn(4, { tools: false }));
  const turns = fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const base = { session: { taskId: TASK, agent: 'claude', intercept: true, started_at: '' }, db: null, measurement: { readContextTurns: () => turns }, egress: '', glass: 't' };
  const full = statuslineData(base);
  const fast = statuslineData({ ...base, contextTail: createContextTail({ root }), measurement: { readContextTurns: () => { throw new Error('not read'); } } });
  assert.deepEqual(fast.ctx, full.ctx);
  assert.equal(fast.last_at, full.last_at);
});
