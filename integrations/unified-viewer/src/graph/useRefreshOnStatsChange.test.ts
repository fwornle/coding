// useRefreshOnStatsChange — an open tab refetches the graph when the live
// stats say it changed (an entity deleted after load stayed on screen and in
// History until a reload, 2026-12-18).

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, renderHook } from '@testing-library/react'
import React from 'react'

import { ApiClient } from '@/api/ApiClient'
import { statsQueryKey } from '@/panels/useViewerStats'
import { ENTITIES_KEY, RELATIONS_KEY } from './useGraphData'
import { THROTTLE_MS, statsFingerprint, useRefreshOnStatsChange } from './useRefreshOnStatsChange'

const BASE = 'http://example.invalid'
const stats = (nodeCount: number, lastUpdated = '2026-12-18T07:00:00.000Z') =>
  ({ nodeCount, edgeCount: 10, lastUpdated }) as never

describe('useRefreshOnStatsChange', () => {
  let queryClient: QueryClient
  let invalidated: unknown[][]

  beforeEach(() => {
    vi.useFakeTimers()
    // The poll must not answer: the test drives the cache directly, as the
    // StatsBar's SSE frames do.
    vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})))
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    invalidated = []
    vi.spyOn(queryClient, 'invalidateQueries').mockImplementation(async (filters) => {
      invalidated.push((filters as { queryKey: unknown[] }).queryKey)
    })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  function mount() {
    const wrapper = ({ children }: { children: React.ReactNode }) =>
      React.createElement(QueryClientProvider, { client: queryClient }, children)
    return renderHook(() => useRefreshOnStatsChange(new ApiClient(BASE), 'coding'), { wrapper })
  }
  // react-query batches observer notifications on a setTimeout(0); with fake
  // timers that tick has to be run for the hook to see the new stats.
  const push = (s: unknown) => act(() => {
    queryClient.setQueryData(statsQueryKey('coding', BASE), s)
    vi.advanceTimersByTime(0)
  })

  test('the first stats are the baseline; a change refetches entities and relations', () => {
    push(stats(4020))
    mount()
    expect(invalidated).toEqual([])
    act(() => { vi.advanceTimersByTime(THROTTLE_MS) })
    push(stats(4019))
    expect(invalidated).toEqual([[ENTITIES_KEY, 'coding'], [RELATIONS_KEY, 'coding']])
  })

  test('the same stats again do nothing', () => {
    push(stats(4020))
    mount()
    act(() => { vi.advanceTimersByTime(THROTTLE_MS) })
    push(stats(4020))
    expect(invalidated).toEqual([])
  })

  test('changes inside the throttle window collapse into one trailing refresh', () => {
    push(stats(4020))
    mount()
    push(stats(4019))
    push(stats(4018, '2026-12-18T07:00:05.000Z'))
    expect(invalidated).toEqual([])
    act(() => { vi.advanceTimersByTime(THROTTLE_MS) })
    expect(invalidated.length).toBe(2)
  })

  test('a write that changes only lastUpdated (an edit) still counts', () => {
    expect(statsFingerprint(stats(1, 'a'))).not.toBe(statsFingerprint(stats(1, 'b')))
    expect(statsFingerprint(null)).toBeNull()
  })
})
