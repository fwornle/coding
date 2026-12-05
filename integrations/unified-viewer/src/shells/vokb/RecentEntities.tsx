// VOKB's right sidebar when nothing is selected (OKM viewer
// KnowledgeGraph/HistorySidebar.tsx): the 50 most recently updated entities.

import { useMemo } from 'react'
import type { Entity } from '@/graph/types'
import { entityDomain, entityLayer } from '@/graph/okb/visibility'
import { useViewerStore } from '@/store/viewer-store'

export function formatRelativeTime(timestamp?: string, now = new Date()): string {
  if (!timestamp) return 'Unknown'
  const date = new Date(timestamp)
  if (Number.isNaN(date.getTime())) return 'Invalid date'
  const diffMs = now.getTime() - date.getTime()
  const mins = Math.floor(diffMs / 60000)
  const hours = Math.floor(diffMs / 3600000)
  const days = Math.floor(diffMs / 86400000)
  if (mins < 1) return 'Just now'
  if (mins < 60) return `${mins}m ago`
  if (hours < 24) return `${hours}h ago`
  if (days < 7) return `${days}d ago`
  return date.toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: date.getFullYear() !== now.getFullYear() ? 'numeric' : undefined,
  })
}

function layerBadge(layer: string): string {
  if (layer === 'evidence') return 'bg-blue-100 text-blue-800 dark:bg-blue-900 dark:text-blue-200'
  if (layer === 'pattern') return 'bg-amber-100 text-amber-800 dark:bg-amber-900 dark:text-amber-200'
  return 'bg-gray-100 text-gray-800 dark:bg-gray-700 dark:text-gray-200'
}

export function RecentEntities({ entities }: { entities: readonly Entity[] }) {
  const items = useMemo(
    () =>
      [...entities]
        .sort((a, b) => (b.updatedAt || b.createdAt || '').localeCompare(a.updatedAt || a.createdAt || ''))
        .slice(0, 50),
    [entities],
  )
  return (
    <div
      data-testid="vokb-recent-entities"
      className="w-80 bg-gray-50 dark:bg-gray-800 border-l border-gray-200 dark:border-gray-700 overflow-y-auto flex-shrink-0"
    >
      <div className="sticky top-0 bg-white dark:bg-gray-800 border-b border-gray-200 dark:border-gray-700 px-4 py-3 z-10">
        <h2 className="text-lg font-semibold text-gray-800 dark:text-gray-100">Recent Entities</h2>
        <p className="text-xs text-gray-600 dark:text-gray-400 mt-1">
          {items.length} entit{items.length !== 1 ? 'ies' : 'y'}
        </p>
      </div>
      <div className="p-2 space-y-1">
        {items.length === 0 ? (
          <div className="text-center py-8 text-sm text-gray-500 dark:text-gray-400">
            <p>No entities found</p>
            <p className="text-xs mt-1">Ingest data to populate the graph</p>
          </div>
        ) : (
          items.map((e) => {
            const layer = entityLayer(e)
            const domain = entityDomain(e)
            return (
              <button
                key={e.id}
                onClick={() =>
                  useViewerStore.getState().setSelection({
                    nodeIds: new Set<string>([e.id]),
                    bucketKeys: new Set<string>(),
                    focal: { nodeId: e.id, bucketKey: null },
                    highlightedRowKey: e.id,
                    source: 'history',
                  })
                }
                className="w-full text-left bg-white dark:bg-gray-700 hover:bg-blue-50 dark:hover:bg-gray-600 border border-gray-200 dark:border-gray-600 rounded-lg p-3 transition-colors group"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="flex-1 min-w-0">
                    <h3 className="font-medium text-sm text-gray-900 dark:text-gray-100 truncate group-hover:text-blue-600 dark:group-hover:text-blue-400">
                      {e.name}
                    </h3>
                    <p className="text-xs text-gray-600 dark:text-gray-400 mt-0.5 truncate">{e.entityType}</p>
                  </div>
                  <span className={`flex-shrink-0 text-xs px-2 py-0.5 rounded-full font-medium ${layerBadge(layer)}`}>{layer}</span>
                </div>
                {e.ontologyClass && (
                  <div className="mt-1">
                    <span className="text-xs px-1.5 py-0.5 rounded bg-purple-100 text-purple-700 dark:bg-purple-900 dark:text-purple-300">
                      {e.ontologyClass}
                    </span>
                  </div>
                )}
                <div className="flex items-center justify-between mt-2 text-xs text-gray-500 dark:text-gray-400">
                  <span className="flex items-center gap-1">
                    <svg className="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" />
                    </svg>
                    {formatRelativeTime(e.updatedAt || e.createdAt)}
                  </span>
                  {domain !== 'general' && <span className="text-xs font-medium text-gray-600 dark:text-gray-400">{domain}</span>}
                </div>
              </button>
            )
          })
        )}
      </div>
    </div>
  )
}
