// Padded outlines around groups of nodes, shared by the overview map (one per
// lower ontology) and the documentation map (one per product).

import * as d3 from 'd3'

/**
 * A rounded outline around a set of circles: the convex hull of points sampled
 * on each circle (radius + pad), so a group of one or two nodes still gets a
 * closed shape. Null for an empty group.
 */
export function hullPath(circles: ReadonlyArray<{ x: number; y: number; r: number }>, pad: number): string | null {
  const pts: Array<[number, number]> = []
  for (const c of circles) {
    for (let k = 0; k < 12; k++) {
      const a = (2 * Math.PI * k) / 12
      pts.push([c.x + (c.r + pad) * Math.cos(a), c.y + (c.r + pad) * Math.sin(a)])
    }
  }
  const hull = d3.polygonHull(pts)
  if (!hull) return null
  return d3.line().curve(d3.curveCatmullRomClosed.alpha(0.5))(hull)
}

/**
 * The core of a cluster for its outline: members within 2.5 × the median
 * distance from the centroid. A few members held far off by their links would
 * otherwise stretch the outline across the whole graph.
 */
export function clusterCore<C extends { x: number; y: number }>(members: readonly C[]): C[] {
  if (members.length < 4) return [...members]
  const cx = members.reduce((s, c) => s + c.x, 0) / members.length
  const cy = members.reduce((s, c) => s + c.y, 0) / members.length
  const dist = members.map((c) => Math.hypot(c.x - cx, c.y - cy))
  const sorted = [...dist].sort((a, b) => a - b)
  const median = sorted[Math.floor(sorted.length / 2)]
  return members.filter((_, i) => dist[i] <= 2.5 * median + 1)
}

interface ForceNode {
  x?: number
  y?: number
  vx?: number
  vy?: number
}

/**
 * A d3 force keeping nodes out of groups they do not belong to: each group is
 * treated as a disc around its members' centroid, and any other node inside
 * it is pushed out radially. Without it a node linked strongly to one group
 * (an upper-ontology class to one product) lands inside that group's outline
 * and reads as one of its members. `groupOf` returns null for ungrouped nodes.
 */
export function keepOutForce<N extends ForceNode>(
  groups: readonly string[],
  groupOf: (n: N) => string | null,
  radiusOf: (n: N) => number,
  pad = 30,
  maxStep = 40,
) {
  let nodes: N[] = []
  const force = (alpha: number) => {
    for (const g of groups) {
      const members = nodes.filter((n) => groupOf(n) === g)
      if (members.length === 0) continue
      let cx = 0
      let cy = 0
      for (const n of members) {
        cx += n.x ?? 0
        cy += n.y ?? 0
      }
      cx /= members.length
      cy /= members.length
      let R = 0
      for (const n of members) R = Math.max(R, Math.hypot((n.x ?? 0) - cx, (n.y ?? 0) - cy) + radiusOf(n))
      R += pad
      for (const n of nodes) {
        if (groupOf(n) === g) continue
        const dx = (n.x ?? 0) - cx
        const dy = (n.y ?? 0) - cy
        const d = Math.hypot(dx, dy) || 1
        const overlap = R + radiusOf(n) - d
        if (overlap <= 0) continue
        // A constraint like d3's collision force: full strength while the
        // layout cools (scaled by alpha it fades out and the links pull
        // non-members back in), but capped per tick — early on, while every
        // node sits near the centre, one disc covers almost the whole graph,
        // and an uncapped push feeds back until the layout flies apart.
        const push = Math.min(overlap, maxStep) * Math.max(alpha, 0.5)
        n.vx = (n.vx ?? 0) + (dx / d) * push
        n.vy = (n.vy ?? 0) + (dy / d) * push
      }
    }
  }
  force.initialize = (ns: N[]) => {
    nodes = ns
  }
  return force
}
