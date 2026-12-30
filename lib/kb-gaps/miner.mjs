/**
 * KB gap miner (KM roadmap P3): detectors → proposal text → `gap-miner`
 * changesets, which the curation policy holds for review.
 *
 *   runMiner()         one run: read the window, detect, compose, verify, submit
 *   acceptanceStats()  per-detector review outcomes (from the changesets)
 *
 * State (`<data home>/var/kb-gaps/state.json`): which findings were already
 * proposed or declined (never proposed twice) and when the last run was.
 * Every run writes a report to `<data home>/var/kb-gaps/runs/`.
 *
 * LLM use is background work: with `llm: 'auto'` it runs only while the
 * health coordinator says the user is active (the same presence gate as
 * consolidation). Findings that could not be composed stay unrecorded, so the
 * next run picks them up again.
 *
 * Every draft is checked before it is submitted (verify.mjs, `verify:` in the
 * config): `failed` drafts are not proposed (recorded as `verify-failed`, never
 * retried), the rest carry `verification: {status: verified|unverified, …}` on
 * the changeset, which the Changes view shows.
 */

import fs from 'node:fs';
import path from 'node:path';
import { evalDir } from '../paths/index.mjs';
import { createRequire } from 'node:module';
import YAML from 'yaml';

import { readPromptSets, historyFiles } from './lsl.mjs';
import {
  REPO_ROOT, historyRepos, captureLookup, replayRetrieval, readFeedback, listEntities, listChangesets,
  userActive, obsApiBase,
} from './sources.mjs';
import { composeProposal } from './compose.mjs';
import { verifyDraft } from './verify.mjs';
import { usageFromCaptures, saveUsage, usageIndex } from './usage.mjs';
import { uuidv7 } from '../kb/access.mjs';
import * as weakRetrieval from './detectors/weak-retrieval.mjs';
import * as contradicted from './detectors/contradicted.mjs';
import * as userCorrection from './detectors/user-correction.mjs';
import * as stalePointer from './detectors/stale-pointer.mjs';
import * as repeatedQuestion from './detectors/repeated-question.mjs';

const require = createRequire(import.meta.url);
const dataHome = require('../paths/data-home.cjs');

export const DETECTORS = [contradicted, userCorrection, weakRetrieval, repeatedQuestion, stalePointer];
export const CONFIG_PATH = path.join(REPO_ROOT, 'config', 'kb-gap-miner.yaml');
export const GROUP_PREFIX = 'gap-miner:';

export function loadConfig(file = CONFIG_PATH) {
  return YAML.parse(fs.readFileSync(file, 'utf8')) ?? {};
}

export const stateDir = (env = process.env) => path.join(dataHome.varDir({ env }), 'kb-gaps');

export function loadState(dir) {
  try { return JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')); } catch { return { lastRunAt: null, seen: {} }; }
}

export function saveState(dir, state) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'state.json');
  fs.writeFileSync(`${file}.tmp`, `${JSON.stringify(state, null, 1)}\n`);
  fs.renameSync(`${file}.tmp`, file);
}

/** The detector a changeset came from (its groupId is `gap-miner:<detector>:<date>`). */
export const detectorOf = (cs) => (String(cs.groupId ?? '').startsWith(GROUP_PREFIX) ? cs.groupId.slice(GROUP_PREFIX.length).split(':')[0] : null);

/**
 * Per detector: submitted / accepted / rejected / held, and the acceptance rate
 * of what was reviewed. Under the key `byVerification`, the same per
 * verification status (verified / unverified / none for changesets from before
 * the check) — whether a verified draft is in fact accepted more often.
 */
export function acceptanceStats(changesets) {
  const stats = {};
  const byVerification = {};
  const count = (s, cs) => {
    s.submitted++;
    if (cs.status === 'accepted' || cs.status === 'applied') s.accepted++;
    else if (cs.status === 'rejected') s.rejected++;
    else if (cs.status === 'held') s.held++;
    else s.other++;
  };
  const blank = () => ({ submitted: 0, accepted: 0, rejected: 0, held: 0, other: 0 });
  for (const cs of changesets) {
    const d = detectorOf(cs);
    if (!d) continue;
    count((stats[d] ??= blank()), cs);
    count((byVerification[cs.verification?.status ?? 'none'] ??= blank()), cs);
  }
  for (const s of [...Object.values(stats), ...Object.values(byVerification)]) {
    const reviewed = s.accepted + s.rejected;
    s.reviewed = reviewed;
    s.acceptance = reviewed ? Number((s.accepted / reviewed).toFixed(3)) : null;
  }
  Object.defineProperty(stats, 'byVerification', { value: byVerification, enumerable: false });
  return stats;
}

/**
 * Whether a detector runs: `enabled: false` stops it, `enabled: force` keeps it
 * on whatever its acceptance, otherwise it stops once enough of its proposals
 * were reviewed and too few accepted.
 */
export function detectorStatus(name, cfg, stats) {
  const d = cfg.detectors?.[name] ?? {};
  if (d.enabled === false) return { on: false, why: 'disabled in config' };
  if (d.enabled === 'force') return { on: true, why: 'forced on in config' };
  const s = stats[name];
  const min = cfg.acceptance?.minReviewed ?? 10;
  const floor = cfg.acceptance?.autoDisableBelow ?? 0.5;
  if (s && s.reviewed >= min && s.acceptance < floor) {
    return { on: false, why: `acceptance ${(s.acceptance * 100).toFixed(0)}% of ${s.reviewed} reviewed is below ${(floor * 100).toFixed(0)}% — set enabled: force to keep it` };
  }
  return { on: true, why: s ? `acceptance ${s.acceptance === null ? 'n/a' : `${(s.acceptance * 100).toFixed(0)}%`} (${s.reviewed} reviewed)` : 'no reviews yet' };
}

/** The changeset for one composed finding. Every text field passes `redact`. */
export function buildChangeset(finding, composed, { runId, now, redact = (s) => s }) {
  const r = (s) => (s === undefined || s === null ? s : redact(String(s)));
  const date = now.toISOString().slice(0, 10);
  const stamp = { detector: finding.detector, key: finding.key, runId, at: now.toISOString() };
  let ops;
  let rationale;
  if (finding.kind === 'add') {
    const description = r(composed.description);
    ops = [{
      type: 'putEntity',
      entity: {
        id: uuidv7(now.getTime()),
        name: r(composed.name || finding.title).slice(0, 120),
        entityType: 'Insight',
        layer: 'pattern',
        description,
        metadata: {
          project: finding.project ?? null,
          topic: r(composed.name || finding.title).slice(0, 120),
          summary: description,
          confidence: 0.5,
          source: 'gap-miner',
          gapMiner: stamp,
        },
      },
    }];
    rationale = `${finding.detector}: the KB had nothing on "${r(composed.name || finding.title)}" and the session searched the repo for it`;
  } else {
    const t = finding.target;
    const { provenance: _p, ...meta } = t.metadata ?? {};
    const description = r(composed.description);
    ops = [{
      type: 'putEntity',
      entity: {
        id: t.id,
        name: t.name,
        entityType: t.entityType,
        ...(t.layer ? { layer: t.layer } : {}),
        ...(t.ontologyClass ? { ontologyClass: t.ontologyClass } : {}),
        description,
        metadata: { ...meta, ...(typeof meta.summary === 'string' ? { summary: description } : {}), gapMiner: stamp },
      },
    }];
    rationale = `${finding.detector}: ${r(composed.change || finding.title)}`;
  }
  return {
    source: 'gap-miner',
    kind: finding.kind,
    ops,
    provenance: { provider: 'kb-gap-miner', model: composed.model ?? 'unknown', runId, timestamp: now.toISOString() },
    rationale,
    evidence: finding.evidence.map((e) => ({ kind: e.kind, ref: r(e.ref), ...(e.excerpt ? { excerpt: r(e.excerpt) } : {}) })),
    groupId: `${GROUP_PREFIX}${finding.detector}:${date}`,
    ...(finding.kind === 'update' && finding.target?.layer ? { layer: finding.target.layer } : {}),
  };
}

/**
 * Put a verification result on the changeset (`verification`, shown in the
 * Changes view) and its entity (`metadata.gapMiner.verification`, the status
 * only). Questions are session prompts, so they pass `redact` like all text.
 */
export function stampVerification(cs, v, redact = (s) => s) {
  const r = (s) => (s === undefined || s === null ? s : redact(String(s)));
  cs.verification = {
    status: v.status,
    reason: r(v.reason),
    at: v.at,
    questions: (v.questions ?? []).map((q) => ({
      question: r(q.question),
      ...(q.ok ? { injected: q.injected, rank: q.rank, similarity: q.similarity, droppedAt: q.droppedAt } : { error: r(q.error) }),
    })),
    ...(v.claims && !v.claims.error ? { claims: { total: v.claims.total, verified: v.claims.verified, failing: (v.claims.failing ?? []).map((c) => r(c.raw)) } } : {}),
  };
  const e = cs.ops?.find((op) => op.type === 'putEntity')?.entity;
  if (e?.metadata?.gapMiner) e.metadata.gapMiner = { ...e.metadata.gapMiner, verification: v.status };
  return cs;
}

async function postChangeset(cs, { env, fetchImpl }) {
  const res = await fetchImpl(`${obsApiBase(env)}/api/v1/changesets`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(cs),
    signal: AbortSignal.timeout(30000),
  });
  const j = await res.json();
  if (!j?.data?.id) throw new Error(`changeset rejected: HTTP ${res.status} ${j?.error ?? ''}`);
  return j.data;
}

/** A repo-relative file path (`a/b/c.tsx`); absolute and home paths are not one. */
const REL_PATH = /(?<![\w/~.-])(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,6}(?![\w/])/g;

/**
 * `redact` that leaves repo-relative file paths alone. The secret patterns read
 * a long `dir/dir/File.tsx` run as an AWS secret key and turn it into
 * `integrations/unified-<AWS_SECRET_REDACTED>.tsx` — written into the KB, that
 * is a corrupted pointer, the very thing the stale-pointer detector repairs.
 * Absolute and ~ paths (which carry user names) are still redacted.
 */
export function keepPaths(redact) {
  return (text) => {
    const kept = [];
    // private-use code points: no redaction pattern matches them, no text contains them
    const masked = String(text).replace(REL_PATH, (m) => `\uE000${kept.push(m) - 1}\uE001`);
    return redact(masked).replace(/\uE000(\d+)\uE001/g, (_, i) => kept[Number(i)]);
  };
}

async function defaultRedactor() {
  const { default: ConfigurableRedactor } = await import('../../src/live-logging/ConfigurableRedactor.js');
  const r = new ConfigurableRedactor();
  await r.initialize();
  return keepPaths((s) => r.redact(s));
}

/**
 * One run.
 * @param {{
 *   cfg?: object, env?: object, now?: Date, since?: Date|string, dryRun?: boolean,
 *   llm?: 'auto'|boolean, only?: string[], fetchImpl?: typeof fetch,
 *   deps?: object,   // test seams: sets, entities, feedback, changesets, retrieval, compose, redact, submit, userActive
 *   log?: (s: string) => void, dir?: string,
 * }} o
 */
export async function runMiner(o = {}) {
  const env = o.env ?? process.env;
  const cfg = o.cfg ?? loadConfig();
  const now = o.now ?? new Date();
  const log = o.log ?? ((s) => process.stderr.write(`[kb-gaps] ${s}\n`));
  const fetchImpl = o.fetchImpl ?? fetch;
  const deps = o.deps ?? {};
  const dir = o.dir ?? stateDir(env);
  const state = loadState(dir);
  const runId = `kb-gaps-${now.toISOString().replace(/[:.]/g, '-')}`;
  const windowDays = cfg.window?.days ?? 14;
  const since = o.since ? new Date(o.since) : new Date(now.getTime() - windowDays * 86400000);

  // --- inputs
  const changesets = deps.changesets ?? await listChangesets({ env, fetchImpl }).catch((err) => { log(`changesets unavailable (${err.message})`); return []; });
  const stats = acceptanceStats(changesets);
  const status = Object.fromEntries(DETECTORS.map((d) => [d.id, detectorStatus(d.id, cfg, stats)]));
  const active = DETECTORS.filter((d) => status[d.id].on && (!o.only || o.only.includes(d.id)));
  for (const d of DETECTORS) if (!status[d.id].on) log(`${d.id}: off — ${status[d.id].why}`);

  let sets = deps.sets;
  const repos = new Map();
  if (!sets) {
    sets = [];
    for (const r of historyRepos({ exclude: cfg.excludeRepos ?? [] })) {
      repos.set(String(r.project).toLowerCase(), r.repo);
      for (const f of historyFiles(r.history, { since, until: now })) {
        for (const s of readPromptSets(f, { repo: r.repo })) sets.push({ ...s, project: r.project });
      }
    }
  }
  const entities = new Map((deps.entities ?? await listEntities({ env, fetchImpl })).map((e) => [e.id, e]));
  const feedback = deps.feedback ?? readFeedback({ since, env });
  const lookup = deps.capture ?? captureLookup();
  // G6: which injected items each captured turn's answer used (Claude transcripts).
  let usage = deps.usage ?? null;
  if (!usage) {
    try {
      const { records } = usageFromCaptures({ capturesDir: evalDir('retrieval-captures'), since });
      if (!o.dryRun) saveUsage(records);
      usage = usageIndex(records);
      log(`answer usage: ${records.length} captured turn(s) joined to transcripts`);
    } catch (err) {
      log(`answer usage unavailable (${err.message})`);
      usage = new Map();
    }
  }
  const retrievalCache = new Map();
  const ctx = {
    sets,
    entities,
    feedback,
    seen: new Set(Object.keys(state.seen ?? {})),
    repoOf: (p) => (p ? repos.get(String(p).toLowerCase()) ?? null : null),
    capture: async (set) => lookup(set.session, set.user, set.time),
    // The usage record of a prompt set's capture: {used[], injected[], answered} | null.
    usage: async (set) => {
      const cap = lookup(set.session, set.user, set.time);
      return cap ? usage.get(`${cap.task_id}#${cap.turn}`) ?? null : null;
    },
    retrieval: deps.retrieval ?? (async (set) => {
      const k = `${set.session}#${set.id}`;
      if (retrievalCache.has(k)) return retrievalCache.get(k);
      let r = lookup(set.session, set.user, set.time);
      if (!r && cfg.detectors?.['weak-retrieval']?.replay !== false) r = await replayRetrieval(set.user, { cwd: set.cwd ?? set.repo, env, fetchImpl });
      retrievalCache.set(k, r);
      return r;
    }),
  };
  log(`window ${since.toISOString().slice(0, 10)} → ${now.toISOString().slice(0, 10)}: ${sets.length} prompt sets, ${entities.size} entities, ${feedback.length} feedback lines`);

  // --- detect (round-robin over detectors, so one noisy detector cannot fill the run)
  const per = [];
  for (const d of active) {
    try {
      const f = await d.detect(ctx, cfg.detectors?.[d.id] ?? {});
      log(`${d.id}: ${f.length} finding(s)`);
      per.push(f);
    } catch (err) {
      log(`${d.id}: failed — ${err.message}`);
      per.push([]);
    }
  }
  const findings = [];
  const max = cfg.maxPerRun ?? 25;
  for (let i = 0; findings.length < max && per.some((l) => l.length > i); i++) {
    for (const l of per) if (l[i] && findings.length < max) findings.push(l[i]);
  }

  // --- compose + submit
  const report = { runId, at: now.toISOString(), since: since.toISOString(), dryRun: Boolean(o.dryRun), detectors: status, stats, findings: [] };
  const llmOn = o.llm === true || (o.llm !== false && (deps.userActive ? await deps.userActive() : await userActive({ env, fetchImpl })));
  if (!llmOn && findings.length) log(`LLM not allowed now (user not active, or --no-llm): ${findings.length} finding(s) left for the next run`);
  const compose = deps.compose ?? ((f) => composeProposal(f, { env, fetchImpl, cfg: cfg.llm ?? {} }));
  const redact = deps.redact ?? (findings.length && llmOn ? await defaultRedactor() : (s) => s);
  const submit = deps.submit ?? ((cs) => postChangeset(cs, { env, fetchImpl }));
  const vcfg = cfg.verify ?? {};
  const verify = vcfg.enabled === false ? null
    : (deps.verify ?? ((f, cs) => verifyDraft(f, cs, { cwd: ctx.repoOf(f.project) ?? REPO_ROOT, now, cfg: vcfg, env, fetchImpl })));
  for (const f of findings) {
    const row = { detector: f.detector, key: f.key, kind: f.kind, title: f.title, target: f.target?.id ?? null, evidence: f.evidence.length };
    report.findings.push(row);
    if (!llmOn) { row.result = 'pending'; continue; }
    let composed;
    try {
      composed = await compose(f);
    } catch (err) {
      row.result = 'compose-failed';
      row.error = err.message;
      continue; // unrecorded: retried next run
    }
    if (composed.skip) {
      row.result = 'declined';
      row.reason = composed.skip;
      if (!o.dryRun) state.seen[f.key] = { status: 'declined', reason: composed.skip, at: now.toISOString() };
      continue;
    }
    const cs = buildChangeset(f, composed, { runId, now, redact });
    if (verify) {
      let v;
      try {
        v = await verify(f, cs);
      } catch (err) {
        v = { status: 'unverified', reason: `check failed: ${err.message}`, questions: [], claims: null, at: now.toISOString() };
      }
      stampVerification(cs, v, redact);
      row.verification = { status: v.status, reason: cs.verification.reason };
      if (v.status === 'failed' && vcfg.dropFailed !== false) {
        row.result = 'verify-failed';
        if (o.dryRun) row.changeset = cs;
        else state.seen[f.key] = { status: 'verify-failed', reason: cs.verification.reason, at: now.toISOString() };
        continue;
      }
    }
    if (o.dryRun) {
      row.result = 'dry-run';
      row.changeset = cs;
      continue;
    }
    try {
      const saved = await submit(cs);
      row.result = saved.status;
      row.changeset = saved.id;
      state.seen[f.key] = { status: saved.status, changeset: saved.id, at: now.toISOString() };
    } catch (err) {
      row.result = 'submit-failed';
      row.error = err.message;
    }
  }

  if (!o.dryRun) {
    state.lastRunAt = now.toISOString();
    saveState(dir, state);
  }
  fs.mkdirSync(path.join(dir, 'runs'), { recursive: true });
  const reportFile = path.join(dir, 'runs', `${runId}${o.dryRun ? '-dry' : ''}.json`);
  fs.writeFileSync(reportFile, `${JSON.stringify(report, null, 1)}\n`);
  report.file = reportFile;
  return report;
}
