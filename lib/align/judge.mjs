/**
 * The alignment judge — two readings, no master source.
 *
 * READING 1 (extract): one target item and its context items, each labelled
 * with its source kind. The model lists substantive disagreements, quoting
 * both sides verbatim, and says which side its evidence supports. No source is
 * the master (.planning/source-alignment.md, decision 2): a pack may be better
 * than the page it came from, a contradiction with the code may be a code bug.
 *
 * READING 2 (re-read, sides swapped): each finding alone, the other side shown
 * FIRST (lib/job-classes/replay-judge.mjs: a position bias cancels only when
 * the order changes). The finding stands when reading 2 calls it real; the
 * readings AGREE when both name the same supported side.
 *
 * Tri-state like lib/kgbench/judge.mjs: a failed call never throws, it leaves
 * the target or finding `pending`, and the run keeps everything else.
 */

import { createHash } from 'node:crypto';

const KINDS = ['contradiction', 'outdated', 'missing-here', 'only-here', 'code-finding'];
const TOPICS = ['behaviour', 'decision', 'concept', 'reference'];
const CTX_CHARS = 7000;
const TARGET_CHARS = 12000;

export const EXTRACT_SYSTEM = `You compare ONE target item with context items from other sources (Confluence pages, knowledge-pack documents, MkDocs pages, source code). No source is authoritative by default: a knowledge pack may hold more context than the Confluence page it started from, or be written from scratch; code is usually right about behaviour, but a disagreement can be a bug in the code.
Report only SUBSTANTIVE disagreements a maintainer must act on:
- "contradiction": the two state different facts about the same thing.
- "outdated": one side describes an older state (renamed, removed, changed default, value, version, URL, endpoint).
- "missing-here": an important fact on the target's topic that a context item states and the target lacks.
- "only-here": a concrete technical claim in the target that no context item supports (it may be right; the other sources lack it).
- "code-finding": the code looks wrong against a documented decision or contract.
Ignore wording, style, formatting, language (German is fine) and trivia (people, meetings, credentials, account ids, bucket names).
For each finding:
- target_quote: verbatim from the target ("" only for missing-here)
- other_id: the context item id; other_quote: verbatim from it ("" only for only-here)
- supports: "target", "other" or "undecided" — which side the evidence in front of you supports; "undecided" when you cannot tell, never a guess
- reason: one or two sentences, what decides it
- change: "target", "other" or "both" — which side should be edited; proposed_text: the corrected or added text for that side
- topic: behaviour | decision | concept | reference
- priority: P1 (wrong and harmful), P2 (wrong), P3 (incomplete)
At most 8 findings. If they agree, return {"findings":[]}.
Return JSON only: {"findings":[{"kind":...,"topic":...,"target_quote":...,"other_id":...,"other_quote":...,"supports":...,"reason":...,"change":...,"proposed_text":...,"priority":...}]}`;

const REREAD_ANSWER = `- supports: "A", "B" or "undecided" — which passage the evidence shown supports; "undecided" when it cannot be told from what is shown
- reason: one sentence
Return JSON only: {"real":...,"supports":...,"reason":...}`;

/**
 * Reading 2 asks the question that fits the finding's kind: a missing fact
 * never "contradicts" anything, so asking every kind whether the two
 * passages are incompatible dismissed every missing-here finding (first A1
 * run, 2026-12-14: 8 of 8).
 */
export const REREAD_SYSTEM = {
  conflict: `Two sources may disagree. You see a passage from each, A and B, with some text around it. Decide:
- real: true when A and B really state different or incompatible things about the same subject (not wording, not one being more detailed in a compatible way); false otherwise
${REREAD_ANSWER}`,
  missing: `Source B may lack a fact that source A states. You see A's passage and B's text around where it would belong. Decide:
- real: true when B covers the same topic, does not state A's fact (or anything equivalent) in what is shown, and a reader relying on B would need it; false when B states it, or the fact does not belong in B
${REREAD_ANSWER.replace('which passage the evidence shown supports', 'which side should change: "B" when B should add the fact, "A" when A is wrong to state it')}`,
};

const rereadKind = (kind) => (kind === 'missing-here' ? 'missing' : 'conflict');

const label = (it) => `${it.id} [${it.sourceKind}${it.title ? `: ${it.title}` : ''}]`;

export function extractMessages(target, context) {
  const ctx = context.map((c) => `<<ITEM id=${label(c)}>>\n${c.text.slice(0, CTX_CHARS)}`).join('\n\n');
  return [
    { role: 'system', content: EXTRACT_SYSTEM },
    { role: 'user', content: `TARGET ${label(target)}:\n${target.text.slice(0, TARGET_CHARS)}\n\nCONTEXT ITEMS:\n${ctx}` },
  ];
}

/** ±`around` lines of `text` around lines [a, b], or the head when not located. */
export function excerpt(text, lines, around = 12) {
  const all = String(text).split('\n');
  if (!lines) return all.slice(0, 2 * around).join('\n');
  return all.slice(Math.max(0, lines[0] - 1 - around), Math.min(all.length, lines[1] + around)).join('\n');
}

/** Reading 2: the OTHER side as A (shown first), the target as B. */
export function rereadMessages({ kind, other, otherQuote, otherLines, target, targetQuote, targetLines }) {
  return [
    { role: 'system', content: REREAD_SYSTEM[rereadKind(kind)] },
    {
      role: 'user',
      content: `A — ${label(other)}\nPassage: ${otherQuote || '(nothing on this)'}\nAround it:\n${excerpt(other.text, otherLines)}\n\n`
        + (rereadKind(kind) === 'missing'
          // Absence can only be judged on the whole text.
          ? `B — ${label(target)}, all of it:\n${target.text.slice(0, TARGET_CHARS)}`
          : `B — ${label(target)}\nPassage: ${targetQuote || '(nothing on this)'}\nAround it:\n${excerpt(target.text, targetLines)}`),
    },
  ];
}

export function parseJsonObject(text) {
  const m = /\{[\s\S]*\}/.exec(String(text ?? ''));
  if (!m) throw new Error('no JSON object in the answer');
  return JSON.parse(m[0]);
}

const pick = (v, allowed, fallback) => (allowed.includes(v) ? v : fallback);

/** Reading 1's findings, cleaned: unknown kinds dropped, fields defaulted. */
export function parseExtract(text, contextIds) {
  const raw = parseJsonObject(text).findings;
  if (!Array.isArray(raw)) throw new Error('findings is not a list');
  return raw
    .filter((f) => KINDS.includes(f?.kind))
    .map((f) => ({
      kind: f.kind,
      topic: pick(f.topic, TOPICS, 'reference'),
      targetQuote: String(f.target_quote ?? ''),
      otherId: contextIds.includes(f.other_id) ? f.other_id : (contextIds.find((id) => String(f.other_id ?? '').startsWith(id)) ?? null),
      otherQuote: String(f.other_quote ?? ''),
      supports: pick(f.supports, ['target', 'other', 'undecided'], 'undecided'),
      reason: String(f.reason ?? ''),
      change: pick(f.change, ['target', 'other', 'both'], null),
      proposedText: String(f.proposed_text ?? ''),
      priority: pick(f.priority, ['P1', 'P2', 'P3'], 'P3'),
    }));
}

/**
 * Reading 2's answer, mapped back: A was the other side, B the target. For a
 * missing-here finding "B" means "the target should add it", which is the
 * same as reading 1 saying the evidence supports the other side.
 */
export function parseReread(text, kind) {
  const r = parseJsonObject(text);
  let supports = r.supports === 'A' ? 'other' : r.supports === 'B' ? 'target' : 'undecided';
  if (rereadKind(kind) === 'missing' && supports !== 'undecided') supports = supports === 'target' ? 'other' : 'target';
  return { real: r.real === true, supports, reason: String(r.reason ?? '') };
}

/** A stable key for a prompt, so answers given by an agent can be matched back. */
export const promptKey = (messages) => createHash('sha256').update(JSON.stringify(messages)).digest('hex').slice(0, 16);

/**
 * `complete` for the standalone path: answers recorded by the agent running
 * the skill, keyed by promptKey. An unanswered prompt is recorded in
 * `missing` and fails like a proxy outage (the item stays pending).
 */
const MATCH_SYSTEM = `You decide whether two findings from comparing the same documents describe the SAME issue.
They were written by separate runs, so wording, quotes and proposed text may differ.
Same issue = the same fact or claim is missing, wrong or in conflict. That includes a finding
that covers finding 1's fact together with other facts (a run may fold several into one).
Different issue = finding 2 does not cover finding 1's fact, even if they touch the same section.
Answer with JSON only: {"same": true|false, "reason": "<one sentence>"}`;

const describeFinding = (f) => [
  `kind: ${f.kind}; topic: ${f.topic}`,
  ...f.sides.map((s) => `${s.role} (${s.source}, ${s.title}) quote: ${s.quote ? JSON.stringify(s.quote) : '(nothing)'}`),
  `verdict: ${f.supports?.reason ?? ''}`,
  ...(f.proposal ?? []).map((p) => `proposed for ${p.source}: ${p.proposed ?? ''}`),
].join('\n');

/** Is new finding `b` the same issue as earlier finding `a`? (finding identity across runs) */
export function matchMessages(a, b) {
  return [
    { role: 'system', content: MATCH_SYSTEM },
    { role: 'user', content: `Finding 1 (earlier run):\n${describeFinding(a)}\n\nFinding 2 (this run):\n${describeFinding(b)}` },
  ];
}

export function parseMatch(text) {
  const r = parseJsonObject(text);
  return { same: r.same === true, reason: String(r.reason ?? '') };
}

export function answersComplete(answers, missing = []) {
  return async (messages) => {
    const key = promptKey(messages);
    if (answers[key] !== undefined) return answers[key];
    missing.push({ key, messages });
    throw new Error(`no recorded answer for prompt ${key}`);
  };
}
