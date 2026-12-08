// VOKB documentation map: the documentation pages as a tree, plus how far
// every other node is from the nearest page.
//
// The tree comes from each page's `metadata.confluencePath` ("A > B > C", the
// page's ANCESTORS, not the page itself). A path segment naming another
// documentation page links to that page; a segment naming a page that is not
// in the graph (a space home, a section page) becomes a synthetic section node
// so the pages still hang together. Pages without a path hang only from the
// pages whose paths name them.
//
// Two modes:
//   dim  — every visible node stays; the tree and section nodes are added and
//          the canvas fades nodes by their distance to the nearest page.
//   only — the pages, the tree and the pages' direct neighbours, joined only by
//          the edges that touch a page.

import type { Entity, Relation } from '../types'
import { DOC_SECTION_CLASS } from './encoding'
import { entityDomain } from './visibility'

export { DOC_SECTION_CLASS }

export type DocsMapMode = 'dim' | 'only'

/** Relation type of the synthetic parent → child tree edges. */
export const DOC_TREE_EDGE = 'DOC_TREE'

const SECTION_PREFIX = 'docsec:'

export function isDocSectionId(id: string): boolean {
  return id.startsWith(SECTION_PREFIX)
}

/** A DocumentSource whose ingest classified it as documentation. */
export function isDocumentationPage(e: Entity): boolean {
  return e.ontologyClass === 'DocumentSource'
    && (e.metadata as { docKind?: unknown } | undefined)?.docKind === 'documentation'
}

/** Ancestor titles from `metadata.confluencePath`, root first; [] without a path. */
export function docPath(e: Entity): string[] {
  const p = (e.metadata as { confluencePath?: unknown } | undefined)?.confluencePath
  if (typeof p !== 'string') return []
  return p.split(' > ').map((s) => s.trim()).filter((s) => s.length > 0)
}

export interface DocTree {
  /** Synthetic nodes for ancestors that are not documentation pages in the graph. */
  sections: Entity[]
  /** Parent → child edges, typed DOC_TREE, without duplicates. */
  edges: Relation[]
}

export function buildDocTree(entities: readonly Entity[]): DocTree {
  const docs = entities.filter(isDocumentationPage)
  const byName = new Map<string, Entity[]>()
  for (const d of docs) {
    const list = byName.get(d.name)
    if (list) list.push(d)
    else byName.set(d.name, [d])
  }

  const sectionDomains = new Map<string, Set<string>>()
  const sectionNames = new Map<string, string>()
  const resolve = (segment: string, prefix: readonly string[]): string => {
    const candidates = byName.get(segment)
    if (candidates && candidates.length > 0) {
      if (candidates.length === 1) return candidates[0].id
      const want = prefix.join(' > ')
      return (candidates.find((c) => docPath(c).join(' > ') === want) ?? candidates[0]).id
    }
    const id = SECTION_PREFIX + [...prefix, segment].join(' > ')
    sectionNames.set(id, segment)
    return id
  }

  const edges: Relation[] = []
  const seen = new Set<string>()
  for (const d of docs) {
    const segs = docPath(d)
    const chain = segs.map((s, i) => resolve(s, segs.slice(0, i)))
    chain.push(d.id)
    const domain = entityDomain(d)
    for (const id of chain) {
      if (!isDocSectionId(id)) continue
      const set = sectionDomains.get(id) ?? new Set<string>()
      set.add(domain)
      sectionDomains.set(id, set)
    }
    for (let i = 1; i < chain.length; i++) {
      const from = chain[i - 1]
      const to = chain[i]
      if (from === to) continue
      const key = `${from}\u0000${to}`
      if (seen.has(key)) continue
      seen.add(key)
      edges.push({ from, to, type: DOC_TREE_EDGE })
    }
  }

  const sections: Entity[] = [...sectionNames].map(([id, name]) => {
    const domains = sectionDomains.get(id) ?? new Set<string>()
    return {
      id,
      name,
      entityType: DOC_SECTION_CLASS,
      ontologyClass: DOC_SECTION_CLASS,
      layer: 'evidence',
      // One domain if every page under it shares it, else general.
      metadata: { domain: domains.size === 1 ? [...domains][0] : 'general' },
    }
  })
  return { sections, edges }
}

/** Link distance from each node to the nearest documentation page (pages = 0). */
export function docHops(docIds: ReadonlySet<string>, relations: readonly Relation[]): Map<string, number> {
  const adj = new Map<string, string[]>()
  const add = (a: string, b: string) => {
    const l = adj.get(a)
    if (l) l.push(b)
    else adj.set(a, [b])
  }
  for (const r of relations) {
    add(r.from, r.to)
    add(r.to, r.from)
  }
  const hops = new Map<string, number>()
  let frontier: string[] = []
  for (const id of docIds) {
    hops.set(id, 0)
    frontier.push(id)
  }
  while (frontier.length > 0) {
    const next: string[] = []
    for (const u of frontier) {
      const h = hops.get(u)! + 1
      for (const v of adj.get(u) ?? []) {
        if (hops.has(v)) continue
        hops.set(v, h)
        next.push(v)
      }
    }
    frontier = next
  }
  return hops
}

export interface DocsMapView {
  entities: Entity[]
  relations: Relation[]
  docIds: Set<string>
  sectionIds: Set<string>
  /** Distance to the nearest page over the graph's own edges (not the tree). */
  hops: Map<string, number>
}

/** The documentation map over an already filtered graph. */
export function applyDocsMap(
  graph: { entities: readonly Entity[]; relations: readonly Relation[] },
  mode: DocsMapMode,
): DocsMapView {
  const docIds = new Set(graph.entities.filter(isDocumentationPage).map((e) => e.id))
  const hops = docHops(docIds, graph.relations)
  const tree = buildDocTree(graph.entities)
  const sectionIds = new Set(tree.sections.map((s) => s.id))

  let entities: Entity[]
  let relations: Relation[]
  if (mode === 'only') {
    const keep = (id: string) => (hops.get(id) ?? Infinity) <= 1
    entities = graph.entities.filter((e) => keep(e.id))
    relations = graph.relations.filter((r) =>
      keep(r.from) && keep(r.to) && (docIds.has(r.from) || docIds.has(r.to)))
  } else {
    entities = [...graph.entities]
    relations = [...graph.relations]
  }
  return {
    entities: [...entities, ...tree.sections],
    relations: [...relations, ...tree.edges],
    docIds,
    sectionIds,
    hops,
  }
}

/** Node opacity in the map: pages and sections lit, the rest by distance. */
export function docsMapOpacity(id: string, view: Pick<DocsMapView, 'docIds' | 'sectionIds' | 'hops'>): number {
  if (view.docIds.has(id) || view.sectionIds.has(id)) return 1
  switch (view.hops.get(id)) {
    case 1: return 0.6
    case 2: return 0.3
    default: return 0.12
  }
}

/** An edge the map draws on top: a tree edge or an edge touching a page. */
export function isDocsMapEdge(from: string, to: string, type: string, docIds: ReadonlySet<string>): boolean {
  return type === DOC_TREE_EDGE || docIds.has(from) || docIds.has(to)
}
