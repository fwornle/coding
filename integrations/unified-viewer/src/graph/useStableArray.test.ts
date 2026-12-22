import { describe, expect, it } from 'vitest'
import { renderHook } from '@testing-library/react'
import { sameItems, sameRelation, useStableArray } from './useStableArray'

describe('useStableArray', () => {
  it('keeps the previous array while the items are the same objects', () => {
    const a = { id: 'a' }, b = { id: 'b' }
    const { result, rerender } = renderHook(({ v }) => useStableArray(v), { initialProps: { v: [a, b] } })
    const first = result.current
    rerender({ v: [a, b] }) // a refetch: new array, same (structurally shared) items
    expect(result.current).toBe(first)
  })

  it('takes the new array when an item changed, was added or removed', () => {
    const a = { id: 'a' }, b = { id: 'b' }
    const { result, rerender } = renderHook(({ v }) => useStableArray(v), { initialProps: { v: [a, b] } })
    const changed = [a, { id: 'b' }]
    rerender({ v: changed })
    expect(result.current).toBe(changed)
    const added = [...changed, { id: 'c' }]
    rerender({ v: added })
    expect(result.current).toBe(added)
    const removed = [a]
    rerender({ v: removed })
    expect(result.current).toBe(removed)
  })

  it('compares relations by endpoints and type, so rebuilt re-home edges stay stable', () => {
    const v1 = [{ from: 'p', to: 'c', type: 'contains' }]
    const v2 = [{ from: 'p', to: 'c', type: 'contains' }]
    const { result, rerender } = renderHook(({ v }) => useStableArray(v, sameRelation), { initialProps: { v: v1 } })
    rerender({ v: v2 })
    expect(result.current).toBe(v1)
    expect(sameItems(v1, [{ from: 'p', to: 'c', type: 'about' }], sameRelation)).toBe(false)
  })
})
