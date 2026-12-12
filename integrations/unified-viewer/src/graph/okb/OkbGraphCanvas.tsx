// VOKB's knowledge-graph canvas, ported from the original VOKB
// (OKM viewer/src/components/KnowledgeGraph/GraphVisualization.tsx) onto the
// shared D3 core (../d3-core.ts) and the unified store.
//
// What it keeps from VOKB, deliberately:
//   - encoding: domain → shape, layer × class → fill, source authority → ring,
//     size by connection count (./encoding.ts);
//   - plain force layout (link 150, charge −400, collide size+5) plus the
//     cluster-separation forces when clusters are loaded;
//   - filters re-run the layout (positions are cached so it does not explode),
//     orphans left by a filter are dropped, search fades instead of hiding;
//   - focus mode: on selection the node and its direct neighbours stay lit,
//     CORRELATED_WITH-only neighbours at 0.4, the rest at 0.15; the camera
//     fits the neighbourhood; with "Show All Relations" off, the selected
//     node's edges and their labels are injected as focus edges;
//   - cluster halos (schemeCategory10) when "Show Clusters" is on.
//   - the guided tour: the seed and its neighbours stay lit as a "starsign",
//     the current stop's other neighbours are half-lit at half size, the
//     next three stops pulse, and before a tour the neighbours flash in tour
//     order (state in shells/vokb/navigation).

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import * as d3 from 'd3'
import { useQuery } from '@tanstack/react-query'
import type { ApiClient, GraphCluster } from '@/api/ApiClient'
import type { System } from '@/config/system-endpoints'
import { useGraphData } from '@/graph/useGraphData'
import { useViewerStore } from '@/store/viewer-store'
import { Logger } from '@/lib/logging'
import { attachZoom, makeDrag, type SimNode } from '../d3-core'
import {
  asSourceAuthority,
  DOC_SECTION_CLASS,
  DOC_TREE_COLOR,
  edgeStyle,
  isBackboneEdge,
  nodeFill,
  nodeLabel,
  nodeShapePath,
  nodeSize,
  nodeStroke,
  nodeStrokeDasharray,
  nodeStrokeWidth,
  type SourceAuthority,
} from './encoding'
import { entityDomain, entityLayer, okbVisibleGraph, searchMatches } from './visibility'
import { correctionStatus, pageChangeDates, type CorrectionStatus } from './openCorrections'
import {
  applyDocsMap,
  DOC_TREE_EDGE,
  docsMapOpacity,
  isDocSectionId,
  highlightProduct,
  isDocsMapEdge,
  type DocsMapView,
} from './docsMap'
import { clusterCore, hullPath, keepOutForce } from './hull'
import { ontologyLabel, productColor, UPPER_ONTOLOGY, type OntologyHierarchy } from './ontologyLevels'
import { useVokbNavigation } from '@/shells/vokb/navigation'

interface OkbNode extends SimNode {
  name: string
  domain: string
  layer: string
  size: number
  entityType: string
  ontologyClass?: string
  sourceAuthority?: SourceAuthority
  /** What the source page is (DocumentSource only): 'documentation', 'release', ... */
  docKind?: string
  /** Open correction on this entity (./openCorrections), if any */
  correction?: CorrectionStatus
}

interface OkbLink extends d3.SimulationLinkDatum<OkbNode> {
  source: string | OkbNode
  target: string | OkbNode
  sourceKey: string
  targetKey: string
  type: string
  isBackbone: boolean
}

export const CLUSTERS_KEY = 'clusters'
// One shared empty list: `data ?? []` would be a new array per render and
// re-run the main render (a full relayout) on every unrelated re-render.
const NO_CLUSTERS: readonly GraphCluster[] = []

function linkEnd(d: OkbLink, which: 'source' | 'target'): string {
  const v = d[which]
  return typeof v === 'string' ? v : v.id
}

/**
 * Documentation-map edge opacity: the tree stays clearly visible, page links
 * are fainter (there are ~1200 of them), and with a selection only the edges
 * touching the selected node stand out.
 */
function docEdgeOpacity(d: OkbLink, activeKey: string | null, only: boolean, view: DocsMapView | null = null): number {
  const tree = d.type === DOC_TREE_EDGE
  if (activeKey) {
    const touches = linkEnd(d, 'source') === activeKey || linkEnd(d, 'target') === activeKey
    if (touches) return 0.9
    return tree ? 0.25 : 0.04
  }
  const base = tree ? 0.85 : only ? 0.4 : 0.18
  // A highlighted product: its edges keep their weight, the others' fade with
  // their brighter end.
  if (!view?.product) return base
  const a = docsMapOpacity(linkEnd(d, 'source'), view)
  const b = docsMapOpacity(linkEnd(d, 'target'), view)
  return base * Math.max(a, b)
}

/** Node opacity without selection or search: 1, or the map's distance fade. */
function baseNodeOpacity(id: string, view: DocsMapView | null): number {
  return view ? docsMapOpacity(id, view) : 1
}

function isDarkDom(): boolean {
  return typeof document !== 'undefined' && document.documentElement.classList.contains('dark')
}

export interface OkbGraphCanvasProps {
  apiClient: ApiClient
  system: System
  /** Category → class hierarchy (GET /api/okm/ontology): which ontology defines each class. */
  hierarchy?: OntologyHierarchy
}

export function OkbGraphCanvas({ apiClient, system, hierarchy }: OkbGraphCanvasProps) {
  const containerRef = useRef<HTMLDivElement | null>(null)
  const svgRef = useRef<SVGSVGElement | null>(null)
  const zoomBehaviorRef = useRef<d3.ZoomBehavior<SVGSVGElement, unknown> | null>(null)
  const fitToScreenRef = useRef<((force?: boolean) => void) | null>(null)
  const positionCacheRef = useRef<Map<string, { x: number; y: number }>>(new Map())
  const lastLayoutModeRef = useRef('')
  const linkGroupRef = useRef<d3.Selection<SVGGElement, unknown, null, undefined> | null>(null)
  const linksRef = useRef<OkbLink[]>([])
  const searchMatchRef = useRef<Set<string>>(new Set())
  // A selection made before the layout has positions (e.g. "View in Graph"
  // from triage) is replayed once the simulation reaches tick 120.
  const simulationReadyRef = useRef(false)
  const pendingFocusRef = useRef(false)
  const applyFocusRef = useRef<((opts?: { refit?: boolean }) => void) | null>(null)
  const [dims, setDims] = useState({ width: 0, height: 0 })

  const { entities, relations } = useGraphData(apiClient, system)
  const theme = useViewerStore((s) => s.theme)
  const focalNodeId = useViewerStore((s) => s.focalNodeId)
  const searchQuery = useViewerStore((s) => s.searchQuery)
  const selectedLayers = useViewerStore((s) => s.selectedLayers)
  const selectedDomains = useViewerStore((s) => s.selectedDomains)
  const selectedOntologyClasses = useViewerStore((s) => s.selectedOntologyClasses)
  const showMergedOnly = useViewerStore((s) => s.showMergedOnly)
  const hideDocNodes = useViewerStore((s) => s.hideDocNodes)
  const hideOpenCorrections = useViewerStore((s) => s.hideOpenCorrections)
  const docsMap = useViewerStore((s) => s.docsMap)
  const docsOnly = useViewerStore((s) => s.docsOnly)
  const docsProduct = useViewerStore((s) => s.docsProduct)
  const showLowerOntologies = useViewerStore((s) => s.showLowerOntologies)
  const focusClass = useViewerStore((s) => s.vokbFocusClass)
  // A focused drill-down (one class + its neighbours) always draws its relations:
  // without them the neighbourhood is just a cloud of unconnected dots.
  const showAllEdges = useViewerStore((s) => s.showEdges)
  const showEdges = showAllEdges || !!focusClass
  const showRelationLabels = useViewerStore((s) => s.showRelationLabels)
  const showClusters = useViewerStore((s) => s.showClusters)
  const guidedTourActive = useVokbNavigation((s) => s.guidedTourActive)
  const guidedSequence = useVokbNavigation((s) => s.guidedSequence)
  const guidedIndex = useVokbNavigation((s) => s.guidedIndex)
  const tourPreviewKey = useVokbNavigation((s) => s.tourPreviewKey)

  // VOKB loads clusters the first time the toggle goes on and keeps them;
  // a disabled query keeps its cached data, which is the same behaviour.
  const clustersQ = useQuery({
    queryKey: [CLUSTERS_KEY, system],
    queryFn: () => apiClient.listClusters(),
    enabled: showClusters,
    staleTime: 5 * 60_000,
  })
  const clusters: readonly GraphCluster[] = clustersQ.data ?? NO_CLUSTERS

  const filtered = useMemo(
    () => okbVisibleGraph(entities, relations, {
      selectedLayers, selectedDomains, selectedOntologyClasses, showMergedOnly,
      hideDocNodes: hideDocNodes && !docsMap,
      hideOpenCorrections,
      focusClass,
    }),
    [entities, relations, selectedLayers, selectedDomains, selectedOntologyClasses, showMergedOnly, hideDocNodes, hideOpenCorrections, docsMap, focusClass],
  )
  // Documentation map (./docsMap.ts): adds the docs tree and, in docs-only
  // mode, keeps just the pages and their direct neighbours.
  const docsView: DocsMapView | null = useMemo(
    () => (docsMap ? applyDocsMap(filtered, docsOnly ? 'only' : 'dim') : null),
    [filtered, docsMap, docsOnly],
  )
  const visible = docsView ?? filtered
  // The highlighted product only restyles (applyFocus); it never relays out.
  const litView: DocsMapView | null = useMemo(
    () => (docsView ? highlightProduct(docsView, docsProduct, filtered.relations) : null),
    [docsView, docsProduct, filtered],
  )
  const docsViewRef = useRef<DocsMapView | null>(null)
  docsViewRef.current = litView

  // Dimensions exactly as VOKB measures them: now, after 100 ms and after
  // 500 ms, and on window resize — each measurement a NEW object, so each one
  // re-runs the main render. That is not incidental: every re-run restarts the
  // layout from the cached positions at alpha 0.3, and those early low-energy
  // restarts are what keep VOKB's layout as compact as it is (measured on
  // :3002: three render passes ~0.5 s apart, final fit scale ≈ 0.14; a single
  // uninterrupted pass spreads 2.4× wider).
  useLayoutEffect(() => {
    const el = containerRef.current
    if (!el) return
    const update = () => {
      const { width, height } = el.getBoundingClientRect()
      if (width > 0 && height > 0) setDims({ width, height })
    }
    update()
    window.addEventListener('resize', update)
    const t1 = setTimeout(update, 100)
    const t2 = setTimeout(update, 500)
    return () => {
      window.removeEventListener('resize', update)
      clearTimeout(t1)
      clearTimeout(t2)
    }
  }, [])

  // Main render: rebuilds on data, filters, clusters, size and theme (as VOKB does).
  useEffect(() => {
    const svgEl = svgRef.current
    if (!svgEl || dims.width <= 0 || dims.height <= 0) return
    const { width, height } = dims
    const isDark = isDarkDom()

    const svg = d3.select(svgEl)
    svg.selectAll('*').remove()
    svg.attr('width', width).attr('height', height).attr('viewBox', `0 0 ${width} ${height}`)
    if (visible.entities.length === 0) return

    const hasSearch = searchQuery.trim().length >= 2
    searchMatchRef.current = searchMatches(visible.entities, searchQuery)
    const matches = searchMatchRef.current

    const degree = new Map<string, number>()
    for (const r of visible.relations) {
      degree.set(r.from, (degree.get(r.from) ?? 0) + 1)
      degree.set(r.to, (degree.get(r.to) ?? 0) + 1)
    }
    // Docs-only spreads the products far apart; starting the other layout from
    // those positions would leave it off-centre, so a docs-only toggle starts fresh.
    // Lower-ontology grouping (below) moves nodes just as far, so it counts too.
    const ontologyOfClass = new Map((hierarchy?.classes ?? []).map((c) => [c.name, c.domain]))
    const groupByOntology = showLowerOntologies && !docsMap && ontologyOfClass.size > 0
    const layoutMode = `${docsOnly}|${groupByOntology}`
    if (lastLayoutModeRef.current !== layoutMode) positionCacheRef.current = new Map()
    lastLayoutModeRef.current = layoutMode
    const changedAt = pageChangeDates(entities)
    const nodes: OkbNode[] = visible.entities.map((e) => {
      const cached = positionCacheRef.current.get(e.id)
      return {
        id: e.id,
        name: e.name,
        domain: entityDomain(e),
        layer: entityLayer(e),
        size: nodeSize(degree.get(e.id) ?? 0),
        entityType: e.entityType ?? 'unknown',
        ontologyClass: e.ontologyClass,
        sourceAuthority: asSourceAuthority((e.metadata as { sourceAuthority?: unknown } | undefined)?.sourceAuthority),
        docKind: (e.metadata as { docKind?: unknown } | undefined)?.docKind as string | undefined,
        correction: correctionStatus(e, changedAt),
        x: cached?.x,
        y: cached?.y,
        fx: null,
        fy: null,
      }
    })
    const hasCachedPositions = nodes.some((n) => n.x !== undefined)
    const links: OkbLink[] = visible.relations.map((r) => ({
      source: r.from,
      target: r.to,
      sourceKey: r.from,
      targetKey: r.to,
      type: r.type ?? 'RELATES_TO',
      isBackbone: isBackboneEdge(r.from, r.to),
    }))
    linksRef.current = links

    const g = svg.append('g')
    zoomBehaviorRef.current = attachZoom(svg, g, width, height)
    svg.on('click', () => {
      useViewerStore.getState().clearSelection()
    })

    const clusterGroup = g.append('g').attr('class', 'cluster-halos')
    const productHullGroup = g.append('g').attr('class', 'doc-product-hulls').attr('data-testid', 'okb-doc-product-hulls')
    const ontologyHullGroup = g.append('g').attr('class', 'ontology-hulls').attr('data-testid', 'okb-ontology-hulls')
    const linkGroup = g.append('g').attr('class', 'edges')
    linkGroupRef.current = linkGroup
    const nodeGroup = g.append('g').attr('class', 'nodes')

    // Documentation map: in dim mode the tree edges barely pull, so the pages
    // stay where the normal layout puts them (that placement is the point); in
    // docs-only mode they pull the pages into a backbone the neighbours hang off.
    // Lower Ontologies (forces below): which lower ontology a node's class belongs to.
    const lowerOfNode = (n: Pick<OkbNode, 'ontologyClass'>): string | null => {
      if (!groupByOntology || !n.ontologyClass) return null
      const o = ontologyOfClass.get(n.ontologyClass)
      return o && o !== UPPER_ONTOLOGY ? o : null
    }
    const classOf = new Map(nodes.map((n) => [n.id, n.ontologyClass]))
    const lowerOfId = (id: string) => lowerOfNode({ ontologyClass: classOf.get(id) })
    // A link leaving a lower-ontology cluster pulls weakly, so the clusters can separate.
    const crossesOntology = (d: OkbLink) => {
      if (!groupByOntology) return false
      const a = lowerOfId(d.sourceKey)
      const b = lowerOfId(d.targetKey)
      return (!!a || !!b) && a !== b
    }
    const crossProduct = (d: OkbLink) => {
      const a = docsView?.productOf.get(d.sourceKey)
      const b = docsView?.productOf.get(d.targetKey)
      return !!a && !!b && a !== b
    }
    const linkForce = d3.forceLink<OkbNode, OkbLink>(links).id((d) => d.id)
    const defaultStrength = linkForce.strength()
    linkForce
      .distance((d) => (d.type === DOC_TREE_EDGE ? (docsOnly ? 70 : 150) : 150))
      .strength((d, i, all) => (d.type === DOC_TREE_EDGE
        // A tree edge between two products (a shared root section) stays loose
        // so it does not drag the product clusters together.
        ? (docsOnly ? (crossProduct(d) ? 0.02 : 0.9) : 0.03)
        : (defaultStrength as (l: OkbLink, i: number, links: OkbLink[]) => number)(d, i, all) * (crossesOntology(d) ? 0.15 : 1)))
    const simulation = d3.forceSimulation<OkbNode>(nodes)
      .force('link', linkForce)
      .force('charge', d3.forceManyBody<OkbNode>().strength(-400))
      .force('center', d3.forceCenter<OkbNode>(width / 2, height / 2))
      .force('collide', d3.forceCollide<OkbNode>().radius((d) => d.size + 5))
    if (hasCachedPositions) simulation.alpha(0.3).alphaDecay(0.03)

    // Docs only: each product's pages and sections gather around their own
    // point on a ring, so RaaS, KPI-FW, RDQ and General documentation form
    // separate clusters (outlined below); their neighbours follow by link.
    const productOfNode = (id: string) => docsView?.productOf.get(id)
    const docProductsShown = docsView && docsOnly
      ? [...new Set(nodes.map((n) => productOfNode(n.id)).filter((p): p is string => !!p))].sort()
      : []
    if (docProductsShown.length > 1) {
      // Pages and sections pull hard; a neighbour that links to one product's
      // pages only pulls gently after them; the rest settle where links put them.
      const pull = (d: OkbNode) => (productOfNode(d.id) ? 0.35 : docsView!.leanOf.has(d.id) ? 0.1 : 0)
      const productAt = (d: OkbNode) => productOfNode(d.id) ?? docsView!.leanOf.get(d.id) ?? ''
      const spread = Math.min(width, height) * 0.9
      const target = new Map(docProductsShown.map((p, i) => {
        const a = (2 * Math.PI * i) / docProductsShown.length - Math.PI / 2
        return [p, { x: width / 2 + spread * Math.cos(a), y: height / 2 + spread * Math.sin(a) }]
      }))
      simulation
        .force('productX', d3.forceX<OkbNode>((d) => target.get(productAt(d))?.x ?? width / 2).strength(pull))
        .force('productY', d3.forceY<OkbNode>((d) => target.get(productAt(d))?.y ?? height / 2).strength(pull))
    }

    // Lower Ontologies: nodes whose class a lower (product) ontology defines
    // gather around that ontology's point on an outer ring, inside a labelled
    // outline (below); upper-ontology nodes stay in the middle, and are kept
    // out of the outlines they do not belong to.
    const lowersShown = groupByOntology
      ? [...new Set(nodes.map(lowerOfNode).filter((o): o is string => !!o))].sort()
      : []
    if (lowersShown.length > 0) {
      const spread = Math.min(width, height) * 2
      const target = new Map(lowersShown.map((o, i) => {
        const a = (2 * Math.PI * i) / lowersShown.length - Math.PI / 4
        return [o, { x: width / 2 + spread * Math.cos(a), y: height / 2 + spread * Math.sin(a) }]
      }))
      const pull = (d: OkbNode) => (lowerOfNode(d) ? 0.4 : 0.02)
      simulation
        .force('ontologyX', d3.forceX<OkbNode>((d) => target.get(lowerOfNode(d) ?? '')?.x ?? width / 2).strength(pull))
        .force('ontologyY', d3.forceY<OkbNode>((d) => target.get(lowerOfNode(d) ?? '')?.y ?? height / 2).strength(pull))
        .force('ontologyKeepOut', keepOutForce<OkbNode>(lowersShown, lowerOfNode, (n) => n.size, 40))
    }

    // Cluster separation: each cluster gets a target point on a ring around
    // the centre so the layout spreads communities apart.
    if (clusters.length > 0) {
      const spread = Math.min(width, height) * 0.3
      const targetX = new Map<string, number>()
      const targetY = new Map<string, number>()
      const clusterOf = new Map<string, string>()
      clusters.forEach((c, idx) => {
        const angle = (2 * Math.PI * idx) / clusters.length
        const cid = String(c.id ?? `cluster-${idx}`)
        targetX.set(cid, width / 2 + spread * Math.cos(angle))
        targetY.set(cid, height / 2 + spread * Math.sin(angle))
        for (const id of c.nodeIds) clusterOf.set(id, cid)
      })
      simulation
        .force('clusterX', d3.forceX<OkbNode>((d) => {
          const cid = clusterOf.get(d.id)
          return cid ? (targetX.get(cid) || width / 2) : width / 2
        }).strength((d) => (clusterOf.has(d.id) ? 0.15 : 0)))
        .force('clusterY', d3.forceY<OkbNode>((d) => {
          const cid = clusterOf.get(d.id)
          return cid ? (targetY.get(cid) || height / 2) : height / 2
        }).strength((d) => (clusterOf.has(d.id) ? 0.15 : 0)))
    }

    const fade = (d: OkbLink, both: number, one: number, none: number, base: number) => {
      if (!hasSearch) return base
      const s = matches.has(d.sourceKey)
      const t = matches.has(d.targetKey)
      if (s && t) return both
      if (s || t) return one
      return none
    }

    const backboneLink = linkGroup
      .selectAll<SVGLineElement, OkbLink>('.backbone-edge')
      .data(links.filter((d) => d.isBackbone))
      .join('line')
      .attr('class', 'backbone-edge')
      .attr('stroke', (d) => edgeStyle(d.type).color)
      .attr('stroke-opacity', (d) => fade(d, 0.25, 0.08, 0.03, 0.25))
      .attr('stroke-width', 0.75)
      .attr('stroke-dasharray', (d) => edgeStyle(d.type).dasharray)

    const docIds = docsView?.docIds
    const isMapEdge = (d: OkbLink) => !!docIds && isDocsMapEdge(d.sourceKey, d.targetKey, d.type, docIds)
    const nonBackbone = links.filter((d) => !d.isBackbone && !isMapEdge(d))
    let link = linkGroup.selectAll<SVGLineElement, OkbLink>('.graph-link')
    let edgeLabels = linkGroup.selectAll<SVGTextElement, OkbLink>('.edge-label')
    if (showEdges) {
      link = linkGroup
        .selectAll<SVGLineElement, OkbLink>('.graph-link')
        .data(nonBackbone)
        .join('line')
        .attr('class', 'graph-link')
        .attr('stroke', (d) => edgeStyle(d.type).color)
        .attr('stroke-opacity', (d) => fade(d, 0.6, 0.15, 0.05, 0.6))
        .attr('stroke-width', 1.5)
        .attr('stroke-dasharray', (d) => edgeStyle(d.type).dasharray)
      link.append('title').text((d) => d.type)
      edgeLabels = linkGroup
        .selectAll<SVGTextElement, OkbLink>('.edge-label')
        .data(nonBackbone)
        .join('text')
        .attr('class', 'edge-label')
        .attr('text-anchor', 'middle')
        .attr('dy', -4)
        .attr('font-size', '8px')
        .attr('fill', (d) => edgeStyle(d.type).color)
        .attr('opacity', (d) => (showRelationLabels ? fade(d, 0.8, 0.15, 0.05, 0.8) : 0))
        .attr('pointer-events', 'none')
        .text((d) => d.type)
    }

    // Documentation map edges, drawn whatever "Show All Relations" says: the
    // tree (bright, solid) and the edges touching a page (in their type colour).
    const docEdge = linkGroup
      .selectAll<SVGLineElement, OkbLink>('.doc-edge')
      .data(docsView ? links.filter(isMapEdge) : [])
      .join('line')
      .attr('class', (d) => (d.type === DOC_TREE_EDGE ? 'doc-edge doc-tree-edge' : 'doc-edge'))
      .attr('stroke', (d) => (d.type === DOC_TREE_EDGE ? DOC_TREE_COLOR : edgeStyle(d.type).color))
      .attr('stroke-width', (d) => (d.type === DOC_TREE_EDGE ? 2.5 : 1))
      .attr('stroke-dasharray', (d) => (d.type === DOC_TREE_EDGE ? '' : edgeStyle(d.type).dasharray))
      .attr('stroke-opacity', (d) => docEdgeOpacity(d, null, docsOnly, docsViewRef.current))
    docEdge.append('title').text((d) => (d.type === DOC_TREE_EDGE ? 'documentation tree' : d.type))

    const node = nodeGroup
      .selectAll<SVGGElement, OkbNode>('.node')
      .data(nodes)
      .join('g')
      .attr('class', 'node')
      .attr('data-node-id', (d) => d.id)
      .style('cursor', 'pointer')
      .attr('opacity', (d) => (!hasSearch ? baseNodeOpacity(d.id, docsView) : matches.has(d.id) ? 1 : 0.2))
      .call(makeDrag<OkbNode, OkbLink>(simulation))
      .on('click', (event: MouseEvent, d) => {
        event.stopPropagation()
        // Section nodes are synthetic (no entity behind them): nothing to select.
        if (isDocSectionId(d.id)) return
        useViewerStore.getState().setSelection({
          nodeIds: new Set<string>([d.id]),
          bucketKeys: new Set<string>(),
          focal: { nodeId: d.id, bucketKey: null },
          highlightedRowKey: d.id,
          source: 'graph',
        })
      })

    node.append('circle')
      .attr('class', 'selection-ring')
      .attr('r', (d) => d.size + 6)
      .attr('fill', 'none')
      .attr('stroke', '#ef4444')
      .attr('stroke-width', 3)
      .attr('opacity', 0)

    // Open-correction ring: dashed rose while open, dotted once a page it
    // concerns changed (recheck). Rose, apart from the red selection ring.
    node.filter((d) => d.correction !== undefined)
      .append('circle')
      .attr('class', 'correction-ring')
      .attr('r', (d) => d.size + 10)
      .attr('fill', 'none')
      .attr('stroke', '#f43f5e')
      .attr('stroke-width', 2)
      .attr('stroke-dasharray', (d) => (d.correction === 'recheck' ? '1,3' : '5,3'))
      .attr('opacity', (d) => (d.correction === 'recheck' ? 0.6 : 0.95))

    node.append('path')
      .attr('class', 'node-shape')
      .attr('d', (d) => nodeShapePath(d.domain, d.size))
      .attr('fill', (d) => nodeFill(d.layer, d.ontologyClass, d.docKind))
      // In the documentation map, pages and sections are outlined in their
      // product's colour (the colour of that product's lower ontology).
      .attr('stroke', (d) => {
        const p = productOfNode(d.id)
        return p ? productColor(p) : nodeStroke(d.layer, d.ontologyClass, d.sourceAuthority, d.docKind)
      })
      .attr('stroke-width', (d) => (productOfNode(d.id) ? 3 : nodeStrokeWidth(d.sourceAuthority)))
      .attr('data-product', (d) => productOfNode(d.id) ?? null)
      .attr('stroke-dasharray', (d) => (d.ontologyClass === DOC_SECTION_CLASS
        ? '3,2'
        : nodeStrokeDasharray(d.sourceAuthority)))

    node.append('text')
      .attr('class', 'node-label')
      .text((d) => nodeLabel(d.name))
      .attr('x', (d) => d.size + 4)
      .attr('y', 4)
      .attr('font-size', 11)
      .attr('fill', isDark ? '#e5e7eb' : '#333')

    node.append('title').text((d) => {
      if (d.ontologyClass === DOC_SECTION_CLASS) {
        return `${d.name} (${ontologyLabel(d.domain)} documentation section: a parent page that is not in the graph)`
      }
      const parts = [d.name, `(${d.entityType}, ${d.layer})`]
      if (d.sourceAuthority) parts.push(`[${d.sourceAuthority}]`)
      if (d.correction) parts.push(d.correction === 'open' ? '— open correction' : '— open correction, page changed since: recheck')
      return parts.join(' ')
    })

    const clusterColors = d3.schemeCategory10
    const byId = new Map(nodes.map((n) => [n.id, n]))
    const updateClusterHalos = () => {
      clusterGroup.selectAll('*').remove()
      if (!showClusters || clusters.length === 0) return
      clusters.forEach((c, idx) => {
        const members = c.nodeIds
          .map((id) => byId.get(id))
          .filter((n): n is OkbNode => n !== undefined && n.x !== undefined)
        if (members.length < 2) return
        const cx = d3.mean(members, (n) => n.x!) || 0
        const cy = d3.mean(members, (n) => n.y!) || 0
        const maxDist = d3.max(members, (n) => Math.hypot((n.x || 0) - cx, (n.y || 0) - cy)) || 0
        const color = clusterColors[idx % clusterColors.length]
        clusterGroup.append('circle')
          .attr('cx', cx)
          .attr('cy', cy)
          .attr('r', maxDist + 30)
          .attr('fill', color)
          .attr('fill-opacity', 0.1)
          .attr('stroke', color)
          .attr('stroke-opacity', 0.3)
          .attr('stroke-width', 2)
      })
    }

    // Docs only: one labelled outline per product around its pages and sections.
    const productHulls = productHullGroup.selectAll<SVGGElement, string>('g')
      .data(docProductsShown.length > 1 ? docProductsShown : [])
      .join('g')
      .attr('class', 'doc-product-hull')
      .attr('data-product', (p) => p)
    productHulls.append('path')
      .attr('fill', (p) => productColor(p)).attr('fill-opacity', 0.06)
      .attr('stroke', (p) => productColor(p)).attr('stroke-opacity', 0.5)
      .attr('stroke-width', 2).attr('stroke-dasharray', '8 5')
    productHulls.append('text')
      .text((p) => `${ontologyLabel(p)} documentation`)
      .attr('text-anchor', 'middle').attr('font-weight', 700)
      .attr('fill', (p) => productColor(p))
      .attr('paint-order', 'stroke').attr('stroke', isDark ? '#111827' : '#f9fafb').attr('stroke-width', 6)
      .style('pointer-events', 'none')
    const updateProductHulls = () => {
      productHulls.each(function (p) {
        const circles = nodes
          .filter((n) => productOfNode(n.id) === p && n.x !== undefined)
          .map((n) => ({ x: n.x!, y: n.y!, r: n.size }))
        const sel = d3.select(this)
        sel.select('path').attr('d', hullPath(circles, 26) ?? '')
        // Sized to the cluster, so the label reads at the zoom that fits the graph.
        const w = (d3.max(circles, (c) => c.x) ?? 0) - (d3.min(circles, (c) => c.x) ?? 0)
        const size = Math.max(16, Math.min(90, w / 7))
        sel.select('text')
          .attr('font-size', size)
          .attr('x', d3.mean(circles, (c) => c.x) ?? 0)
          .attr('y', (d3.min(circles, (c) => c.y - c.r) ?? 0) - 26 - size / 2)
      })
    }

    // Lower Ontologies: one labelled outline per lower ontology around its nodes.
    const ontologyHulls = ontologyHullGroup.selectAll<SVGGElement, string>('g')
      .data(lowersShown)
      .join('g')
      .attr('class', 'ontology-hull')
      .attr('data-ontology', (o) => o)
    ontologyHulls.append('path')
      .attr('fill', (o) => productColor(o)).attr('fill-opacity', 0.06)
      .attr('stroke', (o) => productColor(o)).attr('stroke-opacity', 0.55)
      .attr('stroke-width', 2).attr('stroke-dasharray', '8 5')
    const ontologyLabels = g.append('g').attr('class', 'ontology-hull-labels').selectAll<SVGTextElement, string>('text')
      .data(lowersShown)
      .join('text')
      .text((o) => `${ontologyLabel(o)} ontology`)
      .attr('text-anchor', 'middle').attr('font-weight', 700)
      .attr('fill', (o) => productColor(o))
      .attr('paint-order', 'stroke').attr('stroke', isDark ? '#111827' : '#f9fafb').attr('stroke-width', 6)
      .style('pointer-events', 'none')
    const updateOntologyHulls = () => {
      if (lowersShown.length === 0) return
      for (const o of lowersShown) {
        const circles = clusterCore(nodes
          .filter((n) => lowerOfNode(n) === o && n.x !== undefined)
          .map((n) => ({ x: n.x!, y: n.y!, r: n.size })))
        ontologyHulls.filter((d) => d === o).select('path').attr('d', hullPath(circles, 26) ?? '')
        // The whole graph is fitted at a small scale; size labels to the cluster.
        const w = (d3.max(circles, (c) => c.x) ?? 0) - (d3.min(circles, (c) => c.x) ?? 0)
        const size = Math.max(40, Math.min(220, w / 4))
        ontologyLabels.filter((d) => d === o)
          .attr('font-size', size)
          .attr('x', d3.mean(circles, (c) => c.x) ?? 0)
          .attr('y', (d3.min(circles, (c) => c.y - c.r) ?? 0) - 26 - size / 2)
      }
    }

    // Fit once the layout settles; padding leaves room for labels on the right.
    let hasAutoFit = false
    let tickCount = 0
    simulationReadyRef.current = false
    const fitToScreen = (force = false) => {
      if (hasAutoFit && !force) return
      const xExt = d3.extent(nodes, (d) => d.x)
      const yExt = d3.extent(nodes, (d) => d.y)
      if (xExt[0] === undefined || xExt[1] === undefined || yExt[0] === undefined || yExt[1] === undefined) return
      hasAutoFit = true
      const maxSize = d3.max(nodes, (d) => d.size) || 20
      const xMin = xExt[0] - (maxSize + 20)
      const xMax = xExt[1] + (maxSize + 140)
      const yMin = yExt[0] - (maxSize + 20)
      const yMax = yExt[1] + (maxSize + 40)
      const scale = Math.min(width / (xMax - xMin), height / (yMax - yMin), 0.9)
      const tx = width / 2 - ((xMin + xMax) / 2) * scale
      const ty = height / 2 - ((yMin + yMax) / 2) * scale
      svg.transition().duration(500)
        .call(zoomBehaviorRef.current!.transform, d3.zoomIdentity.translate(tx, ty).scale(scale))
    }
    fitToScreenRef.current = fitToScreen

    const setLine = (sel: d3.Selection<SVGLineElement, OkbLink, SVGGElement, unknown>) =>
      sel
        .attr('x1', (d) => (d.source as OkbNode).x || 0)
        .attr('y1', (d) => (d.source as OkbNode).y || 0)
        .attr('x2', (d) => (d.target as OkbNode).x || 0)
        .attr('y2', (d) => (d.target as OkbNode).y || 0)
    const setMid = (sel: d3.Selection<SVGTextElement, OkbLink, SVGGElement, unknown>) =>
      sel
        .attr('x', (d) => (((d.source as OkbNode).x || 0) + ((d.target as OkbNode).x || 0)) / 2)
        .attr('y', (d) => (((d.source as OkbNode).y || 0) + ((d.target as OkbNode).y || 0)) / 2)

    simulation.on('tick', () => {
      setLine(backboneLink)
      if (showEdges) {
        setLine(link)
        if (showRelationLabels) setMid(edgeLabels)
      }
      if (docsView) setLine(docEdge)
      setLine(linkGroup.selectAll<SVGLineElement, OkbLink>('.focus-edge'))
      setMid(linkGroup.selectAll<SVGTextElement, OkbLink>('.focus-edge-label'))
      node.attr('transform', (d) => `translate(${d.x || 0},${d.y || 0})`)
      updateClusterHalos()
      updateProductHulls()
      updateOntologyHulls()
      tickCount++
      if (tickCount === 120) {
        simulationReadyRef.current = true
        fitToScreen()
        if (pendingFocusRef.current) {
          pendingFocusRef.current = false
          applyFocusRef.current?.()
        }
      }
    })
    simulation.on('end', () => fitToScreen())

    // Restore the focus styling of the current selection on the new DOM. No
    // refit here: the simulation has only its seed positions yet, and fitting
    // them would mark the auto-fit done before the tick-120 fit sees the layout.
    applyFocusRef.current?.({ refit: false })
    Logger.info(Logger.Categories.GRAPH, `okb canvas: ${nodes.length} nodes, ${links.length} edges`)

    return () => {
      const cache = new Map<string, { x: number; y: number }>()
      for (const n of nodes) {
        if (n.x !== undefined && n.y !== undefined) cache.set(n.id, { x: n.x, y: n.y })
      }
      positionCacheRef.current = cache
      simulation.stop()
    }
  }, [visible, docsView, docsOnly, clusters, dims, theme, searchQuery, showEdges, showRelationLabels, showClusters, hierarchy, showLowerOntologies, docsMap])

  // Focus mode: restyles the live DOM on selection, no relayout.
  applyFocusRef.current = ({ refit = true } = {}) => {
    const svgEl = svgRef.current
    if (!svgEl) return
    const svg = d3.select(svgEl)
    const activeKey = focalNodeId
    const hasSearch = searchQuery.trim().length >= 2
    const matches = searchMatchRef.current

    // Direct neighbours light up; CORRELATED_WITH-only neighbours stay dim, so a
    // pattern node's dense correlation clique does not light up the canvas.
    const focused = new Set<string>()
    const correlated = new Set<string>()
    if (activeKey) {
      focused.add(activeKey)
      for (const r of relations) {
        const corr = r.type === 'CORRELATED_WITH'
        if (r.from === activeKey) (corr ? correlated : focused).add(r.to)
        if (r.to === activeKey) (corr ? correlated : focused).add(r.from)
      }
      for (const k of focused) correlated.delete(k)
    }

    // Skip the camera move during a tour: the selection jumps around the same
    // area and the view stays put.
    if (activeKey && zoomBehaviorRef.current && !guidedTourActive) {
      const pts: { x: number; y: number }[] = []
      svg.selectAll<SVGGElement, OkbNode>('.node').each((d) => {
        if (focused.has(d.id) && d.x !== undefined && d.y !== undefined) pts.push({ x: d.x, y: d.y })
      })
      if (pts.length > 0) {
        const vw = svgEl.clientWidth
        const vh = svgEl.clientHeight
        const pad = 80
        const xMin = d3.min(pts, (p) => p.x)! - pad
        const xMax = d3.max(pts, (p) => p.x)! + pad
        const yMin = d3.min(pts, (p) => p.y)! - pad
        const yMax = d3.max(pts, (p) => p.y)! + pad
        const scale = Math.min(vw / (xMax - xMin), vh / (yMax - yMin), 1.5)
        const tx = vw / 2 - ((xMin + xMax) / 2) * scale
        const ty = vh / 2 - ((yMin + yMax) / 2) * scale
        svg.transition().duration(400)
          .call(zoomBehaviorRef.current.transform, d3.zoomIdentity.translate(tx, ty).scale(scale))
      } else if (!simulationReadyRef.current) {
        pendingFocusRef.current = true
      }
    }

    // Tour "starsign": the seed and its direct neighbours stay lit throughout.
    const tourSeedKey = guidedTourActive && guidedSequence.length > 0 ? guidedSequence[0] : null
    const starsign = new Set<string>()
    if (tourSeedKey) {
      starsign.add(tourSeedKey)
      for (const r of relations) {
        if (r.type === 'CORRELATED_WITH') continue
        if (r.from === tourSeedKey) starsign.add(r.to)
        if (r.to === tourSeedKey) starsign.add(r.from)
      }
    }
    // The current stop's own neighbours outside the starsign: half-lit.
    const dependents = new Set<string>()
    if (guidedTourActive && activeKey && activeKey !== tourSeedKey) {
      for (const r of relations) {
        if (r.type === 'CORRELATED_WITH') continue
        if (r.from === activeKey) dependents.add(r.to)
        if (r.to === activeKey) dependents.add(r.from)
      }
      for (const k of starsign) dependents.delete(k)
      dependents.delete(activeKey)
    }

    svg.selectAll<SVGGElement, OkbNode>('.node')
      .attr('opacity', (d) => {
        if (activeKey) {
          if (guidedTourActive) {
            if (starsign.has(d.id) || d.id === activeKey) return 1
            if (dependents.has(d.id)) return 0.5
            return 0.12
          }
          if (focused.has(d.id)) return 1
          if (correlated.has(d.id)) return 0.4
          return 0.15
        }
        if (hasSearch) return matches.has(d.id) ? 1 : 0.2
        return baseNodeOpacity(d.id, docsViewRef.current)
      })
      .each(function (d) {
        const secondary = guidedTourActive && dependents.has(d.id)
        d3.select(this).select<SVGPathElement>('.node-shape')
          .style('transform', () => (secondary ? 'scale(0.5)' : null))
          .style('transform-origin', 'center')
          .style('transform-box', 'fill-box')
      })
    svg.selectAll<SVGCircleElement, OkbNode>('.selection-ring')
      .attr('opacity', (d) => (activeKey === d.id ? 1 : 0))

    const touchesActive = (d: OkbLink) =>
      linkEnd(d, 'source') === activeKey || linkEnd(d, 'target') === activeKey
    const searchFade = (d: OkbLink, both: number, one: number, none: number) => {
      if (!hasSearch) return both
      const s = matches.has(d.sourceKey)
      const t = matches.has(d.targetKey)
      return s && t ? both : s || t ? one : none
    }

    svg.selectAll<SVGLineElement, OkbLink>('.backbone-edge')
      .attr('stroke-opacity', (d) => {
        if (activeKey) {
          const src = linkEnd(d, 'source')
          const tgt = linkEnd(d, 'target')
          if (guidedTourActive && d.type !== 'CORRELATED_WITH') {
            if (src === tourSeedKey || tgt === tourSeedKey) return 0.5
            if (src === activeKey || tgt === activeKey) {
              if (dependents.has(src) || dependents.has(tgt)) return 0.3
              if (starsign.has(src) || starsign.has(tgt)) return 0.5
              return 0.3
            }
            return 0.04
          }
          if (touchesActive(d)) return d.type === 'CORRELATED_WITH' ? 0.25 : 0.6
          return 0.06
        }
        return searchFade(d, 0.25, 0.08, 0.03)
      })
      .attr('stroke-width', (d) => {
        if (!activeKey) return 0.75
        if (touchesActive(d)) return 1.5
        const src = linkEnd(d, 'source')
        const tgt = linkEnd(d, 'target')
        if (guidedTourActive && tourSeedKey && (src === tourSeedKey || tgt === tourSeedKey)) return 1
        return 0.75
      })

    const linkGroup = linkGroupRef.current
    linkGroup?.selectAll('.focus-edge').remove()
    linkGroup?.selectAll('.focus-edge-label').remove()
    svg.selectAll<SVGLineElement, OkbLink>('.doc-edge')
      .attr('stroke-opacity', (d) => docEdgeOpacity(d, activeKey, docsOnly, docsViewRef.current))
    // A highlighted product's outline stays, the others' recede.
    const lit = docsViewRef.current?.product ?? null
    svg.selectAll<SVGGElement, string>('.doc-product-hull')
      .attr('opacity', (p) => (!lit || p === lit ? 1 : 0.25))
    // With the map on, the remaining (non-page) edges recede.
    const plainEdge = docsViewRef.current ? 0.12 : 0.6
    if (showEdges) {
      svg.selectAll<SVGLineElement, OkbLink>('.graph-link').attr('stroke-opacity', (d) => {
        if (!activeKey) return searchFade(d, plainEdge, 0.15, 0.05)
        if (touchesActive(d)) return d.type === 'CORRELATED_WITH' ? 0.25 : 0.6
        return 0.05
      })
      svg.selectAll<SVGTextElement, OkbLink>('.edge-label').attr('opacity', (d) => {
        if (!activeKey) return showRelationLabels ? searchFade(d, 0.8, 0.15, 0.05) : 0
        if (touchesActive(d)) return d.type === 'CORRELATED_WITH' ? 0.3 : 0.8
        return 0.05
      })
    } else if (activeKey && linkGroup) {
      // Edges are hidden globally: draw the selected node's own edges anyway.
      const focusLinks = linksRef.current.filter((d) => !d.isBackbone && touchesActive(d))
      linkGroup.selectAll<SVGLineElement, OkbLink>('.focus-edge')
        .data(focusLinks)
        .join('line')
        .attr('class', 'focus-edge')
        .attr('stroke', (d) => edgeStyle(d.type).color)
        .attr('stroke-opacity', (d) => (d.type === 'CORRELATED_WITH' ? 0.25 : 0.6))
        .attr('stroke-width', 1.5)
        .attr('stroke-dasharray', (d) => edgeStyle(d.type).dasharray)
        .attr('x1', (d) => (d.source as OkbNode).x || 0)
        .attr('y1', (d) => (d.source as OkbNode).y || 0)
        .attr('x2', (d) => (d.target as OkbNode).x || 0)
        .attr('y2', (d) => (d.target as OkbNode).y || 0)
      linkGroup.selectAll<SVGTextElement, OkbLink>('.focus-edge-label')
        .data(focusLinks)
        .join('text')
        .attr('class', 'focus-edge-label')
        .attr('text-anchor', 'middle')
        .attr('dy', -4)
        .attr('font-size', '8px')
        .attr('fill', (d) => edgeStyle(d.type).color)
        .attr('opacity', (d) => (d.type === 'CORRELATED_WITH' ? 0.3 : 0.8))
        .attr('pointer-events', 'none')
        .text((d) => d.type)
        .attr('x', (d) => (((d.source as OkbNode).x || 0) + ((d.target as OkbNode).x || 0)) / 2)
        .attr('y', (d) => (((d.source as OkbNode).y || 0) + ((d.target as OkbNode).y || 0)) / 2)
    }

    // VOKB refits the whole graph whenever the selection effect runs with
    // nothing selected (deselect, toggles, search).
    if (!activeKey && refit) fitToScreenRef.current?.(true)

    // Tour: pulse rings on the next three stops, fainter the further ahead.
    svg.selectAll('.guided-pulse-ring').remove()
    if (guidedTourActive && guidedSequence.length > 0) {
      const upcoming = new Set(guidedSequence.slice(guidedIndex + 1, guidedIndex + 4))
      svg.selectAll<SVGGElement, OkbNode>('.node').each(function (d) {
        if (!upcoming.has(d.id)) return
        const ahead = guidedSequence.indexOf(d.id) - guidedIndex - 1
        d3.select(this)
          .insert('circle', ':first-child')
          .attr('class', 'guided-pulse-ring')
          .attr('r', d.size + 10)
          .attr('fill', 'none')
          .attr('stroke', '#a78bfa')
          .attr('stroke-width', 2)
          .attr('opacity', Math.max(0.3, 0.8 - ahead * 0.2))
          .style('animation', 'guided-pulse 1.5s ease-in-out infinite')
      })
    }

    // Before a tour: flash and wiggle the neighbour the preview is on.
    svg.selectAll('.tour-preview-ring').remove()
    svg.selectAll('.node-shape.tour-preview-wiggle').classed('tour-preview-wiggle', false)
    if (!guidedTourActive && tourPreviewKey) {
      svg.selectAll<SVGGElement, OkbNode>('.node').each(function (d) {
        if (d.id !== tourPreviewKey) return
        const group = d3.select(this)
        group
          .insert('circle', ':first-child')
          .attr('class', 'tour-preview-ring')
          .attr('r', d.size + 12)
          .attr('fill', 'none')
          .attr('stroke', '#a78bfa')
          .attr('stroke-width', 2)
          .attr('opacity', 0)
        group.select('.node-shape').classed('tour-preview-wiggle', true)
      })
    }
  }

  useEffect(() => {
    applyFocusRef.current?.()
  }, [focalNodeId, relations, litView, showEdges, showRelationLabels, searchQuery, guidedTourActive, guidedSequence, guidedIndex, tourPreviewKey])

  return (
    <div
      ref={containerRef}
      data-testid="okb-graph-canvas-root"
      className="w-full h-full bg-gray-50 dark:bg-gray-900"
    >
      <svg ref={svgRef} className="w-full h-full" />
    </div>
  )
}

export default OkbGraphCanvas
