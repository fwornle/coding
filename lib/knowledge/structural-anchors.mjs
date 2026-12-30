// The structural-anchor invariant, in one place.
//
// THE RULE: every knowledge row has a PARENT edge (lib/kb/relation-vocabulary.mjs):
// a structural node is CONTAINED by its parent (`contains`, parent -> child),
// an artifact is HOMED in one (`about`, artifact -> home). `mentions`,
// `derived_from` and the rest do NOT count.
//
// WHY REFERENCES DO NOT COUNT
//
// `mentions` and `derived_from` are most of this graph's edges and are hidden
// by default in the viewer, because drawing them makes the canvas unreadable.
// A row whose only edges are references is therefore connected in
// the data and a floating dot on screen. "Orphan" (degree 0) does not describe
// what an operator sees: the header could honestly report 14 orphans over a
// picture showing ~81 stranded nodes. `stranded` below is that second number.
//
// Shared by:
//   - scripts/anchor-unstructured-entities.mjs  (repair + --check CLI)
//   - scripts/health-coordinator.js             (graph_integrity slice)
// so the guard and the repair can never disagree about what a violation is.

export const STRUCTURAL_EDGE_TYPES = Object.freeze(new Set(['contains', 'about']));

/**
 * The (child, parent) an edge places, or null when it places nothing.
 * `contains` points parent -> child; `about` points child (artifact) -> home.
 */
export function parentPairOf(r) {
  const t = edgeType(r);
  if (t === 'contains') return { child: edgeTo(r), parent: edgeFrom(r) };
  if (t === 'about') return { child: edgeFrom(r), parent: edgeTo(r) };
  return null;
}

/**
 * Classes subject to the invariant. Observations are deliberately absent —
 * they are raw stream, shielded from the canvas; they are homed in their
 * Project like every artifact, but holding the raw stream to the canvas rule
 * would make the guard about history rather than about what is drawn.
 */
export const ANCHORED_CLASSES = Object.freeze(
  new Set(['Insight', 'OnlineInsight', 'Digest', 'OnlineDigest', 'Detail', 'SubComponent', 'Component']),
);

/** The read API spells edges source/target; the write API spells them from/to. */
export const edgeFrom = (r) => r.from ?? r.source;
export const edgeTo = (r) => r.to ?? r.target;
export const edgeType = (r) => r.type ?? r.attributes?.type;
export const classOf = (e) => e.ontologyClass ?? e.entityType;

/**
 * The edge that places a row under its parent, the inverse of `parentPairOf`:
 * an artifact is homed with `about`, a structural node is contained.
 */
export function anchorEdge(e, parentId) {
  return /(Insight|Digest|Observation)$/.test(classOf(e) ?? '')
    ? { from: e.id, to: parentId, type: 'about' }
    : { from: parentId, to: e.id, type: 'contains' };
}

/**
 * Project ENTITIES are CamelCase (`A2aXpr`); `metadata.project` is the slug
 * (`a2a-xpr`). A lowercase compare silently missed 136 rows on the first
 * repair run and reported them as "project does not resolve" when the project
 * was right there. Fold both sides to alphanumerics.
 */
export const projectSlug = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');

/**
 * Which project owns this row, for anchoring purposes.
 *
 * `metadata.project` first, then `metadata.team`. The fallback is not a guess:
 * the two fields carry the same value space here — the viewer's Teams/Views
 * rail lists `Coding` and `UI` under PROJECTS, and the visibility predicate
 * already reads `metadata.team ?? 'coding'` for its Teams filter. Rows written
 * by the wave-analysis extraction set `team` and leave `project` null, which
 * is why 34 rows were reported as "project does not resolve" when the owner
 * was sitting in the next field.
 *
 * Returns null when neither is present — callers must report, never invent.
 */
export function resolveProjectKey(entity) {
  const m = entity?.metadata ?? {};
  return m.project ?? m.team ?? entity?.project ?? null;
}

/**
 * Could `candidate` be the entity a row means by `metadata.parentEntityName`?
 *
 * The field holds a NAME, and a Project can carry the name of something else
 * entirely: `KnowledgeManagement` and `SemanticAnalysis` were components of
 * coding, retired when the tree was rebuilt, and are now the Project entities of
 * two submodules. 105 coding rows still name the old components, and reading
 * those names as the Projects would hang them under another repo. So a Project
 * is a row's parent only when it is the row's own project (or the row names none).
 */
export function mayBeParent(candidate, row) {
  if (candidate.id === row.id) return false;
  if (classOf(candidate) !== 'Project') return true;
  const own = projectSlug(resolveProjectKey(row));
  return !own || own === projectSlug(candidate.name);
}

/** name -> the entities carrying it (names are not unique). */
export function indexByName(entities) {
  const byName = new Map();
  for (const e of entities) {
    if (!byName.has(e.name)) byName.set(e.name, []);
    byName.get(e.name).push(e);
  }
  return byName;
}

/** The entities a row's declared parent name can mean; [] when it declares none. */
export function declaredParents(row, byName) {
  const name = row.metadata?.parentEntityName;
  if (typeof name !== 'string' || !name) return [];
  return (byName.get(name) ?? []).filter((c) => mayBeParent(c, row));
}

/**
 * Audit the invariant over an already-fetched graph.
 *
 * Pure: no I/O, so the coordinator can feed it whatever it already has and the
 * CLI can feed it a fresh read, and both get the same verdict.
 *
 * @returns {{total:number, unanchored:number, orphans:number, stranded:number,
 *            byClass:Record<string,number>, rows:Array<object>}}
 *   `orphans` are degree-0; `stranded` carry only non-structural edges. The two
 *   are disjoint and sum to `unanchored`.
 */
export function auditStructuralAnchors(entities, relations) {
  // Anchors are DIRECTIONAL: what counts is something CONTAINING this row, not
  // merely touching it.
  //
  // This counted both directions at first, and that was wrong in a way that
  // hid the bug it was written to catch. A SubComponent that `contains` two
  // Details, but that nothing contains, scored as anchored — while being
  // exactly the dead end that strands its own subtree: hide it, and its
  // children have no ladder up because their parent has no parent. Three
  // stranded nodes in the rendered view traced to precisely that
  // (FileWatchManager, SpecstoryIntegration) while the guard read 0
  // violations.
  //
  // `anyDegree` stays undirected — for the orphan/stranded split it genuinely
  // does not matter which way an edge points.
  const structuralInbound = new Map();
  const anyDegree = new Map();
  for (const r of relations) {
    const from = edgeFrom(r);
    const to = edgeTo(r);
    for (const v of [from, to]) {
      if (v === undefined || v === null) continue;
      anyDegree.set(v, (anyDegree.get(v) ?? 0) + 1);
    }
    // A self-edge would let a node anchor itself.
    const pair = parentPairOf(r);
    if (pair && pair.child != null && pair.child !== pair.parent) {
      structuralInbound.set(pair.child, (structuralInbound.get(pair.child) ?? 0) + 1);
    }
  }
  const structuralDegree = structuralInbound;

  const rows = [];
  const byClass = {};
  let orphans = 0;
  for (const e of entities) {
    const cls = classOf(e);
    if (!ANCHORED_CLASSES.has(cls)) continue;
    // `[Raw] …` rows are LLM-failure placeholders, not knowledge. The viewer's
    // visibility predicate drops them by name before any other rule, so they
    // can never be the floating dot this invariant exists to prevent. Holding
    // them to it would report a violation nobody can see and nobody should
    // fix by anchoring — the repair for a raw stub is deletion.
    if (typeof e.name === 'string' && e.name.startsWith('[Raw]')) continue;
    if ((structuralDegree.get(e.id) ?? 0) > 0) continue;
    const isOrphan = (anyDegree.get(e.id) ?? 0) === 0;
    if (isOrphan) orphans += 1;
    byClass[cls] = (byClass[cls] ?? 0) + 1;
    rows.push({ id: e.id, name: e.name, ontologyClass: cls, isOrphan, project: e.metadata?.project ?? e.project });
  }

  return {
    total: entities.length,
    unanchored: rows.length,
    orphans,
    stranded: rows.length - orphans,
    byClass,
    rows,
  };
}

/**
 * Classes that carry a hierarchy and therefore a parent. Deliberately NOT
 * `ANCHORED_CLASSES`: measured on the live store, Insight (0/912), Digest
 * (0/176) and OnlineDigest (0/8) carry no `parentEntityName` at all. The online
 * consolidator path has no hierarchy notion — it homes rows by an `about`
 * edge in their Project instead. Holding those ~1096 rows to a metadata invariant
 * they were never written to satisfy would report a permanent non-violation and
 * drown the real signal, which is the same reasoning that already exempts
 * Observation from ANCHORED_CLASSES.
 *
 * Project and System fall out by construction: they are the roots, they have no
 * parent, and they are not in this set.
 */
export const HIERARCHY_CLASSES = Object.freeze(
  new Set(['Component', 'SubComponent', 'Detail']),
);

/**
 * Audit the PARENT-METADATA invariant: does a hierarchy row declare a
 * `metadata.parentEntityName`, and does a node by that name exist?
 *
 * This is a DIFFERENT invariant from auditStructuralAnchors. That one asks
 * "does anything contain this row" (edges); this one asks "does it declare a
 * parent that exists" (metadata). A row can satisfy either and fail the other,
 * so the counts are reported separately and must never be summed into
 * `unanchored` — doing so would redefine what a healthy graph means.
 *
 * LIMIT, stated rather than implied: `parentEntityName` holds a NAME, not an
 * EntityId (canonical-mapper writes `raw.parentId`, a name, and
 * storeRelationship resolves endpoints by name too). Set membership therefore
 * answers exactly "does a node by that name exist" and nothing more. It cannot
 * catch "resolves to the wrong duplicate" — and names are not unique in this
 * graph, which is why the adapter carries oldest-wins disambiguation at all.
 */
export function auditParentMetadata(entities) {
  const byName = indexByName(entities);
  const rows = [];
  const byClass = {};
  let missingParent = 0;
  let danglingParent = 0;
  let checked = 0;
  for (const e of entities) {
    const cls = classOf(e);
    if (!HIERARCHY_CLASSES.has(cls)) continue;
    // Same rationale as the anchored audit: a raw stub's repair is deletion.
    if (typeof e.name === 'string' && e.name.startsWith('[Raw]')) continue;
    checked += 1;
    const parent = e.metadata?.parentEntityName;
    const hasParent = typeof parent === 'string' && parent.length > 0;
    let reason;
    if (!hasParent) {
      missingParent += 1;
      reason = 'missing';
    } else if (parent !== e.name && declaredParents(e, byName).length === 0) {
      danglingParent += 1;
      reason = 'dangling';
    } else {
      continue;
    }
    byClass[cls] = (byClass[cls] ?? 0) + 1;
    rows.push({
      id: e.id,
      name: e.name,
      ontologyClass: cls,
      parentEntityName: hasParent ? parent : null,
      reason,
    });
  }
  return { checked, missingParent, danglingParent, byClass, rows };
}

/**
 * Parent-EDGE invariant: a hierarchy row whose declared parent exists has a
 * structural edge FROM it (from any node of that name — names are not unique).
 *
 * The third question, between the other two: the metadata names a parent that
 * exists (auditParentMetadata passes) and the row has some structural edge
 * (auditStructuralAnchors passes), yet the viewer, which walks parent EDGES up
 * to a Project, draws it floating. 68 rows were like this on 2026-10-04 —
 * namesake mis-binding, re-parenting that kept the old edge, and wave 4
 * creating gate-rejected rows (semantic-analysis wave-controller, fixed). The
 * repair is scripts/anchor-unstructured-entities.mjs --apply.
 */
export function auditParentEdges(entities, relations) {
  const byName = indexByName(entities);
  const structuralFrom = new Map();
  for (const r of relations) {
    const pair = parentPairOf(r);
    if (!pair) continue;
    if (!structuralFrom.has(pair.child)) structuralFrom.set(pair.child, new Set());
    structuralFrom.get(pair.child).add(pair.parent);
  }
  const rows = [];
  const byClass = {};
  let checked = 0;
  for (const e of entities) {
    const cls = classOf(e);
    if (!HIERARCHY_CLASSES.has(cls)) continue;
    const parent = e.metadata?.parentEntityName;
    if (parent === e.name) continue;
    const parentIds = new Set(declaredParents(e, byName).map((p) => p.id));
    if (parentIds.size === 0) continue;
    checked += 1;
    const from = structuralFrom.get(e.id);
    if (from && [...from].some((id) => parentIds.has(id))) continue;
    byClass[cls] = (byClass[cls] ?? 0) + 1;
    rows.push({ id: e.id, name: e.name, ontologyClass: cls, parentEntityName: parent });
  }
  return { checked, unlinked: rows.length, byClass, rows };
}

/** All three audits over one complete graph. */
export function auditGraph(entities, relations) {
  return {
    ...auditStructuralAnchors(entities, relations),
    parents: auditParentMetadata(entities),
    parentEdges: auditParentEdges(entities, relations),
  };
}

/**
 * Ask obs-api for the audit of its graph. Throws on a non-OK response — callers
 * decide what an unreachable store means for their status.
 *
 * obs-api runs it (GET /api/v1/graph/anchor-audit) because it holds the graph. A
 * client would have to download all of it, about 200 MB since the store keeps the
 * full history. Asking for the first 10,000 rows, as this did, audits whichever
 * rows happen to be loaded first: 1 violation or 109, depending on the load order.
 */
export async function fetchAndAudit(obsApiUrl, { timeoutMs = 60_000 } = {}) {
  const url = '/api/v1/graph/anchor-audit';
  const r = await fetch(`${obsApiUrl}${url}`, { signal: AbortSignal.timeout(timeoutMs) });
  if (!r.ok) throw new Error(`GET ${url} -> ${r.status}`);
  return (await r.json()).data;
}
