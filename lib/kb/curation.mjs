// The coding KB's curation gate (KM roadmap P1, .planning/km-aws-context.md).
//
// One place that reads config/curation-policy.yaml and wraps a store so its
// writes become changesets: obs-api (the store's owner) and every script that
// opens the LevelDB itself use it, so a backfill run with obs-api stopped is
// recorded the same way as a live write.
//
// KM_CHANGESETS=0 turns the gate off for the process: writes go straight to
// the store, as before.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import { createRequire } from 'node:module';
import { CurationGate, gatedStore, validatePolicy } from '@fwornle/km-core';

const require = createRequire(import.meta.url);
const { graphExportsDir } = require('../paths/data-home.cjs');

/**
 * Where held / reviewed changesets are journaled: next to the graph exports,
 * on the TRACKED kb/ side of the data home. The LevelDB under var/ is a
 * projection that gets rebuilt; the review queue must not go with it.
 */
export function changesetJournalDir(env = process.env) {
  // Tests point this at a temp dir: a test that holds a changeset must not
  // journal it into the user's real data home.
  if (env.KM_CHANGESET_JOURNAL_DIR) return env.KM_CHANGESET_JOURNAL_DIR;
  return path.join(path.dirname(graphExportsDir()), 'changesets');
}

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const CURATION_POLICY_PATH = path.join(REPO_ROOT, 'config', 'curation-policy.yaml');

export function changesetsEnabled(env = process.env) {
  return env.KM_CHANGESETS !== '0';
}

/** Read and check the policy; throws with the reason when it is unusable. */
export function loadCurationPolicy(policyPath = CURATION_POLICY_PATH) {
  return validatePolicy(YAML.parse(fs.readFileSync(policyPath, 'utf8')));
}

/**
 * A gate on `store`, or null (with the reason on stderr) when the policy
 * cannot be loaded — callers then write directly rather than holding every
 * write behind a broken policy.
 */
export function createCurationGate(store, { policyPath = CURATION_POLICY_PATH, label = 'kb', similarity, evidence, journalDir = changesetJournalDir(), trust, ontology } = {}) {
  try {
    const policy = loadCurationPolicy(policyPath);
    return new CurationGate(store, { policy, journalDir, ...(similarity ? { similarity } : {}), ...(evidence ? { evidence } : {}), ...(trust !== undefined ? { trust } : {}), ...(ontology ? { ontology } : {}) });
  } catch (err) {
    process.stderr.write(`[${label}] curation policy ${policyPath} not loaded, gate off: ${err.message}\n`);
    return null;
  }
}

/**
 * `store` labelled with who is writing. With the gate off (or null) the
 * label is dropped and the store is used directly.
 */
export function labelledStore(store, gate, ctx, { provider = 'coding', env = process.env } = {}) {
  if (!store) return store;
  const base = store.raw ?? store;
  return gatedStore(base, changesetsEnabled(env) ? gate : null, {
    ...ctx,
    provenance: { provider, model: 'none', runId: `${provider}-${process.pid}`, ...(ctx.provenance ?? {}) },
  });
}

/**
 * For a script that opened the coding KB itself: its writes become
 * `migration` changesets (applied by policy, recorded for audit).
 */
const migrationStores = new WeakMap();
export function migrationStore(store, scriptName) {
  const base = store.raw ?? store;
  // Not a GraphKMStore (a test double): nothing to record changesets in.
  if (!base.records || typeof base.records.putRecord !== 'function') return store;
  const cached = migrationStores.get(base);
  if (cached) return cached;
  const gate = createCurationGate(base, { label: scriptName });
  const wrapped = labelledStore(base, gate, {
    source: 'migration',
    rationale: scriptName,
    groupId: `${scriptName}-${new Date().toISOString().slice(0, 19)}`,
  }, { provider: scriptName });
  migrationStores.set(base, wrapped);
  return wrapped;
}

/**
 * Evidence count for a changeset, for policy rules with `evidenceBelow`: the
 * number of DISTINCT DAYS among the source digests of each NEW Insight it
 * puts (the lowest, when it puts several). One session's bug fix produces
 * one or two digests on one day; the gate holds an insight minted from that
 * alone for review, so a one-off episode is not published as a "recurring"
 * pattern (2026-12-18: "Windows CI Test Cleanup (EBUSY …)", one observation).
 *
 * Unknown (NaN, so the rule is skipped) when the changeset puts no new
 * Insight, the Insight names no digests, or none of them resolve. A put of an
 * id that already exists is an upsert of an established insight, not new.
 * Digest ids are the consolidator's legacy (system 'A') ids or km-core ids.
 */
export function evidenceCounter(store) {
  const dayOf = (d) => {
    const m = d?.metadata ?? {};
    const day = m.date ?? m.createdAt ?? d?.createdAt;
    return typeof day === 'string' ? day.slice(0, 10) : null;
  };
  return async (cs) => {
    let least = Number.NaN;
    for (const op of cs.ops ?? []) {
      if (op.type !== 'putEntity') continue;
      const e = op.entity ?? {};
      if ((e.entityType ?? e.ontologyClass) !== 'Insight') continue;
      if (e.id && (await store.getEntity(e.id))) continue;
      const ids = Array.isArray(e.metadata?.digest_ids) ? e.metadata.digest_ids : [];
      const days = new Set();
      for (const id of ids) {
        const digest = (await store.findByLegacyId?.({ system: 'A', id })) ?? (await store.getEntity(id));
        const day = dayOf(digest);
        if (day) days.add(day);
      }
      if (days.size === 0) continue;
      if (!(days.size >= least)) least = days.size;
    }
    return least;
  };
}

/**
 * Similarity score for a changeset (0–1), for policy rules with
 * `nearDuplicateAbove`: the best cosine match of each new entity's name +
 * description against what the KB already holds, with the id of the entity
 * it matched (`{ score, match }`), so the review shows what it duplicates.
 * `embed(text)` returns a vector; `search(vector)` returns `[{ id, score }]`.
 * Score NaN when there is nothing to compare or the lookup fails — the rule
 * is then skipped (NaN is never "above" a threshold), so an unavailable
 * index never holds writes.
 */
export function similarityScorer({ embed, search }) {
  return async (cs) => {
    let best = Number.NaN;
    let match;
    for (const op of cs.ops) {
      if (op.type !== 'putEntity') continue;
      const text = [op.entity.name, op.entity.description].filter(Boolean).join('\n').trim();
      if (!text) continue;
      try {
        const hits = await search(await embed(text));
        for (const h of hits) {
          if (op.entity.id && String(h.id) === String(op.entity.id)) continue;
          if (!(h.score <= best)) {
            best = h.score;
            match = String(h.id);
          }
        }
      } catch (err) {
        process.stderr.write(`[kb-curation] similarity lookup failed: ${err.message}\n`);
        return { score: Number.NaN };
      }
    }
    return match === undefined ? { score: best } : { score: best, match };
  };
}
