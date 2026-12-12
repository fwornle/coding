import { describe, expect, test } from 'vitest'
import {
  asSourceAuthority, edgeStyle, isBackboneEdge, nodeFill, nodeLabel, nodeSize,
  nodeStroke, nodeStrokeDasharray, nodeStrokeWidth,
} from './encoding'
import { isOkbEntityVisible, okbVisibleGraph, searchMatches } from './visibility'
import type { Entity } from '../types'

const NO_FILTERS = {
  selectedLayers: [], selectedDomains: [], selectedOntologyClasses: [],
  showMergedOnly: false, hideDocNodes: false,
}
const ent = (id: string, over: Partial<Entity> = {}): Entity => ({
  id, name: id, ontologyClass: 'Job', layer: 'evidence', metadata: { domain: 'raas' }, ...over,
})

describe('VOKB encoding (values from OKM GraphVisualization.tsx)', () => {
  test('fill: the layer, for every knowledge class (decisions, risks, action items included)', () => {
    expect(nodeFill('evidence', 'Job')).toBe('#3b82f6')
    expect(nodeFill('evidence', 'Incident')).toBe('#93c5fd')
    expect(nodeFill('pattern', 'Job')).toBe('#f59e0b')
    expect(nodeFill('pattern', 'RootCause')).toBe('#fdba74')
    // Green would make them look like documentation pages, next to an amber Pattern filter.
    expect(nodeFill('pattern', 'Decision')).toBe('#f59e0b')
    expect(nodeFill('pattern', 'Risk')).toBe('#f59e0b')
    expect(nodeFill('evidence', 'ActionItem')).toBe('#3b82f6')
  })
  test('a source page is green only when its ingest classified it as documentation', () => {
    expect(nodeFill('evidence', 'DocumentSource', 'documentation')).toBe('#047857')
    expect(nodeStroke('evidence', 'DocumentSource', 'official_doc', 'documentation')).toBe('#6ee7b7')
    for (const kind of [undefined, 'release', 'status']) {
      expect(nodeFill('evidence', 'DocumentSource', kind)).toBe('#64748b')
      expect(nodeStroke('evidence', 'DocumentSource', 'official_doc', kind)).toBe('#94a3b8')
    }
    // Green means a documentation page, nothing else.
    expect(nodeFill('pattern', 'Requirement')).not.toBe('#047857')
  })
  test('stroke: source authority, then layer', () => {
    expect(nodeStroke('pattern', 'Decision', 'official_doc')).toBe('#10b981')
    expect(nodeStroke('pattern', 'Decision', 'automated_rca')).toBe('#d97706')
    expect(nodeStroke('evidence', 'Job', 'official_doc')).toBe('#10b981')
    expect(nodeStroke('evidence', 'Job', 'team_knowledge')).toBe('#14b8a6')
    expect(nodeStroke('evidence', 'Job', 'user_input')).toBe('#a78bfa')
    expect(nodeStroke('evidence', 'Job', 'automated_rca')).toBe('#2563eb')
    expect(nodeStroke('pattern', 'Symptom')).toBe('#fb923c')
    expect(nodeStrokeWidth('official_doc')).toBe(3)
    expect(nodeStrokeWidth(undefined)).toBe(2)
    expect(nodeStrokeDasharray('user_input')).toBe('4,2')
  })
  test('size, label, source authority, edge style, backbone', () => {
    expect(nodeSize(0)).toBe(8)
    expect(nodeSize(3)).toBe(14)
    expect(nodeSize(50)).toBe(20)
    expect(nodeLabel('a'.repeat(25))).toBe('a'.repeat(25))
    expect(nodeLabel('a'.repeat(26))).toBe('a'.repeat(24) + '…')
    expect(asSourceAuthority('official_doc')).toBe('official_doc')
    expect(asSourceAuthority('nope')).toBeUndefined()
    expect(edgeStyle('CAUSED_BY').color).toBe('#ef4444')
    expect(edgeStyle('UNKNOWN_TYPE')).toEqual(edgeStyle('RELATES_TO'))
    expect(isBackboneEdge('evidence:a', 'pattern:b')).toBe(true)
    expect(isBackboneEdge('a-uuid', 'b-uuid')).toBe(false)
  })
})

describe('VOKB filter pipeline (graphHelpers.ts)', () => {
  test('empty selections mean all; class filter passes unclassified entities', () => {
    expect(isOkbEntityVisible(ent('a'), NO_FILTERS)).toBe(true)
    expect(isOkbEntityVisible(ent('a'), { ...NO_FILTERS, selectedLayers: ['pattern'] })).toBe(false)
    expect(isOkbEntityVisible(ent('a'), { ...NO_FILTERS, selectedDomains: ['kpifw'] })).toBe(false)
    expect(isOkbEntityVisible(ent('a', { metadata: {} }), { ...NO_FILTERS, selectedDomains: ['general'] })).toBe(true)
    expect(isOkbEntityVisible(ent('a', { ontologyClass: '' }), { ...NO_FILTERS, selectedOntologyClasses: ['X'] })).toBe(true)
    // Hide Documentation hides the source pages only, not the knowledge taken from them.
    expect(isOkbEntityVisible(ent('a', { ontologyClass: 'DocumentSource' }), { ...NO_FILTERS, hideDocNodes: true })).toBe(false)
    expect(isOkbEntityVisible(ent('a', { ontologyClass: 'Risk' }), { ...NO_FILTERS, hideDocNodes: true })).toBe(true)
  })
  test('merged only: 2+ segments, 2+ occurrences or a confirmation', () => {
    const f = { ...NO_FILTERS, showMergedOnly: true }
    expect(isOkbEntityVisible(ent('a'), f)).toBe(false)
    expect(isOkbEntityVisible(ent('a', { metadata: { descriptionSegments: [1, 2] } }), f)).toBe(true)
    expect(isOkbEntityVisible(ent('a', { metadata: { occurrences: [1, 2] } }), f)).toBe(true)
    expect(isOkbEntityVisible(ent('a', { metadata: { provenance: { confirmationCount: 1 } } }), f)).toBe(true)
  })
  test('orphans left by the filter are dropped, unless no edge survives', () => {
    const es = [ent('a'), ent('b'), ent('c'), ent('d', { layer: 'pattern' })]
    const rs = [{ from: 'a', to: 'b', type: 'USES' }, { from: 'c', to: 'd', type: 'USES' }]
    const g = okbVisibleGraph(es, rs, { ...NO_FILTERS, selectedLayers: ['evidence'] })
    expect(g.entities.map((e) => e.id)).toEqual(['a', 'b'])
    expect(g.relations).toHaveLength(1)
    const none = okbVisibleGraph([ent('x')], [], NO_FILTERS)
    expect(none.entities.map((e) => e.id)).toEqual(['x'])
  })
  test('focus class: its nodes, their direct neighbours and only the edges touching it', () => {
    const es = [
      ent('i1', { ontologyClass: 'Incident' }), ent('i2', { ontologyClass: 'Incident' }),
      ent('rc', { ontologyClass: 'RootCause' }), ent('doc', { ontologyClass: 'DocumentSource' }),
      ent('far', { ontologyClass: 'Component' }),
    ]
    const rs = [
      { from: 'i1', to: 'rc', type: 'HAS_ROOT_CAUSE' },
      { from: 'rc', to: 'far', type: 'LOCATED_IN' }, // two hops away: excluded
      { from: 'doc', to: 'rc', type: 'DESCRIBES' },
    ]
    const g = okbVisibleGraph(es, rs, { ...NO_FILTERS, focusClass: 'Incident' })
    expect(g.entities.map((e) => e.id).sort()).toEqual(['i1', 'i2', 'rc'])
    expect(g.relations).toEqual([{ from: 'i1', to: 'rc', type: 'HAS_ROOT_CAUSE' }])
    // the other filters still apply to the neighbours
    const hidden = okbVisibleGraph(es, [...rs, { from: 'i2', to: 'doc', type: 'DOCUMENTED_IN' }], { ...NO_FILTERS, focusClass: 'Incident', hideDocNodes: true })
    expect(hidden.entities.map((e) => e.id)).not.toContain('doc')
  })
  test('search needs 2+ characters and matches name, description, type, class', () => {
    const es = [ent('a', { name: 'Argo step', description: 'pod OOM' }), ent('b', { name: 'other' })]
    expect(searchMatches(es, 'o').size).toBe(0)
    expect([...searchMatches(es, 'oom')]).toEqual(['a'])
    expect([...searchMatches(es, 'job')].sort()).toEqual(['a', 'b'])
  })
})
