import { describe, expect, test } from 'vitest'
import {
  applyDocsMap, buildDocTree, docHops, docPath, docProducts, docsMapOpacity, DOC_SECTION_CLASS,
  DOC_TREE_EDGE, highlightProduct, isDocSectionId, isDocsMapEdge, isDocumentationPage,
} from './docsMap'
import { nodeFill, nodeStroke } from './encoding'
import type { Entity, Relation } from '../types'

const doc = (id: string, name: string, path: string | undefined, domain = 'raas', docKind = 'documentation'): Entity => ({
  id, name, ontologyClass: 'DocumentSource', layer: 'evidence',
  metadata: { domain, docKind, ...(path === undefined ? {} : { confluencePath: path }) },
})
const ent = (id: string, domain = 'raas'): Entity => ({
  id, name: id, ontologyClass: 'Component', layer: 'evidence', metadata: { domain },
})
const rel = (from: string, to: string, type = 'DOCUMENTED_IN'): Relation => ({ from, to, type })

const HOME = 'Home > WS 5 > RPR'

describe('documentation pages and paths', () => {
  test('only DocumentSource classified as documentation counts', () => {
    expect(isDocumentationPage(doc('a', 'A', undefined))).toBe(true)
    expect(isDocumentationPage(doc('a', 'A', undefined, 'raas', 'other'))).toBe(false)
    expect(isDocumentationPage(ent('c'))).toBe(false)
  })
  test('path segments are trimmed ancestors, root first', () => {
    expect(docPath(doc('a', 'A', ' Home >  WS 5 > RPR '))).toEqual(['Home', 'WS 5', 'RPR'])
    expect(docPath(doc('a', 'A', ''))).toEqual([])
    expect(docPath(doc('a', 'A', undefined))).toEqual([])
  })
})

describe('buildDocTree', () => {
  const raas = doc('raas', 'RaaS', '')
  const user = doc('user', 'User Documentation (RaaS)', `${HOME} > RaaS`)
  const api = doc('api', 'RaaS API', `${HOME} > RaaS > User Documentation (RaaS)`)
  const kpi = doc('kpi', 'KPI-FW', `${HOME}`, 'kpifw')

  test('a segment naming a page links to it; others become shared sections', () => {
    const { sections, edges } = buildDocTree([raas, user, api, kpi, ent('x')])
    const pairs = edges.map((e) => `${e.from} -> ${e.to}`)
    expect(pairs).toContain('user -> api')
    expect(pairs).toContain('raas -> user')
    // Home, WS 5 and RPR are not pages: one section each, shared by every page under them.
    expect(sections.map((s) => s.name).sort()).toEqual(['Home', 'RPR', 'WS 5'])
    const rpr = sections.find((s) => s.name === 'RPR')!
    expect(isDocSectionId(rpr.id)).toBe(true)
    expect(rpr.ontologyClass).toBe(DOC_SECTION_CLASS)
    expect(pairs).toContain(`${rpr.id} -> raas`)
    expect(pairs).toContain(`${rpr.id} -> kpi`)
    expect(edges.every((e) => e.type === DOC_TREE_EDGE)).toBe(true)
  })
  test('edges are not duplicated when several pages share an ancestor chain', () => {
    const { edges } = buildDocTree([raas, user, api, doc('faq', 'FAQ', `${HOME} > RaaS > User Documentation (RaaS)`)])
    const keys = edges.map((e) => `${e.from}|${e.to}`)
    expect(new Set(keys).size).toBe(keys.length)
  })
  test('a section takes its pages\' domain when they agree, else general', () => {
    const { sections } = buildDocTree([raas, user, api, kpi])
    expect(sections.find((s) => s.name === 'RPR')!.metadata!.domain).toBe('general')
    const only = buildDocTree([user, api]).sections
    expect(only.find((s) => s.name === 'RPR')!.metadata!.domain).toBe('raas')
  })
  test('same-named sections under different parents stay apart', () => {
    const a = doc('a', 'A', 'Space 1 > User Documentation')
    const b = doc('b', 'B', 'Space 2 > User Documentation', 'kpifw')
    const ids = buildDocTree([a, b]).sections.filter((s) => s.name === 'User Documentation').map((s) => s.id)
    expect(new Set(ids).size).toBe(2)
  })
  test('non-documentation sources do not enter the tree', () => {
    const repo = doc('repo', 'Repo', `${HOME}`, 'raas', 'other')
    expect(buildDocTree([repo])).toEqual({ sections: [], edges: [] })
  })
})

describe('docHops', () => {
  test('breadth-first distance over undirected edges, pages at 0', () => {
    const hops = docHops(new Set(['d']), [rel('a', 'd'), rel('b', 'a', 'USES'), rel('c', 'b', 'USES')])
    expect(Object.fromEntries(hops)).toEqual({ d: 0, a: 1, b: 2, c: 3 })
    expect(hops.has('unlinked')).toBe(false)
  })
})

describe('applyDocsMap', () => {
  const d1 = doc('d1', 'Page', `${HOME}`)
  const graph = {
    entities: [d1, ent('a'), ent('b'), ent('c')],
    relations: [rel('a', 'd1'), rel('b', 'a', 'USES'), rel('a', 'c', 'USES'), rel('c', 'd1')],
  }

  test('dim keeps every node and edge and adds the tree', () => {
    const v = applyDocsMap(graph, 'dim')
    expect(v.entities.map((e) => e.id)).toEqual(expect.arrayContaining(['d1', 'a', 'b', 'c']))
    expect(v.relations.length).toBe(graph.relations.length + 3) // Home > WS 5 > RPR > d1
    expect(v.sectionIds.size).toBe(3)
    expect(v.hops.get('b')).toBe(2)
  })
  test('docs-only keeps pages, sections and direct neighbours, joined by page edges only', () => {
    const v = applyDocsMap(graph, 'only')
    const ids = v.entities.map((e) => e.id)
    expect(ids).toEqual(expect.arrayContaining(['d1', 'a', 'c']))
    expect(ids).not.toContain('b')
    // a—c are both neighbours, but their own edge does not touch a page.
    expect(v.relations.some((r) => r.from === 'a' && r.to === 'c')).toBe(false)
    expect(v.relations.filter((r) => r.type === 'DOCUMENTED_IN').length).toBe(2)
  })
  test('opacity: pages and sections lit, the rest fading by distance', () => {
    const v = applyDocsMap(graph, 'dim')
    const section = [...v.sectionIds][0]
    expect(docsMapOpacity('d1', v)).toBe(1)
    expect(docsMapOpacity(section, v)).toBe(1)
    expect(docsMapOpacity('a', v)).toBe(0.6)
    expect(docsMapOpacity('b', v)).toBe(0.3)
    expect(docsMapOpacity('nowhere', v)).toBe(0.12)
  })
  test('map edges: the tree and edges touching a page', () => {
    const docs = new Set(['d1'])
    expect(isDocsMapEdge('x', 'y', DOC_TREE_EDGE, docs)).toBe(true)
    expect(isDocsMapEdge('a', 'd1', 'DOCUMENTED_IN', docs)).toBe(true)
    expect(isDocsMapEdge('a', 'b', 'USES', docs)).toBe(false)
  })
})

describe('products', () => {
  // r1, r2: RaaS pages under one RaaS section; k1: a KPI-FW page under a
  // section shared with nothing else. x (RaaS component) hangs off r1, y off k1,
  // z two links from r1.
  const r1 = doc('r1', 'R1', 'Home > RaaS')
  const r2 = doc('r2', 'R2', 'Home > RaaS')
  const k1 = doc('k1', 'K1', 'Home > KPI', 'kpifw')
  const g = {
    entities: [r1, r2, k1, ent('x'), ent('y', 'kpifw'), ent('z')],
    relations: [rel('x', 'r1'), rel('y', 'k1'), rel('z', 'x')],
  }

  test('pages and sections carry their product; a shared root is general', () => {
    const v = applyDocsMap(g, 'dim')
    expect(v.productOf.get('r1')).toBe('raas')
    expect(v.productOf.get('k1')).toBe('kpifw')
    expect(v.productOf.get('docsec:Home > RaaS')).toBe('raas')
    expect(v.productOf.get('docsec:Home')).toBe('general')
    expect(v.productOf.has('x')).toBe(false)
  })

  test('products with documentation, in display order', () => {
    expect(docProducts([k1, r1, ent('x', 'rdq')])).toEqual(['raas', 'kpifw'])
  })

  test('highlighting a product lights its documentation and fades the others', () => {
    const v = highlightProduct(applyDocsMap(g, 'dim'), 'kpifw', g.relations)
    expect(docsMapOpacity('k1', v)).toBe(1)
    expect(docsMapOpacity('docsec:Home > KPI', v)).toBe(1)
    expect(docsMapOpacity('r1', v)).toBe(0.15)
    expect(docsMapOpacity('docsec:Home > RaaS', v)).toBe(0.15)
    // distance now counts from KPI-FW pages only
    expect(docsMapOpacity('y', v)).toBe(0.6)
    expect(docsMapOpacity('x', v)).toBe(0.08)
    // back to all products
    const all = highlightProduct(v, null, g.relations)
    expect(docsMapOpacity('r1', all)).toBe(1)
    expect(docsMapOpacity('x', all)).toBe(0.6)
    expect(docsMapOpacity('z', all)).toBe(0.3)
  })
})

describe('section encoding', () => {
  test('sections are dark with a bright outline', () => {
    expect(nodeFill('evidence', DOC_SECTION_CLASS)).toBe('#022c22')
    expect(nodeStroke('evidence', DOC_SECTION_CLASS)).toBe('#34d399')
  })
})
