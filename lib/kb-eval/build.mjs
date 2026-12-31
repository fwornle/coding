/**
 * Build the KB evaluation sets (config/kb-eval/<kb>.json, KM roadmap P4).
 *
 * Sources
 *   coding  the kb-ab fact sets (evalDir('kb-ab-sampler')/facts/kbs-*.json): a
 *           symptom, facts chosen against real deliverables, the insight they
 *           came from — kept only where every fact is still in that insight;
 *           then questions drafted from current insights.
 *   okb     incidents with a known root cause and resolution in the graph
 *           (RootCause -CAUSES-> Incident -RESOLVED_BY-> Resolution|Decision|
 *           ActionItem), the symptom as the question.
 *
 * Drafting (rapid-llm-proxy, process kb-eval-build): the model writes the
 * question in the asker's words and picks 2–4 facts the answer needs, copied
 * verbatim from the ANSWER text. Every fact is checked to match its source
 * with the grader that will score it; a question that contains a fact is
 * dropped (it would grade its own prompt).
 *
 * Grep filter (coding-v1's lesson: a benchmark that one grep answers measures
 * grep): for each distinctive token in the question, `git grep` the repo; if a
 * single file it finds holds every required fact, the scenario is dropped.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { gradeChecklist } from '../kgbench/graders.mjs';

const PROXY = (env) => (env.RAPID_LLM_PROXY_URL || env.LLM_CLI_PROXY_URL || env.LLM_PROXY_URL || `http://localhost:${env.LLM_CLI_PROXY_PORT ?? '12435'}`).replace(/\/+$/, '').replace(/\/api\/complete$/, '');

const STOP = new Set('about after again against also because been before being between both could does doing during each every from have having here into just like more most much only other over same should some such than that their them then there these they this those through under until very were what when where which while will with would your yours make makes made shows show still keeps getting cannot doesnt dont isnt wont'.split(' '));

/** Distinctive tokens of a question: identifiers, paths, long words. */
export function questionTokens(q) {
  const raw = String(q).match(/[A-Za-z_][\w./-]{3,}/g) ?? [];
  const out = new Set();
  for (const t of raw) {
    const w = t.replace(/[./-]+$/, '');
    const ident = /[._/]|[a-z][A-Z]|\d/.test(w);
    if (ident ? w.length >= 4 : w.length >= 7 && !STOP.has(w.toLowerCase())) out.add(w);
  }
  return [...out];
}

/**
 * The file a single grep of one question token finds that already holds every
 * required fact, or null.
 */
export function grepAnswerable(sc, { repo, maxFiles = 40, exec = execFileSync, read = (f) => fs.readFileSync(path.join(repo, f), 'utf8') } = {}) {
  const spec = { checklist: sc.checklist.filter((f) => f.must !== false) };
  for (const tok of questionTokens(sc.question)) {
    let files = [];
    try {
      files = String(exec('git', ['-C', repo, 'grep', '-l', '-i', '-F', '--', tok], { encoding: 'utf8', maxBuffer: 1 << 24, stdio: ['ignore', 'pipe', 'ignore'] }))
        .split('\n').filter(Boolean);
    } catch { continue; } // exit 1 = no match
    if (files.length > maxFiles) continue; // too common to be "the" grep
    for (const f of files) {
      let text;
      try { text = read(f); } catch { continue; }
      if (gradeChecklist(text, spec).score >= 1) return { token: tok, file: f };
    }
  }
  return null;
}

const literal = (id, value) => ({ id, match: { value }, must: true });

/** True when every required fact matches `text` (with the scoring grader). */
export const factsIn = (checklist, text) => gradeChecklist(text, { checklist }).score >= 1;

/** A question that already states one of its facts grades its own prompt. */
export const leaksFact = (question, checklist) => checklist.some((f) => gradeChecklist(question, { checklist: [f] }).score >= 1);

// ── coding: kb-ab fact sets ─────────────────────────────────────────────────

const SYMPTOM = /diagnoses this symptom for an operator:\s*([\s\S]+?)\.\s+The file must/i;

/** Scenarios from the kb-ab fact sets whose facts all still sit in their insight. */
export async function fromKbAb({ dir, specDir, getEntity }) {
  const out = [];
  const skipped = [];
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => /^kbs-.*\.json$/.test(f)).sort(); } catch { return { scenarios: out, skipped }; }
  for (const f of files) {
    const set = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
    const e = await getEntity(set.insightId);
    if (!e) { skipped.push({ id: set.topic, why: 'insight gone' }); continue; }
    let symptom = set.goalSummary;
    try {
      const spec = fs.readFileSync(path.join(specDir, `${set.topic}.yaml`), 'utf8').replace(/\n\s+/g, ' ');
      symptom = SYMPTOM.exec(spec)?.[1]?.trim() || symptom;
    } catch { /* goalSummary */ }
    const checklist = set.facts.filter((x) => x.required !== false).map((x) => ({ id: x.id, match: { type: 'regex', value: x.source, flags: x.flags || '' }, must: true }));
    const text = `${e.name}\n${e.description ?? ''}`;
    if (!factsIn(checklist, text)) { skipped.push({ id: set.topic, why: 'facts no longer in the insight' }); continue; }
    out.push({
      id: set.topic.replace(/^kbs-/, 'kbab-'),
      question: `${symptom} — what is the root cause, how do I confirm it, and what fixes it?`,
      targets: [e.id],
      checklist,
      tags: ['kb-ab', e.entityType],
      source: { kind: 'kb-ab', ref: set.topic, entity: e.name },
    });
  }
  return { scenarios: out, skipped };
}

// ── drafting ────────────────────────────────────────────────────────────────

export function draftMessages({ context, answer, kind }) {
  const who = kind === 'okb'
    ? 'an on-call engineer who sees the symptom below in a failing pipeline and asks the operational knowledge base what causes it and how to fix it'
    : 'a developer working in this repository who hits the problem (or needs the knowledge) described below and asks the project knowledge base';
  return [
    {
      role: 'system',
      content: [
        'You write evaluation questions for a knowledge base. Reply with JSON only.',
        `The asker is ${who}.`,
        'Write {"question": "...", "facts": ["...", "..."]}:',
        '- question: one or two sentences in the asker\'s own words, describing what they observe or need. It must NOT contain any of the facts, and must not quote file paths, function names or error strings that appear only in the answer.',
        '- facts: 2 to 4 short strings, each copied VERBATIM (exact characters, same case) from the ANSWER text, each one something a correct answer must state: the cause, the fix, a specific setting, value, command or file. 2–8 words, or one identifier. No generic words ("the service", "timeout").',
        'If the answer text is too vague to support a specific question, reply {"skip": "<why>"}.',
      ].join('\n'),
    },
    {
      role: 'user',
      content: `${context ? `CONTEXT (what the asker can observe):\n${context.slice(0, 2500)}\n\n` : ''}ANSWER (the knowledge base's text):\n${answer.slice(0, 6000)}`,
    },
  ];
}

export function parseDraft(text) {
  const m = String(text ?? '').match(/\{[\s\S]*\}/);
  if (!m) return null;
  try { return JSON.parse(m[0]); } catch { return null; }
}

export async function draft(input, { env = process.env, fetchImpl = fetch, timeoutMs = 90000 } = {}) {
  const res = await fetchImpl(`${PROXY(env)}/api/complete`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ process: 'kb-eval-build', complexity: 'medium', messages: draftMessages(input) }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`llm proxy HTTP ${res.status}`);
  return parseDraft((await res.json()).content);
}

/** A drafted scenario, or {reject} with the reason. */
export function checkDraft(d, { answer, id }) {
  if (!d) return { reject: 'no JSON' };
  if (d.skip) return { reject: `model skipped: ${String(d.skip).slice(0, 120)}` };
  const facts = (Array.isArray(d.facts) ? d.facts : []).map((s) => String(s).trim()).filter((s) => s.length >= 4);
  if (!d.question || facts.length < 2) return { reject: 'fewer than 2 usable facts' };
  const checklist = facts.slice(0, 4).map((v, i) => literal(`f${i + 1}`, v));
  const kept = checklist.filter((f) => factsIn([f], answer));
  if (kept.length < 2) return { reject: `facts not verbatim in the answer (${kept.length}/${checklist.length})` };
  if (leaksFact(d.question, kept)) return { reject: 'question states a fact' };
  return { scenario: { id, question: String(d.question).trim(), checklist: kept } };
}

// ── okb: incidents with a known cause and fix ───────────────────────────────

const relType = (r) => r.attributes?.type ?? r.type;
const FIX_TYPES = new Set(['Resolution', 'Decision', 'ActionItem']);

/**
 * Incidents with a RootCause (CAUSES →) and a fix (RESOLVED_BY →), each as
 * {incident, symptoms, causes, fixes}.
 */
export function okbCases(entities, relations) {
  const byId = new Map(entities.map((e) => [e.id, e]));
  const into = new Map();
  const outOf = new Map();
  for (const r of relations) {
    const from = r.source ?? r.from;
    const to = r.target ?? r.to;
    (outOf.get(from) ?? outOf.set(from, []).get(from)).push({ type: relType(r), other: to });
    (into.get(to) ?? into.set(to, []).get(to)).push({ type: relType(r), other: from });
  }
  const cases = [];
  for (const inc of entities.filter((e) => e.entityType === 'Incident')) {
    const causes = (into.get(inc.id) ?? []).filter((r) => r.type === 'CAUSES').map((r) => byId.get(r.other)).filter((e) => e?.entityType === 'RootCause');
    const fixes = (outOf.get(inc.id) ?? []).filter((r) => r.type === 'RESOLVED_BY').map((r) => byId.get(r.other)).filter((e) => e && FIX_TYPES.has(e.entityType));
    if (!causes.length || !fixes.length) continue;
    const symptoms = [
      ...(outOf.get(inc.id) ?? []).filter((r) => r.type === 'CAUSES'),
      ...(into.get(inc.id) ?? []).filter((r) => r.type === 'OBSERVED_IN'),
    ].map((r) => byId.get(r.other)).filter((e) => e?.entityType === 'Symptom');
    cases.push({ incident: inc, symptoms, causes, fixes });
  }
  return cases;
}

const entText = (e) => `${e.name}\n${e.description ?? ''}`;

export function okbDraftInput(c) {
  const context = [
    ...c.symptoms.map((s) => `Symptom: ${entText(s)}`),
    `Incident: ${entText(c.incident)}`,
  ].join('\n\n');
  const answer = [
    ...c.causes.map((e) => `Root cause: ${entText(e)}`),
    ...c.fixes.map((e) => `${e.entityType}: ${entText(e)}`),
  ].join('\n\n');
  return { context, answer, kind: 'okb' };
}

const words = (s) => new Set(String(s).toLowerCase().match(/[a-z0-9_]{3,}/g) ?? []);
const jaccard = (a, b) => {
  let n = 0;
  for (const x of a) if (b.has(x)) n++;
  return a.size + b.size - n ? n / (a.size + b.size - n) : 0;
};

/**
 * Incidents an RCA run created (metadata.rcaRunKey): the description states
 * the root cause and the recommended action, the evidence what was observed.
 * Repeats across runs (same cause, Jaccard ≥ 0.6) are kept once.
 */
export function okbRunCases(entities) {
  const kept = [];
  for (const inc of entities.filter((e) => e.entityType === 'Incident' && e.metadata?.rcaRunKey && e.description)) {
    const w = words(inc.metadata.rootCause ?? inc.description);
    if (kept.some((k) => jaccard(k.w, w) >= 0.6)) continue;
    kept.push({ inc, w });
  }
  return kept.map(({ inc }) => inc);
}

export function okbRunDraftInput(inc) {
  const ev = (Array.isArray(inc.metadata?.evidence) ? inc.metadata.evidence : [])
    .map((x) => `- ${x.finding ?? x}`).join('\n');
  const where = String(inc.name).split(':')[0];
  return { context: `Pipeline/step: ${where}\nObserved:\n${ev}`, answer: entText(inc), kind: 'okb' };
}
