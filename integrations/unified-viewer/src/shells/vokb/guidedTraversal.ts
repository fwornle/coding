// Ported verbatim from OKM viewer/src/utils/guidedTraversal.ts (types from ./model).
/**
 * Guided Traversal — Reading Sequence Computation
 *
 * Computes a tour through the **direct neighbors** of the selected entity —
 * excluding CORRELATED_WITH edges (statistical noise, not navigational).
 * The sequence starts with the seed node and then visits each direct neighbor
 * ordered by edge-type priority (causal first).
 *
 * Two priority strategies based on the starting entity's ontology class:
 *   1. Incident/operational (default): causal > resolution > structural > operational > data-flow.
 *   2. Documentation/business: structural > resolution > causal > operational > data-flow.
 */

import type { ViewerEntity, ViewerEdge } from './model';

// --- Edge priority tiers (lower = visit sooner) ---

const CAUSAL_EDGES = new Set([
  'CAUSED_BY', 'CAUSED', 'HAS_ROOT_CAUSE', 'HAS_SYMPTOM', 'INDICATES',
]);

const RESOLUTION_EDGES = new Set([
  'RESOLVES', 'MITIGATES', 'APPLIED_TO', 'APPLIES_TO', 'MATCHES',
]);

const STRUCTURAL_EDGES = new Set([
  'DERIVED_FROM', 'PART_OF', 'CONTAINS', 'HAS_TYPE', 'HAS_VERSION',
]);

const OPERATIONAL_EDGES = new Set([
  'OBSERVED_IN', 'LOCATED_IN', 'DEPLOYED_ON', 'RUNS_ON', 'RUNS_IN', 'MANAGED_BY',
]);

const DATA_FLOW_EDGES = new Set([
  'READS', 'PROCESSES', 'CONSUMED_BY', 'STORED_IN', 'USES',
]);

const BUSINESS_CLASSES = new Set([
  'Decision', 'Requirement', 'Risk', 'ActionItem', 'DocumentSource',
]);

/** Assign a priority tier to an edge type (lower = higher priority). */
function edgePriority(edgeType: string, isDocMode: boolean): number {
  if (isDocMode) {
    if (STRUCTURAL_EDGES.has(edgeType)) return 0;
    if (RESOLUTION_EDGES.has(edgeType)) return 1;
    if (CAUSAL_EDGES.has(edgeType)) return 2;
    if (OPERATIONAL_EDGES.has(edgeType)) return 3;
    if (DATA_FLOW_EDGES.has(edgeType)) return 4;
    if (edgeType === 'CORRELATED_WITH') return 6;
    return 5;
  }
  if (CAUSAL_EDGES.has(edgeType)) return 0;
  if (RESOLUTION_EDGES.has(edgeType)) return 1;
  if (STRUCTURAL_EDGES.has(edgeType)) return 2;
  if (OPERATIONAL_EDGES.has(edgeType)) return 3;
  if (DATA_FLOW_EDGES.has(edgeType)) return 4;
  if (edgeType === 'CORRELATED_WITH') return 6;
  return 5;
}

export interface GuidedSequence {
  /** Ordered list of entity keys to visit (starts with the seed node). */
  nodeKeys: string[];
  /** Human-readable label for each step (entity name). */
  labels: string[];
  /** The edge type connecting each neighbor to the seed (index 0 is empty for seed). */
  edgeTypes: string[];
}

/**
 * Compute a guided tour through the direct neighbors of a starting entity.
 *
 * The result is [seed, ...directNeighbors] where neighbors are sorted by
 * edge-type priority.  This matches exactly what the user sees in the
 * Relationships section of the detail panel — no multi-hop surprises.
 *
 * @param startKey  Key of the entity where the user is currently focused.
 * @param entities  All visible entities.
 * @param edges     All visible edges.
 */
export function computeGuidedSequence(
  startKey: string,
  entities: ViewerEntity[],
  edges: ViewerEdge[],
): GuidedSequence {
  const entityMap = new Map<string, ViewerEntity>();
  for (const e of entities) entityMap.set(e.key, e);

  const startEntity = entityMap.get(startKey);
  if (!startEntity) return { nodeKeys: [], labels: [], edgeTypes: [] };

  const isDocMode = !!(startEntity.ontologyClass && BUSINESS_CLASSES.has(startEntity.ontologyClass));

  // Collect direct neighbors with their best (lowest) edge priority.
  // A neighbor may be connected via multiple edge types — keep the
  // highest-priority (lowest number) one for ordering, but deduplicate
  // the neighbor itself.
  const neighborBest = new Map<string, { priority: number; edgeType: string }>();

  for (const edge of edges) {
    // Skip correlation edges — they are statistical co-occurrence, not meaningful
    // navigational relationships.  Including them inflates the tour from ~14 to 180+.
    if (edge.type === 'CORRELATED_WITH') continue;

    let neighborKey: string | null = null;
    if (edge.source === startKey && entityMap.has(edge.target)) {
      neighborKey = edge.target;
    } else if (edge.target === startKey && entityMap.has(edge.source)) {
      neighborKey = edge.source;
    }
    if (!neighborKey) continue;

    const prio = edgePriority(edge.type, isDocMode);
    const existing = neighborBest.get(neighborKey);
    if (!existing || prio < existing.priority) {
      neighborBest.set(neighborKey, { priority: prio, edgeType: edge.type });
    }
  }

  // Sort neighbors by priority (lower = visit first), then alphabetically by name for stability
  const sorted = [...neighborBest.entries()].sort((a, b) => {
    const prioDiff = a[1].priority - b[1].priority;
    if (prioDiff !== 0) return prioDiff;
    const nameA = entityMap.get(a[0])?.name ?? a[0];
    const nameB = entityMap.get(b[0])?.name ?? b[0];
    return nameA.localeCompare(nameB);
  });

  const nodeKeys = [startKey, ...sorted.map(([k]) => k)];
  const labels = nodeKeys.map((key) => entityMap.get(key)?.name ?? key);
  const edgeTypes = ['', ...sorted.map(([, v]) => v.edgeType)];

  return { nodeKeys, labels, edgeTypes };
}

/**
 * Get the subset of upcoming node keys for visual hinting.
 * Returns the next N nodes after the current position (not including current).
 */
export function getUpcomingKeys(
  sequence: Pick<GuidedSequence, 'nodeKeys'>,
  currentIndex: number,
  count = 3,
): string[] {
  if (sequence.nodeKeys.length === 0) return [];
  const start = currentIndex + 1;
  return sequence.nodeKeys.slice(start, start + count);
}

/**
 * Compute the set of direct neighbor keys for a given entity.
 * Used by the pre-tour preview animation to know which nodes to cycle through.
 */
export function getDirectNeighborKeys(
  entityKey: string,
  entities: ViewerEntity[],
  edges: ViewerEdge[],
): string[] {
  const entitySet = new Set(entities.map((e) => e.key));
  const neighbors = new Set<string>();
  for (const edge of edges) {
    if (edge.type === 'CORRELATED_WITH') continue;
    if (edge.source === entityKey && entitySet.has(edge.target)) {
      neighbors.add(edge.target);
    } else if (edge.target === entityKey && entitySet.has(edge.source)) {
      neighbors.add(edge.source);
    }
  }
  return [...neighbors];
}
