// VOKB's filter pipeline (OKM viewer/src/utils/graphHelpers.ts) over the
// unified Entity/Relation shapes: filter entities, keep edges between visible
// entities, then drop nodes the filters left without any edge. Search does NOT
// hide nodes on the VOKB canvas — it fades the non-matches (see searchMatches).

import type { Entity, Relation } from '../types'
import { DOCUMENT_SOURCE_CLASS } from './encoding'
import { openCorrectionOf } from './openCorrections'

export interface OkbFilters {
  selectedLayers: readonly string[]
  selectedDomains: readonly string[]
  selectedOntologyClasses: readonly string[]
  showMergedOnly: boolean
  /** Hide the source pages (DocumentSource); knowledge taken from them stays */
  hideDocNodes: boolean
  /** Hide entities flagged as open corrections (see ./openCorrections) */
  hideOpenCorrections?: boolean
  /**
   * Focus on one ontology class: its entities plus every visible entity linked
   * to one of them, and only the edges that touch the class (the drill-down
   * from the overview map). Unset/null = no focus.
   */
  focusClass?: string | null
}

export function entityDomain(e: Entity): string {
  const d = (e.metadata as { domain?: unknown } | undefined)?.domain
  return typeof d === 'string' && d.length > 0 ? d : 'general'
}

export function entityLayer(e: Entity): string {
  return e.layer || 'evidence'
}

function isMerged(e: Entity): boolean {
  const m = (e.metadata ?? {}) as {
    descriptionSegments?: unknown
    occurrences?: unknown
    provenance?: { confirmationCount?: number }
  }
  const segs = Array.isArray(m.descriptionSegments) && m.descriptionSegments.length > 1
  const occ = Array.isArray(m.occurrences) && m.occurrences.length > 1
  const confirmed = (m.provenance?.confirmationCount ?? 0) > 0
  return segs || occ || confirmed
}

/**
 * Entity filter. Empty selections mean "all". An entity without an ontology
 * class passes the class filter. `selectedDomains: ['__none__']` (the store's
 * "none" sentinel) matches nothing.
 */
export function isOkbEntityVisible(e: Entity, f: OkbFilters): boolean {
  if (f.selectedLayers.length > 0 && !f.selectedLayers.includes(entityLayer(e))) return false
  if (f.selectedDomains.length > 0 && !f.selectedDomains.includes(entityDomain(e))) return false
  if (
    f.selectedOntologyClasses.length > 0
    && e.ontologyClass
    && !f.selectedOntologyClasses.includes(e.ontologyClass)
  ) return false
  if (f.showMergedOnly && !isMerged(e)) return false
  if (f.hideDocNodes && e.ontologyClass === DOCUMENT_SOURCE_CLASS) return false
  if (f.hideOpenCorrections && openCorrectionOf(e)) return false
  return true
}

/** Filtered entities and edges, orphans removed (unless no edge survives at all). */
export function okbVisibleGraph(
  entities: readonly Entity[],
  relations: readonly Relation[],
  f: OkbFilters,
): { entities: Entity[]; relations: Relation[] } {
  let visible = entities.filter((e) => isOkbEntityVisible(e, f))
  let ids = new Set(visible.map((e) => e.id))
  let edges = relations.filter((r) => ids.has(r.from) && ids.has(r.to))
  if (f.focusClass) {
    const core = new Set(visible.filter((e) => e.ontologyClass === f.focusClass).map((e) => e.id))
    edges = edges.filter((r) => core.has(r.from) || core.has(r.to))
    const keep = new Set(core)
    for (const r of edges) {
      keep.add(r.from)
      keep.add(r.to)
    }
    visible = visible.filter((e) => keep.has(e.id))
    ids = keep
    // Isolated members of the focused class stay visible.
    return { entities: visible, relations: edges }
  }
  if (edges.length === 0) return { entities: visible, relations: edges }
  const connected = new Set<string>()
  for (const r of edges) {
    connected.add(r.from)
    connected.add(r.to)
  }
  return { entities: visible.filter((e) => connected.has(e.id)), relations: edges }
}

/** Ids matching a search of 2+ characters (name, description, entityType, class). */
export function searchMatches(entities: readonly Entity[], term: string): Set<string> {
  const t = term.trim().toLowerCase()
  if (t.length < 2) return new Set()
  const out = new Set<string>()
  for (const e of entities) {
    if (
      e.name.toLowerCase().includes(t)
      || (e.description ?? '').toLowerCase().includes(t)
      || (e.entityType ?? '').toLowerCase().includes(t)
      || (e.ontologyClass ?? '').toLowerCase().includes(t)
    ) out.add(e.id)
  }
  return out
}
