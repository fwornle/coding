// Ontology-driven grouping and aggregation for VOKB.
//
// The OKB ontology (v3) puts every class under one of seven upper categories
// (System, Workflow, Execution, Data, Failure, Knowledge, Organization). The
// server publishes that hierarchy at GET /api/okm/ontology; this module turns
// it into
//   - the class filter's groups (one per category, in display order), and
//   - the two aggregate detail levels of the graph:
//       summary  — one node per category,
//       overview — one node per ontology class,
//     with edges summed between groups. "full" is the entity graph itself.
// Aggregation runs on the entities that pass the rail's filters
// (isOkbEntityVisible), so all three levels show the same subset of the graph.

import type { Entity, Relation } from '../types'
import { entityDomain, isOkbEntityVisible, type OkbFilters } from './visibility'

export type VokbLevel = 'summary' | 'overview' | 'full'

export interface OntologyClassInfo {
  name: string
  extends: string | null
  category: string | null
  isCategory: boolean
  domain: string | null
  defaultLayer?: string | null
  description: string
}

export interface OntologyHierarchy {
  categories: string[]
  classes: OntologyClassInfo[]
  domains: string[]
}

/** Classes that no category claims (e.g. an entity still on a retired class). */
export const OTHER_GROUP = 'Other'

export interface ClassGroup {
  category: string
  classes: Array<{ name: string; domain: string | null }>
}

/** Category → class groups for the filter, display order, only classes that exist in the data. */
export function groupClassesByCategory(h: OntologyHierarchy | undefined, available: readonly string[]): ClassGroup[] {
  const info = new Map((h?.classes ?? []).map((c) => [c.name, c]))
  const groups = new Map<string, ClassGroup>()
  for (const cat of h?.categories ?? []) groups.set(cat, { category: cat, classes: [] })
  for (const name of [...available].sort((a, b) => a.localeCompare(b))) {
    const c = info.get(name)
    if (c?.isCategory) continue
    const cat = c?.category && groups.has(c.category) ? c.category : OTHER_GROUP
    if (!groups.has(cat)) groups.set(cat, { category: cat, classes: [] })
    groups.get(cat)!.classes.push({ name, domain: c?.domain ?? null })
  }
  return [...groups.values()].filter((g) => g.classes.length > 0)
}

export interface AggregateNode {
  id: string
  label: string
  /** Visible entities in the group. */
  count: number
  /** Edges between two entities of the same group. */
  internal: number
  /** Category the node belongs to (itself at summary level). */
  category: string
  /** Owning ontology domain of a class (overview level only). */
  domain: string | null
  /** Classes behind a category node (summary level only). */
  classes: string[]
}

export interface AggregateLink {
  source: string
  target: string
  count: number
  /** Most frequent relation types, most frequent first (≤ 3). */
  topTypes: Array<{ type: string; count: number }>
}

export interface AggregateGraph {
  nodes: AggregateNode[]
  links: AggregateLink[]
}

/**
 * Collapse the visible entity graph into categories (summary) or classes
 * (overview). Links are undirected and keyed by the sorted pair, so A→B and
 * B→A add up into one link.
 */
export function aggregateGraph(
  entities: readonly Entity[],
  relations: readonly Relation[],
  filters: OkbFilters,
  level: Exclude<VokbLevel, 'full'>,
  h: OntologyHierarchy | undefined,
): AggregateGraph {
  const info = new Map((h?.classes ?? []).map((c) => [c.name, c]))
  const groupOf = new Map<string, string>()
  const nodes = new Map<string, AggregateNode>()
  for (const e of entities) {
    if (!isOkbEntityVisible(e, filters)) continue
    const cls = e.ontologyClass || e.entityType || OTHER_GROUP
    const category = info.get(cls)?.category ?? OTHER_GROUP
    const key = level === 'summary' ? category : cls
    groupOf.set(e.id, key)
    let n = nodes.get(key)
    if (!n) {
      n = {
        id: key, label: key, count: 0, internal: 0, category,
        domain: level === 'overview' ? (info.get(cls)?.domain ?? entityDomain(e)) : null,
        classes: [],
      }
      nodes.set(key, n)
    }
    n.count += 1
    if (level === 'summary' && !n.classes.includes(cls)) n.classes.push(cls)
  }
  const links = new Map<string, { a: string; b: string; count: number; types: Map<string, number> }>()
  for (const r of relations) {
    const a = groupOf.get(r.from)
    const b = groupOf.get(r.to)
    if (!a || !b) continue
    if (a === b) {
      nodes.get(a)!.internal += 1
      continue
    }
    const [x, y] = a < b ? [a, b] : [b, a]
    const k = `${x}\u0000${y}`
    let l = links.get(k)
    if (!l) {
      l = { a: x, b: y, count: 0, types: new Map() }
      links.set(k, l)
    }
    l.count += 1
    const t = r.type || 'RELATED_TO'
    l.types.set(t, (l.types.get(t) ?? 0) + 1)
  }
  for (const n of nodes.values()) n.classes.sort()
  return {
    nodes: [...nodes.values()].sort((p, q) => q.count - p.count || p.id.localeCompare(q.id)),
    links: [...links.values()]
      .map((l) => ({
        source: l.a,
        target: l.b,
        count: l.count,
        topTypes: [...l.types.entries()]
          .sort((p, q) => q[1] - p[1] || p[0].localeCompare(q[0]))
          .slice(0, 3)
          .map(([type, count]) => ({ type, count })),
      }))
      .sort((p, q) => q.count - p.count),
  }
}

/** Stable colour per upper category (reads on light and dark backgrounds). */
export const CATEGORY_COLORS: Readonly<Record<string, string>> = {
  System: '#3b82f6',       // blue-500
  Workflow: '#8b5cf6',     // violet-500
  Execution: '#06b6d4',    // cyan-500
  Data: '#f59e0b',         // amber-500
  Failure: '#ef4444',      // red-500
  Knowledge: '#047857',    // emerald-700 — the documentation colour
  Organization: '#ec4899', // pink-500
  [OTHER_GROUP]: '#6b7280', // gray-500
}

export function categoryColor(category: string): string {
  return CATEGORY_COLORS[category] ?? CATEGORY_COLORS[OTHER_GROUP]
}
