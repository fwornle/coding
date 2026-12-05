// Shared D3 canvas primitives.
//
// Every D3 canvas in the viewer (VKB's hierarchy canvas, VOKB's focus canvas)
// is a force simulation in a zoomable <svg> with draggable nodes and an
// auto-fit once the layout settles. These are the pieces they share; what each
// canvas encodes, which forces it runs and how it styles a selection stay with
// the canvas the system profile selects. See .planning/vokb-unified-migration.md
// ("Canvas decision").

import * as d3 from 'd3'

/** The fields d3-force reads and mutates on a node. */
export interface SimNode {
  id: string
  x?: number
  y?: number
  vx?: number
  vy?: number
  fx?: number | null
  fy?: number | null
  index?: number
}

export interface Bounds {
  minX: number
  maxX: number
  minY: number
  maxY: number
}

/** Bounding box of the nodes the simulation has positioned; null when none has. */
export function calculateGraphBounds(nodes: readonly SimNode[]): Bounds | null {
  if (nodes.length === 0) return null
  const xs: number[] = []
  const ys: number[] = []
  for (const n of nodes) {
    if (typeof n.x === 'number') xs.push(n.x)
    if (typeof n.y === 'number') ys.push(n.y)
  }
  if (xs.length === 0 || ys.length === 0) return null
  return {
    minX: Math.min(...xs),
    maxX: Math.max(...xs),
    minY: Math.min(...ys),
    maxY: Math.max(...ys),
  }
}

/** Translate + scale that centres `bounds` in `dim` with `padding`, never zooming past 1. */
export function calculateCenterTransform(
  bounds: Bounds,
  dim: { width: number; height: number },
  padding = 50,
): { x: number; y: number; scale: number } {
  const w = Math.max(bounds.maxX - bounds.minX, 1)
  const h = Math.max(bounds.maxY - bounds.minY, 1)
  const scale = Math.min(
    (dim.width - padding * 2) / w,
    (dim.height - padding * 2) / h,
    1,
  )
  const cx = (bounds.minX + bounds.maxX) / 2
  const cy = (bounds.minY + bounds.maxY) / 2
  return {
    x: dim.width / 2 - cx * scale,
    y: dim.height / 2 - cy * scale,
    scale,
  }
}

/**
 * Zoom behaviour shared by the canvases: extent = the viewport, scale 0.1–8,
 * applied to the zoom container `g`. `onTransform` sees every transform.
 */
export function attachZoom(
  svg: d3.Selection<SVGSVGElement, unknown, null, undefined>,
  g: d3.Selection<SVGGElement, unknown, null, undefined>,
  width: number,
  height: number,
  onTransform?: (t: d3.ZoomTransform) => void,
): d3.ZoomBehavior<SVGSVGElement, unknown> {
  const zoomBehavior = d3.zoom<SVGSVGElement, unknown>()
    .extent([[0, 0], [width, height]])
    .scaleExtent([0.1, 8])
    .on('zoom', (event: d3.D3ZoomEvent<SVGSVGElement, unknown>) => {
      g.attr('transform', event.transform.toString())
      onTransform?.(event.transform)
    })
  svg.call(zoomBehavior)
  return zoomBehavior
}

/** Drag pins a node while dragging and reheats the simulation, then releases it. */
export function makeDrag<N extends SimNode, L extends d3.SimulationLinkDatum<N>>(
  simulation: d3.Simulation<N, L>,
) {
  function dragstarted(event: d3.D3DragEvent<SVGGElement, N, N>) {
    if (!event.active) simulation.alphaTarget(0.3).restart()
    event.subject.fx = event.subject.x ?? null
    event.subject.fy = event.subject.y ?? null
  }
  function dragged(event: d3.D3DragEvent<SVGGElement, N, N>) {
    event.subject.fx = event.x
    event.subject.fy = event.y
  }
  function dragended(event: d3.D3DragEvent<SVGGElement, N, N>) {
    if (!event.active) simulation.alphaTarget(0)
    event.subject.fx = null
    event.subject.fy = null
  }
  return d3.drag<SVGGElement, N>()
    .on('start', dragstarted)
    .on('drag', dragged)
    .on('end', dragended)
}
