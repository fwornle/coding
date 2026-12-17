/**
 * Check a gap-miner draft before it is proposed (KM roadmap, remaining gap G1).
 *
 * AWS Context replays the questions from the traces with a learning applied
 * and proposes only what helps: passed → VERIFIED, could not evaluate →
 * UNVERIFIED, failed → not proposed. Here, two deterministic checks (no LLM):
 *
 *   retrieval  Each question that triggered the finding is asked again through
 *              `/api/retrieve` with the draft as an unsaved candidate
 *              (`candidates`, judge off, the Claude hook's budget and threshold). The
 *              draft goes through the same search, fusion, trust and budget
 *              steps as stored knowledge; an update replaces the stored item.
 *              Passed = the draft is injected for at least half the questions.
 *   claims     The code-claim verifier (ObservationConsolidator.verifyInsight,
 *              persist off) over the draft's text. Failed = a file, function or
 *              route it names does not exist (machine paths `~/…`, `/…` and
 *              paths git ignores, such as `dist/`, are not counted: neither is
 *              in the repo's history); for an update, also any claim
 *              the finding reported as stale that is still there.
 *
 * Verdict:
 *   failed      claims fail, or an added item is not injected for its own question
 *   verified    an add passes retrieval and claims; an update has claims that
 *               all hold (and no stale one left)
 *   unverified  nothing to check (no question, no checkable claim) or the check
 *               could not run (obs-api down or without `candidates`)
 *
 * Retrieval is only a pass criterion for additions: an update was already
 * retrieved (that is how it was used), and a corrected item may rightly stop
 * matching the question it was wrong about. For updates it is recorded only.
 */

import path from 'node:path';
import { execFileSync } from 'node:child_process';

import { clip } from './detectors/common.mjs';
import { obsApiBase, REPO_ROOT } from './sources.mjs';

/** Claim types that name something concrete enough that a miss means "does not exist". */
const HARD = new Set(['PATH', 'FILE_BASENAME', 'FUNCTION', 'ROUTE']);
const machinePath = (raw) => /^(~|\/)/.test(String(raw));

/**
 * Whether git ignores a path in `root` (build output such as `dist/`, which
 * exists only after a build): its absence says nothing about the draft.
 */
export function gitIgnored(root, raw) {
  try {
    execFileSync('git', ['-C', root, 'check-ignore', '-q', '--no-index', String(raw)], { stdio: 'ignore', timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

/** The questions a finding came from (the route takes up to 500 characters). */
export function questionsOf(finding, max = 3) {
  const c = finding.context ?? {};
  const raw = [
    c.question,
    ...(c.examples ?? []).map((e) => e.question),
    c.usedFor,
    ...(c.reports ?? []).map((r) => r.query),
  ];
  const out = [];
  for (const q of raw) {
    const t = clip(q, 500);
    if (t.length >= 10 && !out.includes(t)) out.push(t);
  }
  return out.slice(0, max);
}

/** The entity a changeset proposes (its first putEntity). */
export const draftOf = (cs) => cs.ops?.find((o) => o.type === 'putEntity')?.entity ?? null;

/** The text the verifier reads: an Insight's summary, else the description. */
const textOf = (e) => String(e?.metadata?.summary || e?.description || '');

/**
 * Ask retrieval with the draft as a candidate.
 * @returns {Promise<{ok: true, injected: boolean, rank: number|null, similarity: number, droppedAt: string|null} | {ok: false, error: string}>}
 */
export async function replayWithDraft(question, entity, { cwd, env = process.env, fetchImpl = fetch, cfg = {} } = {}) {
  try {
    const res = await fetchImpl(`${obsApiBase(env)}/api/retrieve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        query: question,
        budget: cfg.budget ?? 3000,
        threshold: cfg.threshold ?? 0.75,
        judge: false,
        context: cwd ? { cwd } : null,
        candidates: [entity],
      }),
      signal: AbortSignal.timeout(cfg.timeoutMs ?? 30000),
    });
    if (!res.ok) return { ok: false, error: `retrieve HTTP ${res.status}` };
    const j = await res.json();
    const hit = (j.meta?.candidates ?? []).find((c) => c.id === entity.id);
    if (!hit) return { ok: false, error: 'retrieval ignored the candidate (obs-api without candidate support — restart it)' };
    return { ok: true, injected: hit.injected, rank: hit.rank, similarity: hit.similarity, droppedAt: hit.droppedAt };
  } catch (err) {
    return { ok: false, error: `retrieve failed: ${err.message}` };
  }
}

let consolidator = null;

/** The code-claim verifier over a text, with nothing persisted. */
export async function checkClaims(text) {
  if (!consolidator) {
    const { ObservationConsolidator } = await import('../../src/live-logging/ObservationConsolidator.js');
    consolidator = new ObservationConsolidator({ dbPath: path.join(REPO_ROOT, '.observations', 'observations.db') });
  }
  const v = await consolidator.verifyInsight({ id: 'gap-miner-draft', summary: text }, { persist: false });
  return { total: v.totalClaims, verified: v.verifiedClaims, stale: v.staleClaims.map((s) => ({ raw: s.raw, type: s.type })) };
}

/**
 * Check one draft.
 * @param {object} finding   the detector's finding
 * @param {object} cs        the changeset buildChangeset made from it
 * @param {{retrieve?: Function, claims?: Function, ignored?: (raw: string) => boolean, cwd?: string|null, now?: Date, cfg?: object, env?: object, fetchImpl?: typeof fetch}} o
 * @returns {Promise<{status: 'verified'|'unverified'|'failed', reason: string, questions: object[], claims: object|null, at: string}>}
 */
export async function verifyDraft(finding, cs, o = {}) {
  const cfg = o.cfg ?? {};
  const now = o.now ?? new Date();
  const entity = draftOf(cs);
  const out = (status, reason, questions = [], claims = null) => ({ status, reason, questions, claims, at: now.toISOString() });
  if (!entity) return out('unverified', 'the changeset proposes no entity');

  // --- claims
  let claims = null;
  try {
    claims = await (o.claims ?? checkClaims)(textOf(entity));
  } catch (err) {
    claims = { error: err.message };
  }
  if (claims && !claims.error) {
    const ignored = o.ignored ?? ((raw) => gitIgnored(o.cwd ?? REPO_ROOT, raw));
    const hard = claims.stale.filter((s) => HARD.has(s.type) && !machinePath(s.raw) && !(s.type === 'PATH' && ignored(s.raw)));
    const reported = new Set((finding.context?.staleClaims ?? []).map((s) => s.raw));
    const still = claims.stale.filter((s) => reported.has(s.raw));
    claims.failing = [...new Map([...hard, ...still].map((s) => [s.raw, s])).values()];
    if (claims.failing.length) {
      return out('failed', `names what the repo does not have: ${claims.failing.slice(0, 4).map((s) => s.raw).join(', ')}`, [], claims);
    }
  }

  // --- retrieval
  const asked = questionsOf(finding, cfg.maxQuestions ?? 3);
  const retrieve = o.retrieve ?? ((q, e) => replayWithDraft(q, e, { cwd: o.cwd, env: o.env, fetchImpl: o.fetchImpl, cfg }));
  const questions = [];
  for (const q of asked) questions.push({ question: q, ...(await retrieve(q, entity)) });
  const ran = questions.filter((q) => q.ok);
  const injected = ran.filter((q) => q.injected).length;

  if (finding.kind === 'add') {
    if (!asked.length) return out('unverified', 'no question to replay', questions, claims);
    if (ran.length < questions.length) return out('unverified', questions.find((q) => !q.ok).error, questions, claims);
    if (injected * 2 < ran.length) {
      const why = ran.find((q) => !q.injected)?.droppedAt ?? 'not injected';
      return out('failed', `not retrieved for its own question (${injected}/${ran.length}; dropped at ${why})`, questions, claims);
    }
    return out('verified', `retrieved for ${injected}/${ran.length} question(s)${claims?.total ? `, ${claims.verified}/${claims.total} code claims hold` : ''}`, questions, claims);
  }

  // update: the claims decide; retrieval is recorded
  if (claims?.error) return out('unverified', `claim check failed: ${claims.error}`, questions, claims);
  if (!claims?.total) return out('unverified', 'no checkable code claim in the new text', questions, claims);
  if (claims.stale.length) return out('unverified', `${claims.verified}/${claims.total} code claims hold; the rest are not checkable here`, questions, claims);
  return out('verified', `all ${claims.total} code claims hold`, questions, claims);
}
