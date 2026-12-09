import { describe, expect, test } from 'vitest'
import type { Entity, Relation } from '../types'
import type { OkbFilters } from './visibility'
import { aggregateGraph, groupClassesByCategory, ontologySections, OTHER_GROUP, type OntologyHierarchy } from './ontologyLevels'
import { lowerOntologyOf } from './OkbOntologyMap'

const H: OntologyHierarchy = {
  categories: ['System', 'Workflow', 'Execution', 'Data', 'Failure', 'Knowledge', 'Organization'],
  domains: ['business', 'kpifw', 'raas', 'rdq'],
  classes: [
    { name: 'System', extends: null, category: 'System', isCategory: true, domain: 'upper', description: '' },
    { name: 'Execution', extends: null, category: 'Execution', isCategory: true, domain: 'upper', description: '' },
    { name: 'Component', extends: 'System', category: 'System', isCategory: false, domain: 'upper', description: '' },
    { name: 'RPU', extends: 'Component', category: 'System', isCategory: false, domain: 'raas', description: '' },
    { name: 'Job', extends: 'Execution', category: 'Execution', isCategory: false, domain: 'upper', description: '' },
    { name: 'RaaSJob', extends: 'Job', category: 'Execution', isCategory: false, domain: 'raas', description: '' },
    { name: 'Incident', extends: 'Failure', category: 'Failure', isCategory: false, domain: 'upper', description: '' },
    { name: 'Decision', extends: 'Knowledge', category: 'Knowledge', isCategory: false, domain: 'business', description: '' },
  ],
}

const ALL: OkbFilters = { selectedLayers: [], selectedDomains: [], selectedOntologyClasses: [], showMergedOnly: false, hideDocNodes: false }

const ent = (id: string, ontologyClass: string, domain = 'raas'): Entity => ({ id, name: id, ontologyClass, metadata: { domain } })
const E: Entity[] = [
  ent('c1', 'Component'), ent('c2', 'Component'), ent('r1', 'RPU'),
  ent('j1', 'RaaSJob'), ent('j2', 'RaaSJob'), ent('i1', 'Incident'),
  ent('d1', 'Decision', 'general'), ent('x1', 'Service'), // Service: retired class, no category
]
const R: Relation[] = [
  { from: 'j1', to: 'r1', type: 'USES' },
  { from: 'j2', to: 'r1', type: 'USES' },
  { from: 'r1', to: 'j2', type: 'PRODUCES' }, // reverse direction sums into the same link
  { from: 'c1', to: 'c2', type: 'DEPENDS_ON' }, // same class → internal
  { from: 'i1', to: 'j1', type: 'AFFECTS' },
  { from: 'd1', to: 'c1', type: 'APPLIES_TO' },
]

describe('groupClassesByCategory', () => {
  test('groups available classes under their category in display order, skips category classes', () => {
    const g = groupClassesByCategory(H, ['RaaSJob', 'Component', 'RPU', 'Incident', 'System', 'Service'])
    expect(g.map((x) => x.category)).toEqual(['System', 'Execution', 'Failure', OTHER_GROUP])
    expect(g[0].classes.map((c) => c.name)).toEqual(['Component', 'RPU'])
    expect(g[0].classes[1].domain).toBe('raas')
    expect(g[3].classes.map((c) => c.name)).toEqual(['Service'])
  })

  test('without a hierarchy every class lands in Other', () => {
    expect(groupClassesByCategory(undefined, ['B', 'A'])).toEqual([
      { category: OTHER_GROUP, classes: [{ name: 'A', domain: null }, { name: 'B', domain: null }] },
    ])
  })
})

describe('ontologySections', () => {
  test('upper classes by category, lower classes by the ontology that defines them', () => {
    const s = ontologySections(H, ['RaaSJob', 'Component', 'RPU', 'Incident', 'Decision', 'Job', 'Service'])
    expect(s.upper.map((g) => [g.category, g.classes.map((c) => c.name)])).toEqual([
      ['System', ['Component']], ['Execution', ['Job']], ['Failure', ['Incident']], [OTHER_GROUP, ['Service']],
    ])
    expect(s.lower).toEqual([
      { ontology: 'raas', classes: [
        { name: 'RaaSJob', parent: 'Job', category: 'Execution' },
        { name: 'RPU', parent: 'Component', category: 'System' },
      ] },
      { ontology: 'business', classes: [{ name: 'Decision', parent: 'Knowledge', category: 'Knowledge' }] },
    ])
  })

  test('without a hierarchy there are no lower ontologies', () => {
    expect(ontologySections(undefined, ['A']).lower).toEqual([])
  })
})

describe('aggregateGraph', () => {
  test('summary: one node per category, internal edges counted, links undirected', () => {
    const g = aggregateGraph(E, R, ALL, 'summary', H)
    const byId = Object.fromEntries(g.nodes.map((n) => [n.id, n]))
    expect(byId.System).toMatchObject({ count: 3, classes: ['Component', 'RPU'] })
    expect(byId.Execution.count).toBe(2)
    expect(byId[OTHER_GROUP].count).toBe(1)
    // c1–c2 (Component) and nothing else inside System
    expect(byId.System.internal).toBe(1)
    const sysExec = g.links.find((l) => [l.source, l.target].sort().join() === 'Execution,System')
    expect(sysExec).toMatchObject({ count: 3 })
    expect(sysExec!.topTypes).toEqual([{ type: 'USES', count: 2 }, { type: 'PRODUCES', count: 1 }])
  })

  test('overview: one node per class with its domain', () => {
    const g = aggregateGraph(E, R, ALL, 'overview', H)
    const byId = Object.fromEntries(g.nodes.map((n) => [n.id, n]))
    expect(byId.RaaSJob).toMatchObject({ count: 2, category: 'Execution', domain: 'raas' })
    expect(byId.Component.internal).toBe(1)
    expect(g.links.find((l) => l.source === 'RPU' && l.target === 'RaaSJob')?.count).toBe(3)
    // domain = the class's ontology, not the node's product
    expect(byId.Decision.domain).toBe('business')
    expect(byId.Component.domain).toBe('upper')
    expect(byId.Service.domain).toBeNull()
    expect([byId.RPU, byId.Component, byId.Service].map(lowerOntologyOf)).toEqual(['raas', null, null])
  })

  test('respects the rail filters (hidden documentation drops Knowledge and its links)', () => {
    const g = aggregateGraph(E, R, { ...ALL, hideDocNodes: true }, 'summary', H)
    expect(g.nodes.map((n) => n.id)).not.toContain('Knowledge')
    expect(g.links.some((l) => l.source === 'Knowledge' || l.target === 'Knowledge')).toBe(false)
  })
})
