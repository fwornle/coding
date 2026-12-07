// VOKB summary / overview canvas.
//
// Summary draws one node per upper-ontology category, overview one node per
// ontology class; node size follows the number of visible entities, edge width
// the number of relations between the two groups. Both are aggregates of the
// same filtered entity graph the full canvas (OkbGraphCanvas) draws, so the
// rail's filters apply at every level. Clicking drills down: a category opens
// the overview restricted to its classes, a class opens the full graph
// restricted to that class.

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import * as d3 from 'd3'
import type { ApiClient } from '@/api/ApiClient'
import type { System } from '@/config/system-endpoints'
import { useGraphData } from '@/graph/useGraphData'
import { useViewerStore } from '@/store/viewer-store'
import { Logger } from '@/lib/logging'
import { attachZoom, makeDrag, type SimNode } from '../d3-core'
import {
  aggregateGraph,
  categoryColor,
  type AggregateLink,
  type AggregateNode,
  type OntologyHierarchy,
} from './ontologyLevels'

interface MapNode extends SimNode, AggregateNode {
  r: number
}
interface MapLink extends d3.SimulationLinkDatum<MapNode> {
  data: AggregateLink
}

/**
 * Overview links worth drawing: every class's three strongest connections plus
 * any link above 2 % of the strongest. Nearly every pair of classes is linked
 * somewhere in the graph; drawing all of them hides the structure. The counts
 * behind the hidden links stay in the tooltips of the drawn ones' endpoints.
 */
export function strongLinks(links: readonly AggregateLink[]): AggregateLink[] {
  const max = Math.max(1, ...links.map((l) => l.count))
  const keep = new Set<AggregateLink>(links.filter((l) => l.count >= Math.max(3, 0.02 * max)))
  const perNode = new Map<string, AggregateLink[]>()
  for (const l of links) {
    for (const id of [l.source, l.target]) {
      const arr = perNode.get(id) ?? []
      arr.push(l)
      perNode.set(id, arr)
    }
  }
  for (const arr of perNode.values()) {
    arr.sort((a, b) => b.count - a.count).slice(0, 3).forEach((l) => keep.add(l))
  }
  return links.filter((l) => keep.has(l))
}

export interface OkbOntologyMapProps {
  apiClient: ApiClient
  system: System
  hierarchy: OntologyHierarchy | undefined
  level: 'summary' | 'overview'
}

export function OkbOntologyMap({ apiClient, system, hierarchy, level }: OkbOntologyMapProps) {
  const containerRef = useRef<HTMLDivElement | null>(null)
  const svgRef = useRef<SVGSVGElement | null>(null)
  const [dims, setDims] = useState({ width: 0, height: 0 })

  const { entities, relations } = useGraphData(apiClient, system)
  const theme = useViewerStore((s) => s.theme)
  const selectedLayers = useViewerStore((s) => s.selectedLayers)
  const selectedDomains = useViewerStore((s) => s.selectedDomains)
  const selectedOntologyClasses = useViewerStore((s) => s.selectedOntologyClasses)
  const showMergedOnly = useViewerStore((s) => s.showMergedOnly)
  const hideDocNodes = useViewerStore((s) => s.hideDocNodes)
  const setSelectedOntologyClasses = useViewerStore((s) => s.setSelectedOntologyClasses)
  const setVokbLevel = useViewerStore((s) => s.setVokbLevel)
  const setVokbFocusClass = useViewerStore((s) => s.setVokbFocusClass)

  const graph = useMemo(
    () => aggregateGraph(entities, relations, {
      selectedLayers, selectedDomains, selectedOntologyClasses, showMergedOnly, hideDocNodes,
    }, level, hierarchy),
    [entities, relations, selectedLayers, selectedDomains, selectedOntologyClasses, showMergedOnly, hideDocNodes, level, hierarchy],
  )

  useLayoutEffect(() => {
    const el = containerRef.current
    if (!el) return
    const update = () => {
      const { width, height } = el.getBoundingClientRect()
      if (width > 0 && height > 0) setDims({ width, height })
    }
    update()
    const ro = new ResizeObserver(update)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  useEffect(() => {
    const svgEl = svgRef.current
    if (!svgEl || dims.width === 0) return
    const { width, height } = dims
    const dark = theme === 'dark'
    const text = dark ? '#e5e7eb' : '#1f2937'
    const muted = dark ? '#9ca3af' : '#6b7280'
    const edge = dark ? '#4b5563' : '#cbd5e1'

    const svg = d3.select(svgEl)
    svg.selectAll('*').remove()
    const g = svg.append('g')
    const zoom = attachZoom(svg, g, width, height)

    const maxCount = Math.max(1, ...graph.nodes.map((n) => n.count))
    const base = level === 'summary' ? 26 : 9
    const span = level === 'summary' ? 46 : 26
    const nodes: MapNode[] = graph.nodes.map((n) => ({ ...n, r: base + span * Math.sqrt(n.count / maxCount) }))
    const byId = new Map(nodes.map((n) => [n.id, n]))
    const kept = level === 'summary' ? graph.links : strongLinks(graph.links)
    const links: MapLink[] = kept
      .filter((l) => byId.has(l.source) && byId.has(l.target))
      .map((l) => ({ source: byId.get(l.source)!, target: byId.get(l.target)!, data: l }))
    const maxLink = Math.max(1, ...links.map((l) => l.data.count))

    // Overview: each category gets an anchor on a ring so its classes cluster
    // together (and share a colour); summary nodes are the categories themselves.
    const cats = [...new Set(nodes.map((n) => n.category))]
    const ring = Math.min(width, height) * 0.32
    const anchor = new Map(cats.map((c, i) => {
      const a = (2 * Math.PI * i) / cats.length - Math.PI / 2
      return [c, { x: width / 2 + ring * Math.cos(a), y: height / 2 + ring * Math.sin(a) }]
    }))

    const simulation = d3.forceSimulation<MapNode>(nodes)
      .force('link', d3.forceLink<MapNode, MapLink>(links).id((d) => d.id)
        .distance((l) => (l.source as MapNode).r + (l.target as MapNode).r + (level === 'summary' ? 120 : 60))
        .strength((l) => 0.15 + 0.6 * (l.data.count / maxLink)))
      .force('charge', d3.forceManyBody<MapNode>().strength(level === 'summary' ? -1200 : -320))
      .force('collide', d3.forceCollide<MapNode>().radius((d) => d.r + (level === 'summary' ? 30 : 26)))
      .force('center', d3.forceCenter(width / 2, height / 2))
    if (level === 'overview') {
      simulation
        .force('x', d3.forceX<MapNode>((d) => anchor.get(d.category)?.x ?? width / 2).strength(0.18))
        .force('y', d3.forceY<MapNode>((d) => anchor.get(d.category)?.y ?? height / 2).strength(0.18))
    }

    const link = g.append('g').attr('data-testid', 'okb-map-links').selectAll<SVGLineElement, MapLink>('line')
      .data(links).join('line')
      .attr('stroke', edge)
      .attr('stroke-opacity', 0.85)
      .attr('stroke-width', (l) => 1 + 9 * Math.sqrt(l.data.count / maxLink))
    link.append('title').text((l) =>
      `${(l.source as MapNode).label} — ${(l.target as MapNode).label}: ${l.data.count} relations\n`
      + l.data.topTypes.map((t) => `${t.type} ${t.count}`).join(', '))

    // Drawn before the nodes would leave counts hidden under a circle; they go
    // on top (after the nodes) instead — see the raise() below.
    const linkLabel = level === 'summary'
      ? g.append('g').attr('class', 'okb-map-link-labels').selectAll<SVGTextElement, MapLink>('text').data(links.filter((l) => l.data.count / maxLink > 0.04)).join('text')
        .attr('font-size', 10).attr('fill', muted).attr('text-anchor', 'middle').text((l) => String(l.data.count))
      : null

    const node = g.append('g').attr('data-testid', 'okb-map-nodes').selectAll<SVGGElement, MapNode>('g')
      .data(nodes).join('g')
      .attr('class', 'node okb-map-node')
      .attr('data-id', (d) => d.id)
      .style('cursor', 'pointer')
      .call(makeDrag(simulation))
      .on('click', (_event, d) => {
        if (level === 'summary') {
          Logger.info(Logger.Categories.FILTERS, `VOKB map: open category ${d.id}`)
          setSelectedOntologyClasses(d.classes)
          setVokbLevel('overview')
        } else {
          Logger.info(Logger.Categories.FILTERS, `VOKB map: open class ${d.id}`)
          // The class with its direct neighbours, not the class alone (which
          // would be a cloud of unconnected nodes).
          setSelectedOntologyClasses([])
          setVokbFocusClass(d.id)
          setVokbLevel('full')
        }
      })
    node.append('circle')
      .attr('r', (d) => d.r)
      .attr('fill', (d) => categoryColor(d.category))
      .attr('fill-opacity', level === 'summary' ? 0.9 : 0.85)
      .attr('stroke', dark ? '#111827' : '#ffffff')
      .attr('stroke-width', 2)
    node.append('title').text((d) =>
      `${d.label}${d.domain && !['upper', 'business'].includes(d.domain) ? ` (${d.domain})` : ''}\n`
      + `${d.count} nodes, ${d.internal} relations inside`
      + (level === 'summary' ? `\n${d.classes.join(', ')}\nClick to open its classes` : '\nClick to open its nodes with their neighbours'))
    node.append('text')
      .text((d) => d.label)
      .attr('text-anchor', 'middle')
      .attr('dy', (d) => (level === 'summary' ? -4 : d.r + 12))
      // Summary labels sit inside the circle: shrink long names to fit it.
      .attr('font-size', (d) => (level === 'summary' ? Math.min(14, (1.7 * d.r) / (0.6 * d.label.length)) : 11))
      .attr('font-weight', 600)
      .attr('fill', (d) => (level === 'summary' ? '#ffffff' : text))
      .style('pointer-events', 'none')
    node.append('text')
      .text((d) => String(d.count))
      .attr('text-anchor', 'middle')
      .attr('dy', (d) => (level === 'summary' ? 14 : d.r + 24))
      .attr('font-size', level === 'summary' ? 12 : 10)
      .attr('fill', (d) => (level === 'summary' ? '#ffffff' : muted))
      .style('pointer-events', 'none')

    g.select('.okb-map-link-labels').raise()
    linkLabel?.attr('paint-order', 'stroke').attr('stroke', dark ? '#111827' : '#f9fafb').attr('stroke-width', 3)

    simulation.on('tick', () => {
      link
        .attr('x1', (l) => (l.source as MapNode).x ?? 0).attr('y1', (l) => (l.source as MapNode).y ?? 0)
        .attr('x2', (l) => (l.target as MapNode).x ?? 0).attr('y2', (l) => (l.target as MapNode).y ?? 0)
      linkLabel
        ?.attr('x', (l) => (((l.source as MapNode).x ?? 0) + ((l.target as MapNode).x ?? 0)) / 2)
        .attr('y', (l) => (((l.source as MapNode).y ?? 0) + ((l.target as MapNode).y ?? 0)) / 2)
      node.attr('transform', (d) => `translate(${d.x ?? 0},${d.y ?? 0})`)
    })
    // Fit the settled layout into view once.
    simulation.on('end', () => {
      const xs = nodes.map((n) => n.x ?? 0)
      const ys = nodes.map((n) => n.y ?? 0)
      if (xs.length === 0) return
      const pad = 70
      const x0 = Math.min(...xs) - pad, x1 = Math.max(...xs) + pad
      const y0 = Math.min(...ys) - pad, y1 = Math.max(...ys) + pad
      const k = Math.min(2, 0.95 * Math.min(width / (x1 - x0), height / (y1 - y0)))
      const t = d3.zoomIdentity.translate(width / 2 - k * (x0 + x1) / 2, height / 2 - k * (y0 + y1) / 2).scale(k)
      svg.transition().duration(400).call(zoom.transform, t)
    })
    return () => {
      simulation.stop()
    }
  }, [graph, dims, theme, level, setSelectedOntologyClasses, setVokbLevel, setVokbFocusClass])

  const total = graph.nodes.reduce((n, x) => n + x.count, 0)
  return (
    <div ref={containerRef} data-testid="okb-ontology-map" data-level={level} className="relative w-full h-full bg-gray-50 dark:bg-gray-900">
      <div className="absolute top-2 left-3 z-10 text-xs text-gray-500 dark:text-gray-400 pointer-events-none">
        {level === 'summary'
          ? `${graph.nodes.length} categories · ${total} nodes — click a category to open its classes`
          : `${graph.nodes.length} classes · ${total} nodes — click a class to open its nodes`}
      </div>
      <svg ref={svgRef} className="w-full h-full" />
    </div>
  )
}

export default OkbOntologyMap
