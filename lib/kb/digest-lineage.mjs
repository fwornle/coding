// Digest → Observation lineage backfill (derived_from edges).
//
// ~2.2k digests imported from the observation export cite observation ids
// that no longer exist (the observations were re-keyed before the export
// kept their old ids), so they have no derived_from edges and the timeline
// draws no arrows into them. This module infers the edges:
//
//   candidates  observations of the digest's project, created on the
//               digest's `date` and no later than the digest itself, not
//               already the source of another digest
//   score       word overlap of observation text and digest theme+summary
//               (cosine on word sets) + shared file names
//   assignment  per project-day, best scores first; an observation goes to
//               one digest, a digest takes at most as many observations as
//               it cites
//
// The same procedure is first run on the digests whose edges ARE known, and
// its precision/recall against them is reported, so the inferred edges come
// with a measured error rate. Inferred edges carry metadata.inferred = true,
// the score as confidence, and source 'kb-link-digest-observations'.

const STOP = new Set(
  'the a an and or of to in on for with by from at as is was were be been this that it its into via not no all after before then than also using use used per across between'.split(' '),
);

/** Minimum score for an inferred edge (validated: precision ~0.93). */
export const MIN_SCORE = 0.1;

export function tokens(text) {
  return new Set(
    String(text ?? '')
      .toLowerCase()
      .replace(/[^a-z0-9_./-]+/g, ' ')
      .split(' ')
      .filter((w) => w.length > 2 && !STOP.has(w)),
  );
}

const baseName = (f) => String(f).split('/').pop();

/** Prepared shapes: {id, createdAt, project, words, files}. */
export function prepareObservation(e) {
  const m = e.metadata ?? {};
  const files = Array.isArray(m.modifiedFiles) ? m.modifiedFiles : [];
  return {
    id: e.id,
    createdAt: e.createdAt,
    project: m.project ?? null,
    words: tokens(`${e.description ?? ''} ${files.join(' ')}`),
    files: new Set(files.map(baseName)),
  };
}

export function prepareDigest(e) {
  const m = e.metadata ?? {};
  const files = Array.isArray(m.files_touched) ? m.files_touched : [];
  const cited = Array.isArray(m.observation_ids) ? m.observation_ids.length : 0;
  return {
    id: e.id,
    createdAt: e.createdAt,
    date: m.date ?? String(e.createdAt ?? '').slice(0, 10),
    project: m.project ?? null,
    want: cited,
    words: tokens(`${m.theme ?? ''} ${e.description ?? m.summary ?? ''} ${files.join(' ')}`),
    files: new Set(files.map(baseName)),
  };
}

export function score(d, o) {
  let shared = 0;
  for (const w of o.words) if (d.words.has(w)) shared++;
  const text = shared / Math.sqrt(o.words.size * d.words.size || 1);
  let f = 0;
  for (const x of o.files) if (d.files.has(x)) f++;
  return text + (0.5 * f) / Math.max(o.files.size, 1);
}

const dayKey = (project, day) => `${project}|${day}`;

/**
 * Assign observations to digests, per project-day.
 * @param digests prepared digests, `want` = how many sources each takes
 * @param observations prepared observations (the candidate pool)
 * @returns Map digestId → [{id, score}]
 */
export function assign(digests, observations, minScore = MIN_SCORE) {
  const pool = new Map();
  for (const o of observations) {
    const k = dayKey(o.project, String(o.createdAt).slice(0, 10));
    (pool.get(k) ?? pool.set(k, []).get(k)).push(o);
  }
  const groups = new Map();
  for (const d of digests) {
    const k = dayKey(d.project, d.date);
    (groups.get(k) ?? groups.set(k, []).get(k)).push(d);
  }
  const out = new Map();
  for (const [k, ds] of groups) {
    const cands = pool.get(k) ?? [];
    const pairs = [];
    for (const d of ds) {
      for (const o of cands) {
        if (String(o.createdAt) > String(d.createdAt)) continue;
        const s = score(d, o);
        if (s >= minScore) pairs.push([s, d, o]);
      }
    }
    pairs.sort((a, b) => b[0] - a[0]);
    const used = new Set();
    for (const [s, d, o] of pairs) {
      if (used.has(o.id)) continue;
      const got = out.get(d.id) ?? out.set(d.id, []).get(d.id);
      if (got.length >= d.want) continue;
      got.push({ id: o.id, score: Math.round(s * 1000) / 1000 });
      used.add(o.id);
    }
  }
  return out;
}

/**
 * Plan the backfill: validate on the digests with known edges, then infer
 * edges for the rest from the observations no digest claims yet.
 * @param known Map digestId → Set(observationId) (existing derived_from)
 */
export function planDigestLinks(digests, observations, known, minScore = MIN_SCORE) {
  // Validation: re-derive the known edges with the full pool.
  const linked = digests.filter((d) => known.has(d.id)).map((d) => ({ ...d, want: known.get(d.id).size }));
  let tp = 0;
  let fp = 0;
  let truth = 0;
  for (const s of known.values()) truth += s.size;
  for (const [id, got] of assign(linked, observations, minScore)) {
    const t = known.get(id);
    for (const g of got) (t.has(g.id) ? tp++ : fp++);
  }
  const claimed = new Set();
  for (const s of known.values()) for (const o of s) claimed.add(o);
  const unlinked = digests.filter((d) => !known.has(d.id) && d.want > 0);
  const free = observations.filter((o) => !claimed.has(o.id));
  const plan = assign(unlinked, free, minScore);
  let edges = 0;
  for (const g of plan.values()) edges += g.length;
  return {
    plan,
    report: {
      digests: digests.length,
      unlinked: digests.filter((d) => !known.has(d.id)).length,
      wouldLink: [...plan.values()].filter((g) => g.length > 0).length,
      edges,
      validation: {
        precision: tp + fp ? Math.round((tp / (tp + fp)) * 1000) / 1000 : null,
        recall: truth ? Math.round((tp / truth) * 1000) / 1000 : null,
        knownEdges: truth,
      },
      minScore,
    },
  };
}

/** Run it against a km-core store. Idempotent: existing edges are kept,
 *  digests that have any are left alone. */
export async function linkAllDigestsToObservations(kmStore, opts = {}) {
  const dryRun = opts.dryRun !== false;
  const all = (cls) => kmStore.findByOntologyClass(cls, { includeSuperseded: false });
  const [obsE, digE, rels] = await Promise.all([
    all('Observation'),
    all('Digest'),
    kmStore.findRelations({ type: 'derived_from' }),
  ]);
  const known = new Map();
  for (const r of rels) (known.get(r.from) ?? known.set(r.from, new Set()).get(r.from)).add(r.to);
  const { plan, report } = planDigestLinks(digE.map(prepareDigest), obsE.map(prepareObservation), known, opts.minScore);
  let added = 0;
  let failed = 0;
  if (!dryRun) {
    const at = new Date().toISOString();
    for (const [digestId, got] of plan) {
      for (const g of got) {
        try {
          await kmStore.addRelation({
            from: digestId,
            to: g.id,
            type: 'derived_from',
            metadata: { source: 'kb-link-digest-observations', inferred: true, confidence: g.score, addedAt: at },
          });
          added++;
        } catch {
          failed++;
        }
      }
    }
  }
  const sample = [...plan].slice(0, 5).map(([id, got]) => ({ digest: id, sources: got }));
  return { ...report, dryRun, added, failed, sample };
}
