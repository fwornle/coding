/**
 * The Routing view's session chips and row keys (llm-routing/sessions.ts).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { loadRoutingModules } from '../helpers/dashboard-ts.mjs';

const { sessionLabelOf, sessionKeyOf, sessionsOf, sessionsByAgent, rowKeyOf, callOf } = await loadRoutingModules({ names: ['sessions'], entry: 'sessions', prefix: 'sessions-' });

const row = (taskId, extra = {}) => ({ id: 1, timestamp: '2026-12-22T10:00:00.000Z', group: 'pi', session: '', taskId, ...extra });

test('a session is named by its tmux name, its start, or its own id', () => {
  assert.equal(sessionLabelOf(row('glass-pi-e2fe-20261222-171705-65a1b0', { session: 'glass-pi-e2fe' })), 'glass-pi-e2fe');
  assert.equal(sessionLabelOf(row('glass-pi-20261222-110738-df861b')), 'pi · Dec 22 11:07');
  assert.equal(sessionLabelOf(row('ffcef1b1-1ca8-4c1b-8dcd-4fcfd912b061', { group: 'claude' })), 'claude · ffcef1b1');
  assert.equal(sessionLabelOf(row('ses_d823173f3ffeVfhnBgkVH37Pw6', { group: 'opencode' })), 'opencode · …H37Pw6');
});

test('a check, a benchmark cell or an unbound call is no session', () => {
  for (const id of ['verify-pr140-marked-small', 'verify-pr140-plain-small-4', 'diag-medium-fg-check',
    'coding-v1-box2--opencode-rapid-proxy-claude-sonnet-5--grep-L1-r1', 'exp--pi-m-f-e--r1', '', undefined]) {
    assert.equal(sessionLabelOf(row(id)), '', String(id));
    assert.equal(sessionKeyOf(row(id)), '', String(id));
  }
});

test('sessionsOf: one entry per session, most called first, with its span', () => {
  const e2fe = 'glass-pi-e2fe-20261222-171705-65a1b0';
  const got = sessionsOf([
    row('verify-pr140-plain'),
    row(e2fe, { session: 'glass-pi-e2fe', timestamp: '2026-12-22T19:00:00.000Z' }),
    row('glass-pi-20261222-110738-df861b'),
    row(e2fe, { session: 'glass-pi-e2fe', timestamp: '2026-12-22T17:00:00.000Z' }),
  ].map(callOf));
  assert.deepEqual(got.map((s) => [s.key, s.calls]), [['glass-pi-e2fe', 2], ['glass-pi-20261222-110738-df861b', 1]]);
  assert.deepEqual([got[0].first, got[0].last, got[0].taskId], ['2026-12-22T17:00:00.000Z', '2026-12-22T19:00:00.000Z', e2fe]);
});

test('sessionsOf: the API\'s counts add up over the task ids of one session', () => {
  const task = (taskId, session, calls, first, last) => ({ group: 'pi', session, taskId, calls, first, last });
  const got = sessionsOf([
    task('glass-pi-e2fe-20261222-171705-65a1b0', 'glass-pi-e2fe', 187, '2026-12-22T17:00:00.000Z', '2026-12-22T18:00:00.000Z'),
    task('glass-pi-e2fe-20261222-090000-aaaaaa', 'glass-pi-e2fe', 13, '2026-12-22T09:00:00.000Z', '2026-12-22T10:00:00.000Z'),
    task('exp--pi-m-f-e--r1', '', 40, '2026-12-22T09:00:00.000Z', '2026-12-22T10:00:00.000Z'),
  ]);
  assert.deepEqual(got.map((s) => [s.key, s.calls, s.first, s.last]),
    [['glass-pi-e2fe', 200, '2026-12-22T09:00:00.000Z', '2026-12-22T18:00:00.000Z']]);
});

test('rows of two databases with the same id keep separate keys', () => {
  assert.notEqual(rowKeyOf(row('a', { id: 1389 })), rowKeyOf(row('b', { id: 1389, timestamp: '2026-12-23T06:43:46.701Z' })));
});

test('sessionsByAgent: grouped by agent, the last active first', () => {
  const at = (h) => `2026-12-22T${h}:00:00.000Z`;
  const groups = sessionsByAgent(sessionsOf([
    row('glass-pi-20261222-110738-df861b', { timestamp: at('10') }),
    row('glass-pi-20261222-110738-df861b', { timestamp: at('11') }),
    row('glass-opencode-20261222-120000-aaaaaa', { group: 'opencode', timestamp: at('12') }),
    row('glass-pi-20261222-130000-bbbbbb', { timestamp: at('13') }),
  ].map(callOf)));
  assert.deepEqual(groups.map((g) => [g.agent, g.sessions.map((s) => s.calls)]), [['pi', [1, 2]], ['opencode', [1]]]);
});
