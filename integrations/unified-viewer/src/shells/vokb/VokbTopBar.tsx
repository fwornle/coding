// VOKB's stats strip over the graph (OKM viewer KnowledgeGraph/index.tsx): the
// OKM stats and LIVE (or the active snapshot). The Issue Triage / Knowledge
// Graph switch lives in the NavBar. Stats come from the shared stats query
// (panels/useViewerStats), polled every 30 s.

import type { ApiClient } from '@/api/ApiClient'
import type { System } from '@/config/system-endpoints'
import { useViewerStats } from '@/panels/useViewerStats'

interface OkmStats {
  nodes?: number
  edges?: number
  evidenceCount?: number
  patternCount?: number
  orphanCount?: number
  connectivity?: number
  activeSnapshot?: { hash: string; message: string } | null
}

const SEP = <span className="text-xs text-gray-400 dark:text-gray-500">|</span>

export function VokbTopBar({ apiClient, system }: { apiClient: ApiClient; system: System }) {
  const statsQ = useViewerStats(apiClient, system)
  const stats = statsQ.data as OkmStats | undefined

  return (
    <div
      data-testid="vokb-top-bar"
      className="bg-white dark:bg-gray-800 border-b border-gray-200 dark:border-gray-700 px-6 py-3 flex items-center justify-end min-h-[45px]"
    >
      {stats && (
        <div className="flex items-center gap-3" data-testid="vokb-stats">
          <span className="text-xs font-medium text-gray-700 dark:text-gray-300">{stats.nodes ?? 0} nodes</span>
          {SEP}
          <span className="text-xs font-medium text-gray-700 dark:text-gray-300">{stats.edges ?? 0} edges</span>
          {SEP}
          <span className="text-xs text-blue-600 dark:text-blue-400" title="Evidence-layer entities">{stats.evidenceCount ?? 0} evidence</span>
          <span className="text-xs text-amber-600 dark:text-amber-400" title="Pattern-layer entities">{stats.patternCount ?? 0} patterns</span>
          {(stats.orphanCount ?? 0) > 0 && (
            <>
              {SEP}
              <span className="text-xs text-red-500 dark:text-red-400" title="Disconnected nodes with no edges">{stats.orphanCount} orphans</span>
            </>
          )}
          {(stats.connectivity ?? 0) > 0 && (
            <>
              {SEP}
              <span className="text-xs text-green-600 dark:text-green-400" title="Fraction of nodes in the main connected component">
                {Math.round((stats.connectivity ?? 0) * 100)}% connected
              </span>
            </>
          )}
          {SEP}
          {stats.activeSnapshot ? (
            <span
              className="text-xs px-2 py-0.5 rounded-full bg-amber-100 dark:bg-amber-900/30 text-amber-700 dark:text-amber-400 font-mono"
              title={`Viewing snapshot ${stats.activeSnapshot.hash.slice(0, 7)} — ${stats.activeSnapshot.message}`}
            >
              @ {stats.activeSnapshot.hash.slice(0, 7)} &middot;{' '}
              {stats.activeSnapshot.message.length > 30 ? stats.activeSnapshot.message.slice(0, 30) + '…' : stats.activeSnapshot.message}
            </span>
          ) : (
            <span className="text-xs flex items-center gap-1 text-green-600 dark:text-green-400" title="Viewing latest KB data">
              <span className="w-1.5 h-1.5 rounded-full bg-green-500 inline-block animate-pulse" />
              LIVE
            </span>
          )}
        </div>
      )}
    </div>
  )
}
