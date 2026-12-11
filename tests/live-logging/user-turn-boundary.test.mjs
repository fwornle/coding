/**
 * Turn boundaries in Claude transcripts (src/live-logging/user-turn-boundary.js,
 * used by ETM's extractExchanges and the artifact backfill).
 *
 * Only a prompt the developer typed starts a turn; a background-task notice or
 * a peer message starts one only while the agent is idle. A skill body, an
 * attached image, the compaction summary are user-role entries too, and each
 * used to cut the running turn in two: the observation of the first half saw a
 * Skill call and reported "Artifacts: none" for a turn that wrote files.
 * Shapes below are verbatim from Claude Code transcripts (keys trimmed).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { userEntryKind, turnHasEnded, opensTurn } from '../../src/live-logging/user-turn-boundary.js';
import EnhancedTranscriptMonitor from '../../scripts/enhanced-transcript-monitor.js';

let n = 0;
const at = () => new Date(Date.UTC(2026, 11, 11, 14, 0, n++)).toISOString();
const user = (content, extra = {}) => ({ type: 'user', uuid: `u${n}`, timestamp: at(), message: { role: 'user', content }, ...extra });
const prompt = (text) => user(text, { origin: { kind: 'human' } });
const toolResult = (id) => user([{ type: 'tool_result', tool_use_id: id, content: 'ok' }]);
const assistant = (blocks, stop) => ({ type: 'assistant', uuid: `a${n}`, timestamp: at(), message: { role: 'assistant', content: blocks, stop_reason: stop } });
const toolUse = (id, name, input) => assistant([{ type: 'tool_use', id, name, input }], 'tool_use');
const say = (text) => assistant([{ type: 'text', text }], 'end_turn');

test('the kinds Claude Code writes', () => {
  assert.equal(userEntryKind(prompt('fix it')), 'prompt');
  assert.equal(userEntryKind(toolResult('t1')), 'tool_result');
  assert.equal(userEntryKind(user('Base directory for this skill: /x', { isMeta: true, sourceToolUseID: 'toolu_1' })), 'injected');
  assert.equal(userEntryKind(user([{ type: 'text', text: '[Image: source: /tmp/a.png]' }], { isMeta: true })), 'injected');
  assert.equal(userEntryKind(user('This session is being continued…', { isCompactSummary: true, isVisibleInTranscriptOnly: true })), 'injected');
  assert.equal(userEntryKind(user('<task-notification>…', { origin: { kind: 'task-notification' } })), 'trigger');
  assert.equal(userEntryKind(user('Another Claude session sent a message:', { isMeta: true, origin: { kind: 'peer', from: 'x' } })), 'trigger');
  assert.equal(userEntryKind(assistant([], 'end_turn')), null);
});

test('transcripts written before `origin` existed keep their behaviour', () => {
  assert.equal(userEntryKind(user('plain prompt')), 'prompt');
  assert.equal(userEntryKind(user('<task-notification>\n<task-id>abc</task-id>')), 'trigger');
  assert.equal(userEntryKind(user('skill body', { isMeta: true })), 'injected');
});

test('turnHasEnded follows the last stop_reason', () => {
  assert.equal(turnHasEnded({ stopReason: 'end_turn' }), true);
  assert.equal(turnHasEnded({ stopReason: 'tool_use' }), false);
  assert.equal(turnHasEnded(null), false);
});

/** extractExchanges on an ETM instance that has no live state. */
async function exchangesOf(messages) {
  const etm = Object.create(EnhancedTranscriptMonitor.prototype);
  etm.debug = () => {};
  etm.config = {};
  return etm.extractExchanges(messages);
}

test('a turn with an image, a skill and a mid-turn notification stays one exchange', async () => {
  const msgs = [
    prompt('make a pdf of the findings [Image #1]'),
    user([{ type: 'text', text: '[Image: source: /tmp/shot.png]' }], { isMeta: true }),
    toolUse('t1', 'Skill', { skill: 'pdf' }),
    toolResult('t1'),
    user('Base directory for this skill: /skills/pdf', { isMeta: true, sourceToolUseID: 't1' }),
    toolUse('t2', 'Write', { file_path: '/repo/share/report.md', content: 'x' }),
    toolResult('t2'),
    user('<task-notification>bg done', { origin: { kind: 'task-notification' } }),
    toolUse('t3', 'Bash', { command: 'pandoc share/report.md -o share/report.html' }),
    toolResult('t3'),
    say('Done: share/report.pdf'),
  ];
  const ex = await exchangesOf(msgs);
  assert.equal(ex.length, 1);
  assert.deepEqual(ex[0].toolCalls.map((t) => t.name), ['Skill', 'Write', 'Bash']);
  assert.match(ex[0].userMessage, /make a pdf/);
  assert.equal(ex[0].lastMessageUuid, msgs.at(-1).uuid);
});

test('a notification after the turn ended starts a turn; the next prompt another', async () => {
  const ex = await exchangesOf([
    prompt('run the rebuild'),
    toolUse('t1', 'Bash', { command: 'rebuild.sh' }),
    toolResult('t1'),
    say('started'),
    user('<task-notification>rebuild failed', { origin: { kind: 'task-notification' } }),
    toolUse('t2', 'Bash', { command: 'tail log' }),
    toolResult('t2'),
    say('the purge failed'),
    prompt('fix it'),
  ]);
  assert.equal(ex.length, 3);
  assert.deepEqual(ex.map((e) => e.toolCalls.length), [1, 1, 0]);
});

test('a transcript resuming with the compaction summary is one turn with the work after it', async () => {
  const ex = await exchangesOf([
    user('This session is being continued from a previous conversation…', { isCompactSummary: true }),
    toolUse('t1', 'Edit', { file_path: '/repo/a.js', old_string: 'a', new_string: 'b' }),
    toolResult('t1'),
    say('done'),
  ]);
  assert.equal(ex.length, 1);
  assert.equal(ex[0].toolCalls.length, 1);
});

test('an injected instruction after the turn ended starts new work: a turn of its own', async () => {
  const ex = await exchangesOf([
    prompt('integrate the adapter'),
    toolUse('t1', 'Edit', { file_path: '/repo/a.js', old_string: 'a', new_string: 'b' }),
    toolResult('t1'),
    say('first part done'),
    user('Continue: integrate the second adapter', { isMeta: true }),
    toolUse('t2', 'Edit', { file_path: '/repo/b.js', old_string: 'a', new_string: 'b' }),
    toolResult('t2'),
    say('done'),
  ]);
  assert.equal(ex.length, 2);
  assert.deepEqual(ex.map((e) => e.toolCalls[0].input.file_path), ['/repo/a.js', '/repo/b.js']);
});

test('opensTurn: the decision table', () => {
  const running = { stopReason: 'tool_use' };
  const ended = { stopReason: 'end_turn' };
  const skill = user('Base directory for this skill: /x', { isMeta: true, sourceToolUseID: 't' });
  const note = user('<task-notification>', { origin: { kind: 'task-notification' } });
  assert.equal(opensTurn(prompt('x'), running), true);
  assert.equal(opensTurn(skill, running), false);
  assert.equal(opensTurn(note, running), false);
  assert.equal(opensTurn(note, ended), true);
  assert.equal(opensTurn(skill, null), true);
  assert.equal(opensTurn(toolResult('t'), running), false);
});

test('a background-task notice queued while the turn runs (queue-operation only) stays in the turn', async () => {
  const queued = (content) => ({ type: 'queue-operation', operation: 'enqueue', timestamp: at(), content });
  const ex = await exchangesOf([
    prompt('investigate the installer'),
    toolUse('t1', 'Bash', { command: 'ls' }),
    toolResult('t1'),
    queued('<task-notification>\n<task-id>abc</task-id> done'),
    toolUse('t2', 'Write', { file_path: '/repo/x.sh', content: 'x' }),
    toolResult('t2'),
    say('done'),
    queued('<task-notification>\n<task-id>def</task-id> done'),
    toolUse('t3', 'Bash', { command: 'tail log' }),
    toolResult('t3'),
    say('checked'),
  ]);
  assert.equal(ex.length, 2, 'mid-turn notice joins the turn; the one after end_turn opens its own');
  assert.deepEqual(ex.map((e) => e.toolCalls.length), [2, 1]);
});
