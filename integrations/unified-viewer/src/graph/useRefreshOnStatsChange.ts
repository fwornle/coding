// Refetch the graph when the server says it changed.
//
// The live stream (`/api/v1/stream`) carries ONLY the stats payload, every
// 10s. An open tab's StatsBar counted the change while its graph, history
// and detail panels kept whatever they loaded — an entity deleted after the
// page loaded stayed on screen (and in History) until a reload (2026-12-18).
//
// This watches the shared stats cache (the 30s poll, plus the SSE frames
// StatsBar writes into the same key) and invalidates the entities and
// relations queries when the graph's fingerprint moves. Throttled: the coding
// graph is ~18MB and `lastUpdated` moves on every write, so at most one
// refresh per THROTTLE_MS, with a trailing one so the last change is never
// lost. Mounted ONCE per viewer (ViewerCore), not in useGraphData, which has
// a dozen callers. An unchanged refetch does not disturb the canvas:
// react-query's structural sharing keeps the old references.

import { useEffect, useRef } from 'react'
import { useQueryClient } from '@tanstack/react-query'

import type { ApiClient } from '@/api/ApiClient'
import type { System } from '@/config/system-endpoints'
import { useViewerStats } from '@/panels/useViewerStats'
import type { ViewerStats } from '@/panels/StatsBar'
import { ENTITIES_KEY, RELATIONS_KEY } from './useGraphData'

export const THROTTLE_MS = 30_000

/** What "the graph changed" means: counts or the last-write stamp moved. */
export function statsFingerprint(stats: Pick<ViewerStats, 'nodeCount' | 'edgeCount' | 'lastUpdated'> | null | undefined): string | null {
  if (!stats) return null
  return `${stats.nodeCount}|${stats.edgeCount}|${stats.lastUpdated ?? ''}`
}

export function useRefreshOnStatsChange(apiClient: ApiClient, system: System): void {
  const queryClient = useQueryClient()
  const { data } = useViewerStats(apiClient, system)
  const fingerprint = statsFingerprint(data)

  const seen = useRef<string | null>(null)
  const lastRun = useRef(0)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    if (fingerprint === null) return
    // The first fingerprint is the state the graph was loaded against.
    if (seen.current === null) {
      seen.current = fingerprint
      lastRun.current = Date.now()
      return
    }
    if (fingerprint === seen.current) return
    seen.current = fingerprint

    const refresh = () => {
      timer.current = null
      lastRun.current = Date.now()
      void queryClient.invalidateQueries({ queryKey: [ENTITIES_KEY, system] })
      void queryClient.invalidateQueries({ queryKey: [RELATIONS_KEY, system] })
    }
    if (timer.current !== null) return // a trailing refresh is already due
    const wait = THROTTLE_MS - (Date.now() - lastRun.current)
    if (wait <= 0) refresh()
    else timer.current = setTimeout(refresh, wait)
  }, [fingerprint, queryClient, system])

  useEffect(() => () => {
    if (timer.current !== null) clearTimeout(timer.current)
  }, [])
}
