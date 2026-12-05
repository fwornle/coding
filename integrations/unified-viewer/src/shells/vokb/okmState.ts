// The OKM state VOKB kept in its Redux graph slice that the S5 plug-ins share
// (OKM viewer store/slices/graphSlice.ts + intents/graphIntents.ts):
//   - trending patterns (loadTrendingPatterns(10) on mount) → a react-query
//     query, read by the rail's Trending panel and Issue Triage;
//   - correlations + correlationsLoading (runCorrelations) → a small store,
//     because they are the result of a write action, not of a fetch;
//   - the graph reload VOKB dispatched after an ingest or a snapshot restore
//     (loadGraph + loadStats + loadTrendingPatterns) → query invalidation.
// The active snapshot is not kept here: VOKB copied it from /stats on every
// stats load, so the stats query is already its source.

import { useMemo } from 'react'
import { useQuery, type QueryClient } from '@tanstack/react-query'
import { create } from 'zustand'
import { entityIdOf, type ApiClient } from '@/api/ApiClient'
import type { System } from '@/config/system-endpoints'
import { ENTITIES_KEY, ONTOLOGY_KEY, RELATIONS_KEY } from '@/graph/useGraphData'
import { statsQueryKey } from '@/panels/useViewerStats'
import { Logger } from '@/lib/logging'
import { OkmClient, type Correlation, type TrendingPattern } from './okmClient'

const LogCategories = Logger.Categories

/** One OkmClient per API base (VOKB used a module singleton). */
export function useOkmClient(apiClient: ApiClient): OkmClient {
  return useMemo(() => new OkmClient(apiClient.base), [apiClient])
}

const TRENDING_KEY = 'okm-trending'

/** VOKB's loadTrendingPatterns(10): fetched once, refreshed by reloadOkmGraph. */
export function useTrendingPatterns(apiClient: ApiClient): TrendingPattern[] {
  const client = useOkmClient(apiClient)
  const q = useQuery({
    queryKey: [TRENDING_KEY, apiClient.base],
    queryFn: () => client.getTrendingPatterns(10),
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  })
  return q.data ?? []
}

/** loadGraph + loadStats + loadTrendingPatterns, as VOKB dispatched after a write. */
export function reloadOkmGraph(queryClient: QueryClient, system: System, base: string): void {
  Logger.info(LogCategories.API, 'reloading OKM graph, stats and trending patterns')
  for (const key of [ENTITIES_KEY, RELATIONS_KEY, ONTOLOGY_KEY]) {
    void queryClient.invalidateQueries({ queryKey: [key, system] })
  }
  void queryClient.invalidateQueries({ queryKey: statsQueryKey(system, base) })
  void queryClient.invalidateQueries({ queryKey: [TRENDING_KEY, base] })
}

interface CorrelationState {
  correlations: Correlation[]
  correlationsLoading: boolean
  runCorrelations: (client: OkmClient) => Promise<void>
}

/** graphSlice's correlations half, with the runCorrelations thunk. */
export const useOkmCorrelations = create<CorrelationState>((set) => ({
  correlations: [],
  correlationsLoading: false,
  runCorrelations: async (client) => {
    set({ correlationsLoading: true })
    try {
      Logger.info(LogCategories.API, 'runCorrelations: triggering analysis')
      const result = await client.analyzeCorrelations()
      Logger.info(
        LogCategories.API,
        `runCorrelations: ${result.correlations.length} correlations, ${result.edgesCreated} edges created`,
      )
      // OKM ids may carry a layer prefix ("pattern:<uuid>"); the graph keys by id.
      const correlations = result.correlations.map((c) => ({
        ...c,
        source: entityIdOf(c.source),
        target: entityIdOf(c.target),
      }))
      set({ correlations, correlationsLoading: false })
    } catch (error) {
      Logger.error(LogCategories.API, 'runCorrelations: failed', error)
      set({ correlationsLoading: false })
    }
  },
}))
