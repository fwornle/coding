import { describe, expect, test } from 'vitest'
import { clusterCore, hullPath, keepOutForce } from './hull'

describe('hullPath', () => {
  test('a closed outline around one or more circles, null for none', () => {
    expect(hullPath([], 10)).toBeNull()
    expect(hullPath([{ x: 0, y: 0, r: 5 }], 10)).toMatch(/^M[-\d.]+,[-\d.]+C/)
  })
})

describe('keepOutForce', () => {
  type N = { id: string; g: string | null; x: number; y: number; vx: number; vy: number }
  const node = (id: string, g: string | null, x: number, y: number): N => ({ id, g, x, y, vx: 0, vy: 0 })

  test('pushes a non-member out of a group, leaves members and outsiders alone', () => {
    const nodes = [node('a', 'raas', 0, 0), node('b', 'raas', 20, 0), node('in', null, 12, 5), node('far', null, 500, 0)]
    const f = keepOutForce<N>(['raas'], (n) => n.g, () => 5, 10)
    f.initialize(nodes)
    f(1)
    expect(nodes[0].vx).toBe(0)
    expect(nodes[2].vy).toBeGreaterThan(0) // pushed away from the centroid (10, 0)
    expect(nodes[3].vx).toBe(0)
  })

  test('the push per tick is capped, so a crowded start cannot blow the layout apart', () => {
    const members = Array.from({ length: 50 }, (_, i) => node(`m${i}`, 'raas', i * 40 - 1000, 0))
    const victim = node('v', null, 1, 1)
    const f = keepOutForce<N>(['raas'], (n) => n.g, () => 5, 30, 40)
    f.initialize([...members, victim])
    f(1)
    expect(Math.hypot(victim.vx, victim.vy)).toBeLessThanOrEqual(40 + 1e-9)
  })
})

describe('clusterCore', () => {
  test('drops far outliers, keeps the bulk', () => {
    const bulk = Array.from({ length: 10 }, (_, i) => ({ x: i, y: i % 3 }))
    const core = clusterCore([...bulk, { x: 1000, y: 1000 }])
    expect(core).toHaveLength(10)
    expect(clusterCore(bulk.slice(0, 3))).toHaveLength(3)
  })
})
