// KM roadmap, remaining gap G6: which injected items an answer used — the
// capture joined to the agent's transcript turn, attributed without an LLM.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  specificTerms, attributeAnswer, claudeTurns, turnOf, usageFromCaptures, saveUsage, loadUsage, usageReport, usageIndex,
} from '../../lib/kb-gaps/usage.mjs';
import { captureLookup } from '../../lib/kb-gaps/sources.mjs';
import * as correction from '../../lib/kb-gaps/detectors/user-correction.mjs';
import * as weak from '../../lib/kb-gaps/detectors/weak-retrieval.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'kb-usage-'));
const C1 = 'kb://coding/Insight/01a00000-0000-7000-8000-000000000001';
const C2 = 'kb://coding/Insight/01a00000-0000-7000-8000-000000000002';
const item = (cite, topic, preview) => ({ id: cite.split('/').pop(), tier: 'insights', cite, payload: { topic, summary_preview: preview } });
const dolt = item(C1, 'Knowledge store on Dolt', 'The store runs on a dolt sql-server; `lib/kb/dolt-probe.mjs` checks it and `DOLT_PORT` sets the port. Restart with `supervisorctl restart backend-services:dolt`.');
const tmux = item(C2, 'Tmux statusline', 'The statusline is drawn by `renderStatusline()` in `scripts/statusline/render.mjs`.');

test('specificTerms: code-like tokens only, no hyphenated English, no git refs, no short home paths', () => {
  const t = specificTerms('Use `lib/kb/dolt-probe.mjs`, `DOLT_PORT`, renderStatusline and km-core-v2 to re-run; single-owner; `git worktree list`; origin/main; ~/agentic; `coding`');
  assert.ok(t.has('lib/kb/dolt-probe.mjs'));
  assert.ok(t.has('dolt_port'));
  assert.ok(t.has('renderstatusline'));
  assert.ok(t.has('km-core-v2'));
  for (const no of ['re-run', 'single-owner', 'git worktree list', 'origin/main', '~/agentic', 'coding']) assert.ok(!t.has(no), no);
});

test('attributeAnswer: cited, read, echoed; nothing for words the prompt supplied', () => {
  const injected = [dolt, tmux];
  assert.deepEqual(attributeAnswer({ answer: `See ${C1}.`, injected }).used, [{ cite: C1, how: 'cited' }]);
  assert.deepEqual(attributeAnswer({ answer: 'done', injected, read: [C2] }).used, [{ cite: C2, how: 'read' }]);
  const echoed = attributeAnswer({ answer: 'I checked `lib/kb/dolt-probe.mjs`: the port comes from DOLT_PORT.', injected }).used;
  assert.equal(echoed.length, 1);
  assert.equal(echoed[0].how, 'echoed');
  assert.deepEqual(echoed[0].terms.sort(), ['dolt_port', 'lib/kb/dolt-probe.mjs']);
  // one path alone is enough; one identifier alone is not
  assert.equal(attributeAnswer({ answer: 'in scripts/statusline/render.mjs', injected }).used[0].cite, C2);
  assert.equal(attributeAnswer({ answer: 'call renderStatusline', injected }).used.length, 0);
  // the user named it first: repeating it proves nothing
  assert.equal(attributeAnswer({ answer: 'yes, scripts/statusline/render.mjs', user: 'what does scripts/statusline/render.mjs do?', injected }).used.length, 0);
  // read without injection is kept apart
  const kb = 'kb://coding/Insight/01a00000-0000-7000-8000-0000000000ff';
  const r = attributeAnswer({ answer: 'x', injected, read: [kb] });
  assert.deepEqual(r.readOnly, [kb]);
  assert.deepEqual(r.injected, [C1, C2]);
});

function transcript(dir, session, turns) {
  const lines = [];
  for (const t of turns) {
    lines.push({ type: 'user', isMeta: true, timestamp: t.time, message: { role: 'user', content: '<local-command-caveat>x</local-command-caveat>' } });
    lines.push({ type: 'user', timestamp: t.time, sessionId: session, message: { role: 'user', content: t.user } });
    for (const call of t.kb ?? []) {
      lines.push({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: call.id, name: 'mcp__knowledge__kb_get', input: { id: call.cite } }] } });
      lines.push({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: call.id, content: `${call.cite} …` }] } });
    }
    lines.push({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'DOLT_PORT lib/kb/dolt-probe.mjs' }] } });
    if (t.answer) lines.push({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: t.answer }] } });
    lines.push({ type: 'assistant', isSidechain: true, message: { role: 'assistant', content: [{ type: 'text', text: 'subagent: scripts/statusline/render.mjs' }] } });
  }
  const file = path.join(dir, `${session}.jsonl`);
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n'));
  return file;
}

test('claudeTurns: prompts delimit turns; text but not thinking or sidechains; kb reads', () => {
  const dir = tmp();
  const f = transcript(dir, 's1', [
    { time: '2026-12-17T10:00:00Z', user: 'where does the dolt port come from?', answer: 'From DOLT_PORT.' },
    { time: '2026-12-17T10:05:00Z', user: 'and the statusline?', kb: [{ id: 't1', cite: C2 }] },
  ]);
  const turns = claudeTurns(f);
  assert.equal(turns.length, 2);
  assert.equal(turns[0].answer.trim(), 'From DOLT_PORT.');
  assert.equal(turns[1].answer, '');
  assert.deepEqual(turns[1].reads, [C2]);
});

test('usageFromCaptures: capture turn ↔ transcript turn by prompt and time; save merges by turn', () => {
  const caps = tmp();
  const home = tmp();
  transcript(home, 's1', [
    { time: '2026-12-17T10:00:00Z', user: 'where does the dolt port come from?', answer: 'It is read in lib/kb/dolt-probe.mjs from DOLT_PORT.' },
    { time: '2026-12-17T10:05:00Z', user: 'where does the dolt port come from?', answer: 'Same answer, nothing new.' },
    { time: '2026-12-17T11:00:00Z', user: 'thanks' },
  ]);
  const cap = (turn, at, query) => ({ task_id: 's1', turn, capturedAt: at, meta: { query }, items: [dolt, tmux] });
  fs.writeFileSync(path.join(caps, 's1.jsonl'), [
    cap(0, '2026-12-17T10:00:01Z', 'where does the dolt port come from?'),
    cap(1, '2026-12-17T10:05:02Z', 'where does the dolt port come from?'),
    cap(2, '2026-12-17T12:30:00Z', 'a prompt the transcript does not have'),
  ].map((c) => JSON.stringify(c)).join('\n'));
  const { records, sessions, transcripts } = usageFromCaptures({ capturesDir: caps, transcriptOf: (s) => path.join(home, `${s}.jsonl`) });
  assert.deepEqual({ sessions, transcripts, n: records.length }, { sessions: 1, transcripts: 1, n: 2 });
  assert.deepEqual(records[0].used.map((u) => u.cite), [C1]);
  assert.deepEqual(records[1].used, []); // the repeated prompt joins its own, later turn
  assert.equal(records[1].answered, true);

  const store = tmp();
  saveUsage(records, store);
  saveUsage([{ ...records[1], used: [{ cite: C2, how: 'read' }] }], store);
  const back = loadUsage({ dir: store });
  assert.equal(back.length, 2);
  assert.deepEqual(back.find((r) => r.turn === 1).used, [{ cite: C2, how: 'read' }]);
  assert.equal(usageIndex(back).get('s1#0').used[0].cite, C1);
  // no transcript on this machine: nothing recorded
  assert.equal(usageFromCaptures({ capturesDir: caps, transcriptOf: () => null }).records.length, 0);
});

test('turnOf: outside the time window is no match', () => {
  const turns = [{ time: '2026-12-17T10:00:00Z', user: 'where does the dolt port come from?', answer: 'x', reads: [] }];
  assert.ok(turnOf({ capturedAt: '2026-12-17T10:09:00Z', meta: { query: 'where does the dolt port come from?' } }, turns));
  assert.equal(turnOf({ capturedAt: '2026-12-17T10:11:00Z', meta: { query: 'where does the dolt port come from?' } }, turns), null);
});

test('usageReport: share used, by how, per agent, never-used items', () => {
  const rec = (used) => ({ agent: 'claude', injected: [C1, C2], used, readOnly: [] });
  const r = usageReport([rec([{ cite: C1, how: 'echoed' }]), rec([]), rec([])], { minInjected: 3 });
  assert.equal(r.turns, 3);
  assert.equal(r.injected, 6);
  assert.equal(r.used, 1);
  assert.equal(r.shareUsed, 0.167);
  assert.equal(r.how.echoed, 1);
  assert.equal(r.turnsUsingAny, 1);
  assert.deepEqual(r.neverUsed, [{ cite: C2, injected: 3, used: 0 }]);
});

test('captureLookup: an LSL prompt finds its capture by query and time, whatever the session id', () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'agent-session-uuid.jsonl'), [
    { task_id: 'agent-session-uuid', turn: 0, capturedAt: '2026-12-17T10:00:01Z', meta: { query: 'where does the dolt port come from?' }, items: [] },
    { task_id: 'agent-session-uuid', turn: 1, capturedAt: '2026-12-17T14:00:01Z', meta: { query: 'where does the dolt port come from?' }, items: [] },
  ].map((c) => JSON.stringify(c)).join('\n'));
  const lookup = captureLookup({ dir });
  assert.equal(lookup('lsl-file-id', 'Where does the dolt port come from?', '2026-12-17T14:00:00Z').turn, 1);
  assert.equal(lookup('lsl-file-id', 'Where does the dolt port come from?', '2026-12-17T12:00:00Z'), null);
  // same session id (experiment cells): found without a time
  assert.equal(lookup('agent-session-uuid', 'where does the dolt port come from?').turn, 0);
});

const ctxOf = (over) => ({ sets: [], feedback: [], entities: new Map(), seen: new Set(), repoOf: () => null, retrieval: async () => ({ items: [], replayed: true }), capture: async () => null, usage: async () => null, ...over });

test('user-correction: with answer usage, only the items the answer used are candidates', async () => {
  const e1 = { id: C1.split('/').pop(), name: 'Knowledge store on Dolt', entityType: 'Insight', description: 'dolt sql-server port DOLT_PORT probe' };
  const e2 = { id: C2.split('/').pop(), name: 'Tmux statusline', entityType: 'Insight', description: 'statusline render tmux colours' };
  const base = { session: 's', file: '/r/.coding/history/x.jsonl', repo: '/r', tools: [], cites: [], answer: 'a' };
  const sets = [
    { ...base, id: 'p1', index: 0, user: 'how is the statusline and the dolt port set up?' },
    { ...base, id: 'p2', index: 1, user: 'no, the tmux statusline colours are wrong now' },
  ];
  const capture = async () => ({ items: [{ id: e1.id, tier: 'insights' }, { id: e2.id, tier: 'insights' }] });
  const entities = new Map([[e1.id, e1], [e2.id, e2]]);
  // unknown usage: every injected insight is a candidate → the statusline one matches
  let f = await correction.detect(ctxOf({ sets, entities, capture }), {});
  assert.equal(f[0].target.id, e2.id);
  // the answer used only the dolt item → the statusline correction has no candidate
  const usage = async (s) => (s.id === 'p1' ? { answered: true, injected: [C1, C2], used: [{ cite: C1, how: 'echoed' }] } : null);
  f = await correction.detect(ctxOf({ sets, entities, capture, usage }), {});
  assert.equal(f.length, 0);
});

test('weak-retrieval: items offered but none used counts as weak', async () => {
  const grep = (i) => ({ name: 'Grep', input: { pattern: `p${i}` }, output: 'x', isError: false });
  const set = { session: 's', id: 'p1', index: 0, file: '/r/.coding/history/x.jsonl', repo: '/r', user: 'how does the review queue reach the viewer?', tools: Array.from({ length: 6 }, (_, i) => grep(i)), cites: [], answer: 'ChangesPanel' };
  const strong = async () => ({ items: [{ id: 'x', tier: 'insights', score: 0.9 }], replayed: false });
  assert.equal((await weak.detect(ctxOf({ sets: [set], retrieval: strong }), {})).length, 0);
  const usage = async () => ({ answered: true, injected: [C1], used: [] });
  const f = await weak.detect(ctxOf({ sets: [set], retrieval: strong, usage }), {});
  assert.equal(f.length, 1);
  assert.match(f[0].evidence[1].excerpt, /used none/);
  assert.equal((await weak.detect(ctxOf({ sets: [set], retrieval: strong, usage }), { unusedIsWeak: false })).length, 0);
});
