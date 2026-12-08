// VOKB node and edge encoding, ported verbatim from the original VOKB
// (OKM viewer/src/components/KnowledgeGraph/GraphVisualization.tsx):
//   shape  = domain          (circle = raas, diamond = kpifw, triangle = rdq, square = general)
//   fill   = layer × class   (blue evidence / amber pattern, lighter tints for
//                             failure-model classes, emerald for business classes)
//   stroke = source authority (non-business entities)
//   size   = 8 + min(2 × connections, 12)
// Every colour and number below is VOKB's; change them there first.

import * as d3 from 'd3'

export type SourceAuthority = 'official_doc' | 'team_knowledge' | 'automated_rca' | 'user_input'

const SOURCE_AUTHORITIES: ReadonlySet<string> = new Set([
  'official_doc', 'team_knowledge', 'automated_rca', 'user_input',
])

export function asSourceAuthority(v: unknown): SourceAuthority | undefined {
  return typeof v === 'string' && SOURCE_AUTHORITIES.has(v) ? (v as SourceAuthority) : undefined
}

export function nodeShapePath(domain: string, size: number): string {
  switch (domain) {
    case 'raas': return d3.symbol().type(d3.symbolCircle).size(size * size * Math.PI)() || ''
    case 'kpifw': return d3.symbol().type(d3.symbolDiamond).size(size * size * 2)() || ''
    case 'rdq': return d3.symbol().type(d3.symbolTriangle).size(size * size * 1.8)() || ''
    default: return d3.symbol().type(d3.symbolSquare).size(size * size * 2)() || ''
  }
}

/** Failure-model classes get lighter tints within their layer. */
export const FAILURE_MODEL_CLASSES: ReadonlySet<string> = new Set([
  'FailurePattern', 'Incident', 'Resolution', 'RootCause', 'Symptom',
])

/**
 * Business (documentation-sourced) classes get a DEEP green fill with a light
 * outline, so they read as their own family next to blue/amber operational
 * nodes and the mid-greens used elsewhere (Resolutions in Issue Triage,
 * official_doc strokes).
 */
export const BUSINESS_CLASSES: ReadonlySet<string> = new Set([
  'Decision', 'Requirement', 'Risk', 'ActionItem', 'DocumentSource',
])

/**
 * A source page is documentation only when its ingest classified it so
 * (`metadata.docKind === 'documentation'`), not merely because it came from
 * Confluence: release notes, status trackers or meeting outcomes are sources
 * too. Those get a neutral slate instead of the documentation green.
 */
export function isUnclassifiedSource(ontologyClass?: string, docKind?: string): boolean {
  return ontologyClass === 'DocumentSource' && docKind !== 'documentation'
}

const SOURCE_FILL = '#64748b' // slate-500
const SOURCE_STROKE = '#94a3b8' // slate-400

/**
 * Synthetic node of the documentation map (./docsMap.ts): an ancestor page in
 * a documentation page's Confluence path that is not itself in the graph.
 * Drawn dark with a bright dashed outline, so it reads as structure, not content.
 */
export const DOC_SECTION_CLASS = 'DocSection'
const SECTION_FILL = '#022c22' // emerald-950
const SECTION_STROKE = '#34d399' // emerald-400
/** Colour of the documentation map's tree edges. */
export const DOC_TREE_COLOR = '#34d399'

export function nodeFill(layer: string, ontologyClass?: string, docKind?: string): string {
  const isFailure = !!ontologyClass && FAILURE_MODEL_CLASSES.has(ontologyClass)
  if (ontologyClass === DOC_SECTION_CLASS) return SECTION_FILL
  if (isUnclassifiedSource(ontologyClass, docKind)) return SOURCE_FILL
  if (ontologyClass && BUSINESS_CLASSES.has(ontologyClass)) {
    switch (layer) {
      case 'evidence': return '#047857' // emerald-700
      case 'pattern': return '#065f46' // emerald-800
      default: return '#064e3b' // emerald-900
    }
  }
  switch (layer) {
    case 'evidence': return isFailure ? '#93c5fd' : '#3b82f6'
    case 'pattern': return isFailure ? '#fdba74' : '#f59e0b'
    default: return '#6b7280'
  }
}

export function nodeStroke(layer: string, ontologyClass?: string, sourceAuthority?: SourceAuthority, docKind?: string): string {
  if (ontologyClass === DOC_SECTION_CLASS) return SECTION_STROKE
  if (isUnclassifiedSource(ontologyClass, docKind)) return SOURCE_STROKE
  if (ontologyClass && BUSINESS_CLASSES.has(ontologyClass)) {
    switch (layer) {
      case 'evidence': return '#6ee7b7' // emerald-300
      case 'pattern': return '#a7f3d0' // emerald-200
      default: return '#a7f3d0'
    }
  }
  switch (sourceAuthority) {
    case 'official_doc': return '#10b981'
    case 'team_knowledge': return '#14b8a6'
    case 'user_input': return '#a78bfa'
  }
  const isFailure = !!ontologyClass && FAILURE_MODEL_CLASSES.has(ontologyClass)
  switch (layer) {
    case 'evidence': return isFailure ? '#60a5fa' : '#2563eb'
    case 'pattern': return isFailure ? '#fb923c' : '#d97706'
    default: return '#4b5563'
  }
}

export function nodeStrokeWidth(sourceAuthority?: SourceAuthority): number {
  switch (sourceAuthority) {
    case 'official_doc': return 3
    case 'team_knowledge': return 2.5
    case 'user_input': return 2.5
    default: return 2
  }
}

export function nodeStrokeDasharray(sourceAuthority?: SourceAuthority): string {
  return sourceAuthority === 'user_input' ? '4,2' : ''
}

export function nodeSize(connectionCount: number): number {
  return 8 + Math.min(connectionCount * 2, 12)
}

/** Labels are cut at 25 characters (24 + ellipsis). */
export function nodeLabel(name: string): string {
  return name.length > 25 ? name.slice(0, 24) + '…' : name
}

// Edge colours by relationship type — semantic groups:
//   structural gray, causal red/orange, operational blue, data-flow green,
//   resolution teal, association purple, RELATES_TO / unknown light gray.
export const OKB_EDGE_STYLES: Readonly<Record<string, { color: string; dasharray: string }>> = {
  DERIVED_FROM: { color: '#9ca3af', dasharray: '' },
  PART_OF: { color: '#6b7280', dasharray: '' },
  CONTAINS: { color: '#6b7280', dasharray: '' },
  HAS_TYPE: { color: '#9ca3af', dasharray: '3,3' },
  HAS_VERSION: { color: '#9ca3af', dasharray: '3,3' },
  CAUSED_BY: { color: '#ef4444', dasharray: '' },
  CAUSED: { color: '#dc2626', dasharray: '' },
  HAS_ROOT_CAUSE: { color: '#f97316', dasharray: '' },
  HAS_SYMPTOM: { color: '#fb923c', dasharray: '' },
  INDICATES: { color: '#ea580c', dasharray: '5,3' },
  OBSERVED_IN: { color: '#3b82f6', dasharray: '' },
  LOCATED_IN: { color: '#2563eb', dasharray: '' },
  DEPLOYED_ON: { color: '#60a5fa', dasharray: '' },
  RUNS_ON: { color: '#60a5fa', dasharray: '' },
  RUNS_IN: { color: '#60a5fa', dasharray: '' },
  MANAGED_BY: { color: '#93c5fd', dasharray: '5,3' },
  READS: { color: '#22c55e', dasharray: '' },
  PROCESSES: { color: '#16a34a', dasharray: '' },
  CONSUMED_BY: { color: '#4ade80', dasharray: '' },
  STORED_IN: { color: '#86efac', dasharray: '' },
  USES: { color: '#22c55e', dasharray: '5,3' },
  RESOLVES: { color: '#14b8a6', dasharray: '' },
  MITIGATES: { color: '#2dd4bf', dasharray: '' },
  APPLIED_TO: { color: '#5eead4', dasharray: '' },
  APPLIES_TO: { color: '#5eead4', dasharray: '' },
  MATCHES: { color: '#0d9488', dasharray: '5,3' },
  CORRELATED_WITH: { color: '#a855f7', dasharray: '5,5' },
  DEPENDS_ON: { color: '#8b5cf6', dasharray: '' },
  AFFECTS: { color: '#c084fc', dasharray: '' },
  RELATES_TO: { color: '#d1d5db', dasharray: '' },
}

export function edgeStyle(type: string): { color: string; dasharray: string } {
  return OKB_EDGE_STYLES[type] || OKB_EDGE_STYLES.RELATES_TO
}

/**
 * VOKB's "backbone" edges cross the evidence/pattern boundary, detected from
 * a layer prefix on the node KEY ("evidence:…" / "pattern:…"). OKM keys are
 * bare UUIDs, so in practice no edge is backbone and every edge follows the
 * "Show All Relations" toggle — kept as VOKB has it.
 */
export function isBackboneEdge(sourceKey: string, targetKey: string): boolean {
  const srcE = sourceKey.startsWith('evidence:')
  const srcP = sourceKey.startsWith('pattern:')
  const tgtE = targetKey.startsWith('evidence:')
  const tgtP = targetKey.startsWith('pattern:')
  return (srcE && tgtP) || (srcP && tgtE)
}
