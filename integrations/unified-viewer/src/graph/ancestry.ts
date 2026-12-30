// PATTERN SOURCE: D3GraphCanvas.tsx lines 62-126 (original location).
//
// 2026-06-13 (Phase 56-04): extracted from D3GraphCanvas.tsx so the
// timeline-strip can reuse the same ancestry-path computation when its
// onTickClick handler resolves a focal entity. Without this shared
// helper, the strip would either (a) duplicate the BFS code (drift risk
// the moment HIERARCHY_TYPES gets a new edge type) or (b) write
// `pathToSelected: new Set()` and break the central-trace render — the
// AC #2 partial-success regression the operator caught in the Phase 56
// visual smoke.
//
// Contract: ID-only walk over the hierarchy edge subset. Returns the
// edge set in both directions ("A||B" + "B||A" for cheap d3-link tests),
// the depth map (selected → 0, immediate parent → 1, …) and the chain
// length. When the selected node has no parent chain at all, we fall
// back to a 1-hop neighborhood walk so the visual trace still has
// SOMETHING to highlight (orphan Insight / Detail case).
//
// HIERARCHY_TYPES is exported for tests + the strip + the graph's
// inline reference at line 68 — we re-export it from the original
// inline location for source-grep compatibility.

import type { Relation } from './types'
import { PARENT_EDGE_TYPES, parentEdgeOf } from './relation-types'

export interface AncestryPathResult {
  /** Edge keys in both directions ("A||B" and "B||A") to match either-direction d3 links. */
  edges: Set<string>
  nodeDepths: Map<string, number>
  pathLength: number
}

/** The placing edges: `contains` (parent -> child) and `about` (artifact ->
 *  home). Their direction differs, so `computeAncestryPath` reads the pair
 *  through `parentEdgeOf` rather than assuming `from` is the parent. */
export const HIERARCHY_TYPES: ReadonlySet<string> = PARENT_EDGE_TYPES

/**
 * 2026-06-14 (WR-02 fix — 56.1-REVIEW): centralized set of entity NAMES that
 * should be treated as "noise ancestors" for the purposes of
 * `pickAllResolvable` LLS-suppression (Plan 06 Decision C).
 *
 * Why name-based (not id-based): names survive seed regenerations that
 * recompute hashes; ids do not. Name-based lookup is the operator's Q2
 * decision.
 *
 * Why centralized: this set is consumed by BOTH
 * `useNodeToBucketsIndex` (reverse pre-index) and
 * `LslTimelineStrip.onTickClick` (forward direction). Pre-WR-02-fix each
 * site duplicated the literal `'LiveLoggingSystem'` — meaning a future
 * ontology rename to e.g. `'Live Logging System'` or
 * `'LiveLoggingSystem (Component)'` would silently break suppression in
 * one or both sites without any compile-time signal.
 *
 * Maintenance contract: when adding/renaming a noise-ancestor entity in
 * the ontology, update this set. Both consumers import it — no other
 * code path is allowed to assemble its own noise-ancestor name list.
 *
 * Observability gate: callers should `Logger.warn` once per session when
 * the derived `noiseAncestors` Set comes out empty (the name lookup
 * matched nothing) — that's the canary for an ontology rename having
 * broken this constant. See `useNodeToBucketsIndex.ts` for the canonical
 * derivation pattern.
 */
export const NOISE_ANCESTOR_NAMES: ReadonlySet<string> = new Set([
  'LiveLoggingSystem',
])

/**
 * Classes whose nodes are an ancestor of nearly every artifact, and so say
 * nothing about which bucket an artifact belongs to. Under the relation
 * vocabulary every Observation/Digest/Insight is homed (`about`) in its
 * Project, which hangs off the System — the role the retired
 * `LiveLoggingSystem` hub played when every row was `capturedBy` it. By
 * class, not by name, so no rename can silently empty the set.
 */
export const NOISE_ANCESTOR_CLASSES: ReadonlySet<string> = new Set(['System', 'Project'])

/** Ids of the noise ancestors among `entities`: the named hubs plus the hub classes. */
export function noiseAncestorIds(
  entities: readonly { id: string; name?: string; ontologyClass?: string }[],
): Set<string> {
  const out = new Set<string>()
  for (const e of entities) {
    if ((e.name && NOISE_ANCESTOR_NAMES.has(e.name)) || (e.ontologyClass && NOISE_ANCESTOR_CLASSES.has(e.ontologyClass))) out.add(e.id)
  }
  return out
}

interface RelationIndex {
  /** child -> its parents, over the placing edges. */
  parents: Map<string, string[]>
  /** node -> the relations touching it, over all edges. */
  touching: Map<string, Relation[]>
}

// One index per relations array. The timeline resolves every observation of every
// session through computeAncestryPath; building the maps on each call walked all
// ~29,000 relations thousands of times and froze the page for seconds after the
// graph had loaded. Callers treat the array as immutable (it is a useMemo result).
const relationIndexes = new WeakMap<readonly Relation[], RelationIndex>()

function relationIndexOf(relations: readonly Relation[]): RelationIndex {
  const have = relationIndexes.get(relations)
  if (have) return have
  const parents = new Map<string, string[]>()
  const touching = new Map<string, Relation[]>()
  const push = <T>(map: Map<string, T[]>, key: string, value: T) => {
    const list = map.get(key)
    if (list) list.push(value)
    else map.set(key, [value])
  }
  for (const r of relations) {
    const pe = parentEdgeOf(r)
    if (pe) push(parents, pe.child, pe.parent)
    push(touching, r.from, r)
    if (r.to !== r.from) push(touching, r.to, r)
  }
  const index = { parents, touching }
  relationIndexes.set(relations, index)
  return index
}

/** ID-only ancestry walk (no name aliasing — IDs are canonical in km-core). */
export function computeAncestryPath(
  selectedId: string,
  relations: readonly Relation[],
): AncestryPathResult {
  const edges = new Set<string>()
  const nodeDepths = new Map<string, number>()
  const { parents: childToParents, touching } = relationIndexOf(relations)
  // 2026-06-13 (Phase 56.1 WR-02 fix — diamond/multi-parent hierarchies).
  //
  // The previous implementation used a `parentOf: Map<string, string>` plus
  // a linear walk along the first-parent chain only. That hid every
  // secondary-parent edge from `edges` and every secondary-parent ancestor
  // from `nodeDepths`. As a consequence, `resolveToVisibleAncestor` would
  // return `null` when the only visible ancestor of a diamond child was
  // reachable via the secondary parent edge. See:
  //   - .planning/phases/56.1-.../56.1-PATTERNS.md §2 (WR-02 fix code)
  //   - .planning/phases/56-.../56-REVIEW.md WR-02 (operator decision)
  //
  // The fix: record EVERY parent edge during the BFS, and depth-track every
  // BFS-visited node. `resolveToVisibleAncestor` reads `nodeDepths.keys()`
  // and so benefits transparently — no signature change, no callsite change.
  const visited = new Set<string>([selectedId])
  const queue: string[] = [selectedId]
  nodeDepths.set(selectedId, 0)
  while (queue.length) {
    const cur = queue.shift() as string
    const curDepth = nodeDepths.get(cur) as number
    const parents = childToParents.get(cur) ?? []
    for (const p of parents) {
      // Record EVERY parent edge — not just the first one per child.
      edges.add(`${p}||${cur}`)
      edges.add(`${cur}||${p}`)
      if (visited.has(p)) continue
      visited.add(p)
      nodeDepths.set(p, curDepth + 1)
      queue.push(p)
    }
  }
  let pathLength = Math.max(0, ...Array.from(nodeDepths.values()))
  // 2026-06-12: when the selected node has NO ancestor chain via the
  // HIERARCHY_TYPES (orphan Detail / floating Insight), fall back to a
  // 1-hop neighborhood so the user still sees connected nodes/edges
  // highlighted. Without this, history-sidebar selection on an orphan
  // node leaves the graph looking unchanged — the red ring is on a tiny
  // dot and every neighbor stays at full opacity (`pathLength === 0`
  // forced opacity=1 for the selected node and 0.12 for everyone else,
  // so no "trace" was visible). Walks BOTH directions across ALL
  // relation types — this is purely a visual aid, not semantic ancestry.
  if (pathLength === 0) {
    for (const r of touching.get(selectedId) ?? []) {
      if (r.from === selectedId) {
        edges.add(`${r.from}||${r.to}`)
        edges.add(`${r.to}||${r.from}`)
        if (!nodeDepths.has(r.to)) nodeDepths.set(r.to, 1)
      } else if (r.to === selectedId) {
        edges.add(`${r.from}||${r.to}`)
        edges.add(`${r.to}||${r.from}`)
        if (!nodeDepths.has(r.from)) nodeDepths.set(r.from, 1)
      }
    }
    if (nodeDepths.size > 1) pathLength = 1
  }
  return { edges, nodeDepths, pathLength }
}

// 2026-06-13 (Phase 56-04 round 4 — phantom-id resolution).
//
// The D3 graph in the Coding tab deliberately filters
// Observation/Digest/Detail-level entities out of the rendered set
// (D3GraphCanvas.tsx `visibleEntities` useMemo). The LSL timeline strip
// generates ticks whose `entityIds[]` are almost always Detail-level
// (per `scripts/observations-api-server.mjs` TYPE_RANK sort), so the
// strip's `onTickClick` would have written a `selectedNodeId` that does
// not match any rendered D3 node — a phantom id. The cascade then:
//
//   1. applySelectionStyling found no `.node` with `.id === phantom` →
//      no red ring rendered
//   2. The trace LINE between the phantom Detail and its visible
//      ancestor couldn't render because the Detail isn't a D3 node
//   3. The sidebar showed the phantom Detail's text — disagreeing with
//      the highlighted-via-pathToSelected node in the graph
//
// Operator decision (2026-06-13, post 4th smoke): resolve to the closest
// graph-visible ancestor in `onTickClick`. The bucket's entities[] is
// walked, and each entity's ancestry is walked, until a graph-visible
// entity is found. That ancestor's id becomes `selectedNodeId`. Sidebar
// shows the ancestor's text. Bucket's raw entities still feed
// `lslFilterEntityIds` for the LSL fade (a separate concern from the
// graph selection target).
//
// Locked in 56-PATTERNS.md contract #6. Predicate:
//   visibleIds.has(resolvedId) MUST be true for any non-null
//   selectedNodeId write originating outside D3GraphCanvas.

/**
 * Resolve an entity id to the closest graph-visible ancestor.
 *
 *  - If `entityId` is itself in `visibleIds`, return it unchanged.
 *  - Otherwise walk the hierarchy (parents-of-entityId, parents-of-parents,
 *    …) and return the FIRST ancestor encountered that is in `visibleIds`.
 *    "First" here means closest-to-the-entity — `computeAncestryPath`'s
 *    `nodeDepths` map iterates in BFS-insertion order, so the closer the
 *    ancestor sits to the original entity, the earlier it appears.
 *  - If no ancestor (and not the entity itself) is in `visibleIds`,
 *    return `null`.
 *
 * Uses `computeAncestryPath` for the walk so the predicate of "what
 * counts as an ancestor" stays identical to the trace-rendering code
 * (HIERARCHY_TYPES edge subset).
 */
export function resolveToVisibleAncestor(
  entityId: string,
  visibleIds: ReadonlySet<string>,
  relations: readonly Relation[],
): string | null {
  if (visibleIds.has(entityId)) return entityId
  const path = computeAncestryPath(entityId, relations)
  // `nodeDepths` is keyed by entity id. The selected entity is depth 0;
  // its immediate parent is depth 1; grandparent is depth 2; and so on.
  // BFS-insertion order keeps the iteration deepest-first-after-self,
  // so the first id we hit (after skipping the entity itself) that is
  // in the visible set is the closest visible ancestor.
  for (const ancestorId of path.nodeDepths.keys()) {
    if (ancestorId === entityId) continue
    if (visibleIds.has(ancestorId)) return ancestorId
  }
  return null
}

/**
 * Walk a bucket's `entityIds[]` and return the first id (or its closest
 * visible ancestor) that lands in the graph's visible set.
 *
 *  - For each id in `entityIds`, calls `resolveToVisibleAncestor`.
 *  - Returns the FIRST non-null resolution.
 *  - Returns `null` when no id in the bucket has any visible ancestor —
 *    the sidebar-only mode the timeline strip uses to render the bucket
 *    selection without a graph target.
 */
export function pickFirstResolvable(
  entityIds: readonly string[],
  visibleIds: ReadonlySet<string>,
  relations: readonly Relation[],
): string | null {
  for (const id of entityIds) {
    const resolved = resolveToVisibleAncestor(id, visibleIds, relations)
    if (resolved !== null) return resolved
  }
  return null
}

/**
 * Walk a bucket's `entityIds[]` and return the SET of resolved ids
 * (each id resolved to its closest graph-visible ancestor).
 *
 *  - Mirrors `pickFirstResolvable` — same predicate, same ancestry walk —
 *    but accumulates ALL resolutions instead of stopping at the first.
 *  - Returns an EMPTY Set when no id in the bucket has any visible
 *    ancestor (the sidebar-only / halo-empty mode the timeline strip uses
 *    to render the bucket selection without a graph target).
 *  - Dedup-safe: a Set is the right return type so duplicate resolutions
 *    (two raw entity ids that resolve to the same ancestor) collapse.
 *  - Order-independent in the membership sense: the returned Set's membership
 *    is identical for any permutation of `entityIds`.
 *
 * 2026-06-14 (Plan 06 gap-closure — operator feedback "Decision C"):
 * `noiseAncestors` is an OPTIONAL caller-supplied Set of ids that should
 * be SUPPRESSED from the result iff the unsuppressed result would have
 * size ≥ 2 (i.e. there's at least one other ancestor to fall back on).
 * This handled the `LiveLoggingSystem` case where every Observation/Digest
 * resolved to LLS via the retired producer edge's 1-hop fallback — LLS
 * appeared in 65%+ of buckets as a halo member that was noise relative to the
 * real semantic ancestor. Since the 2026-12-22 relation vocabulary an
 * artifact walks UP its `about` home instead, and LLS is retired; the
 * mechanism stays for any future hub. Suppression preserves LLS-only buckets as-is so
 * those ticks still produce a visible focal (option iii from the design
 * discussion: "suppress only when there's something better"). When
 * suppression fires, callers can Logger.warn the dropped ids for
 * observability — the helper itself stays Logger-agnostic since it lives
 * below the panel/Logger layer.
 *
 * Used by:
 *   - `LslTimelineStrip.onTickClick` (Plan 05 forward direction — D-2):
 *     writes the `selectedNodeIds` halo for the clicked bucket.
 *   - `useNodeToBucketsIndex` (Plan 05 reverse direction — D-3): pre-builds
 *     the reverse `nodeId -> Set<bucketKey>` map so node clicks reverse-look
 *     up touching buckets in O(1).
 *
 * Locked under PATTERNS contract #7 (pre-index integrity) — the only legal
 * non-test callsites are the two listed above. An on-demand call from
 * inside another click handler is a smell (acceptance-grep gate in
 * 56.1-PATTERNS.md §3).
 */
export function pickAllResolvable(
  entityIds: readonly string[],
  visibleIds: ReadonlySet<string>,
  relations: readonly Relation[],
  noiseAncestors?: ReadonlySet<string>,
): Set<string> {
  const out = new Set<string>()
  for (const id of entityIds) {
    const resolved = resolveToVisibleAncestor(id, visibleIds, relations)
    if (resolved !== null) out.add(resolved)
  }
  // LLS-suppression (operator feedback 2026-06-14 — Q1/Q3 from gap-closure
  // discussion). Only suppress when there's at least one OTHER ancestor —
  // otherwise the bucket would resolve to an empty Set and the tick would
  // produce no graph focal at all, which loses observability into the
  // 49+ LLS-only buckets in the seed (option iii preserved). Q3 carry-over:
  // applied here so BOTH forward (strip) and reverse (useNodeToBucketsIndex)
  // directions stay consistent — graph-click on LLS still lights up its
  // 48 touching buckets because we never suppress in the size===1 case.
  //
  // 2026-06-14 (WR-01 fix — 56.1-REVIEW): precompute-then-delete pattern.
  // The original loop deleted from `out` mid-iteration over `noiseAncestors`
  // and re-checked `out.size >= 2` per element. For single-noise (LLS) this
  // collapses to "delete iff at least one other ancestor exists" — correct.
  // For multi-noise it became iteration-order-dependent: deleting the first
  // noise dropped `out.size` to N-1, the next delete dropped it to N-2, and
  // so on — whichever noise id was processed LAST could survive (or be
  // dropped) based purely on Set iteration order. The semantic intent is
  // "drop every noise ancestor PROVIDED at least one non-noise survives" —
  // a single batch decision, not a per-element one. Compute candidates first,
  // commit only if leaving >=1 non-noise survivor.
  if (noiseAncestors !== undefined && noiseAncestors.size > 0 && out.size >= 2) {
    const noiseInOut: string[] = []
    for (const id of out) {
      if (noiseAncestors.has(id)) noiseInOut.push(id)
    }
    const survivors = out.size - noiseInOut.length
    if (survivors >= 1) {
      for (const id of noiseInOut) out.delete(id)
    }
    // else: every ancestor IS noise — preserve as-is per option iii so the
    // bucket still has a focal to render (LLS-only buckets stay LLS-only).
  }
  return out
}
