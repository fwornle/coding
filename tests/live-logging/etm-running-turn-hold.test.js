/**
 * tests/live-logging/etm-running-turn-hold.test.js
 *
 * A long Claude turn was observed after its first few tool calls and never
 * again (2026-12-11): the "Claude structural" completion check called the turn
 * done at its first in-between sentence, a flush fired the observation, and the
 * fire cursor marked the turn as observed. The 90-tool-call turn ended up as one
 * 'low' row about its first command, which the dashboard hides.
 *
 * Pinned on the real prototype methods with a fake `this`:
 *   - isAssistantComplete reads Claude's stop_reason;
 *   - _firePromptSetObservation holds a running Claude turn without moving the
 *     cursor, and fires it in full once it ended.
 */

import ETM, { isRunningClaudeExchange } from '../../scripts/enhanced-transcript-monitor.js';

const proto = ETM.prototype;
const NOW = Date.parse('2026-12-11T16:00:00Z');
const ago = (min) => new Date(NOW - min * 60000).toISOString();
const turn = (id, extra) => ({ uuid: id, id, lastMessageUuid: `${id}-end`, timestamp: ago(20), lastMessageAt: ago(1), ...extra });

function fireSelf() {
  const fired = [];
  const self = {
    observationWriter: {},
    sessionId: 'ses',
    agentType: 'claude',
    transcriptPath: '/t/a.jsonl',
    _lastFiredExchangeUuid: new Map(),
    _lastFiredExchangeTs: new Map(),
    _extractFileChanges: () => ({ modifiedFiles: [], readFiles: [] }),
    _turnKeyForSet: () => 'k',
    _splitIntoRecaptureBatches: (p) => [p],
    _fireBatchObservation: (batch) => { fired.push(batch.map((e) => `${e.id}:${e.toolCalls.length}`)); },
    _fireContext: proto._fireContext,
    debug: () => {},
    saveLastProcessedUuid: () => {},
    fired,
  };
  return self;
}
const fire = async (self, set) => {
  proto._firePromptSetObservation.call(self, set);
  await new Promise((r) => setTimeout(r, 0));
};

describe('isAssistantComplete (claude) reads stop_reason', () => {
  const complete = (ex) => proto.isAssistantComplete.call({ isOpenCodePath: () => false }, '/t/a.jsonl', 'claude', [ex]);
  test('tool_use: running, even with text in between', () => {
    expect(complete({ stopReason: 'tool_use', claudeResponse: 'Next I am checking …' }).complete).toBe(false);
  });
  test('end_turn: complete', () => {
    expect(complete({ stopReason: 'end_turn', claudeResponse: 'done' }).complete).toBe(true);
  });
  test('no stop_reason recorded: the old text heuristic still decides', () => {
    expect(complete({ stopReason: null, claudeResponse: 'done' }).complete).toBe(true);
  });
});

describe('isRunningClaudeExchange', () => {
  test('tool_use, recent, no newer turn: running', () => {
    expect(isRunningClaudeExchange(turn('a', { stopReason: 'tool_use' }), NOW)).toBe(true);
  });
  test('ended, closed by a newer prompt, or idle 30+ min: not running', () => {
    expect(isRunningClaudeExchange(turn('a', { stopReason: 'end_turn' }), NOW)).toBe(false);
    expect(isRunningClaudeExchange(turn('a', { stopReason: 'tool_use', closedByNextTurn: true }), NOW)).toBe(false);
    expect(isRunningClaudeExchange(turn('a', { stopReason: 'tool_use', lastMessageAt: ago(31) }), NOW)).toBe(false);
  });
  test('an exchange without lastMessageAt keeps the old behaviour', () => {
    expect(isRunningClaudeExchange({ id: 'a', stopReason: 'tool_use' }, NOW)).toBe(false);
  });
});

describe('_firePromptSetObservation holds a running Claude turn', () => {
  const realNow = Date.now;
  beforeAll(() => { Date.now = () => NOW; });
  afterAll(() => { Date.now = realNow; });

  test('a flush mid-turn fires nothing; the end of the turn fires it whole', async () => {
    const self = fireSelf();
    const mid = turn('t1', { stopReason: 'tool_use', toolCalls: [{}] });
    await fire(self, [mid]);
    await fire(self, [{ ...mid, toolCalls: [{}, {}, {}] }]);
    expect(self.fired).toEqual([]);
    await fire(self, [{ ...mid, stopReason: 'end_turn', toolCalls: new Array(90).fill({}) }]);
    expect(self.fired).toEqual([['t1:90']]);
  });

  test('an interrupted turn is fired once a newer prompt closes it', async () => {
    const self = fireSelf();
    await fire(self, [turn('t1', { stopReason: 'tool_use', toolCalls: [{}], closedByNextTurn: true })]);
    expect(self.fired).toEqual([['t1:1']]);
  });

  test('earlier finished turns in the same set still fire', async () => {
    const self = fireSelf();
    await fire(self, [
      turn('t1', { stopReason: 'end_turn', toolCalls: [{}], closedByNextTurn: true }),
      turn('t2', { stopReason: 'tool_use', toolCalls: [{}, {}] }),
    ]);
    expect(self.fired).toEqual([['t1:1']]);
  });

  test('other agents are not held', async () => {
    const self = Object.assign(fireSelf(), { agentType: 'opencode' });
    await fire(self, [turn('t1', { stopReason: 'tool_use', toolCalls: [{}] })]);
    expect(self.fired).toEqual([['t1:1']]);
  });
});
