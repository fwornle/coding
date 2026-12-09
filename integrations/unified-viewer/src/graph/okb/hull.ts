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
