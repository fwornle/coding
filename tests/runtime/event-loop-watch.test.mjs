// tests/runtime/event-loop-watch.test.mjs — the stall detector names what blocked the loop.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createEventLoopWatch } from '../../lib/runtime/event-loop-watch.mjs';

function rig() {
  let t = 0;
  const lines = [];
  const w = createEventLoopWatch({ thresholdMs: 1000, tickMs: 250, now: () => t, log: (l) => lines.push(l), timer: false });
  return { w, lines, advance: (ms) => { t += ms; }, at: () => t };
}

test('an on-time tick is not a stall', () => {
  const { w, lines, advance } = rig();
  advance(250);
  assert.equal(w.check(), null);
  advance(900); // 650 ms late: under the threshold
  assert.equal(w.check(), null);
  assert.deepEqual(lines, []);
});

test('a sync job that finished during the stall is named', () => {
  const { w, lines, advance } = rig();
  advance(250);
  w.check();
  // the export runs synchronously for 3 s, then the late tick fires
  w.activity('kb export', () => { advance(3000); });
  advance(250);
  const stall = w.check();
  assert.equal(stall.blockedMs, 3000);
  assert.deepEqual(stall.suspects.map((s) => [s.kind, s.label, s.state]), [['job', 'kb export', 'finished during the stall']]);
  assert.match(lines[0], /^event loop blocked 3000ms — job kb export \(3000ms, finished during the stall\)$/);
});

test('in-flight requests are listed, longest first, and a request that ended before the stall is not', () => {
  const { w, advance } = rig();
  const mw = w.track();
  const req = (url) => { const res = new EventEmitter(); mw({ method: 'GET', url }, res, () => {}); return res; };
  const done = req('/api/early');
  advance(100);
  done.emit('close'); // closed before the stall started
  advance(150);
  w.check();
  req('/api/observations?limit=50');
  advance(200);
  req('/api/changesets/summary');
  advance(2000); // blocked
  const stall = w.check();
  assert.deepEqual(stall.suspects.map((s) => s.label), ['GET /api/observations', 'GET /api/changesets/summary']);
  assert.ok(stall.suspects.every((s) => s.state === 'running'));
});

test('async jobs stay open until they settle; a throwing job is closed and rethrows', async () => {
  const { w, advance } = rig();
  let release;
  const p = w.activity('parent synthesis', () => new Promise((r) => { release = r; }));
  assert.throws(() => w.activity('bad', () => { throw new Error('boom'); }), /boom/);
  advance(1500);
  const stall = w.check();
  assert.deepEqual(stall.suspects.map((s) => [s.label, s.state]), [
    ['parent synthesis', 'running'],
    ['bad', 'finished during the stall'],
  ]);
  release('ok');
  assert.equal(await p, 'ok');
});

test('a stall with nothing tracked says so, and stats keep it', () => {
  const { w, lines, advance } = rig();
  advance(1400);
  w.check();
  assert.match(lines[0], /nothing tracked was active/);
  const s = w.stats();
  assert.equal(s.stallsLastHour, 1);
  assert.equal(s.recentStalls[0].blockedMs, 1150);
  assert.equal(s.delayMs, null, 'no histogram without start()');
});
