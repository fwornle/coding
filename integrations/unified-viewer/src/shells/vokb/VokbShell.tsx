// VOKB's page layout (OKM viewer App.tsx + KnowledgeGraph/index.tsx), the
// okb profile's shell: left rail · (top bar over triage or graph) · right
// sidebar (Recent Entities, or the selected entity's details in graph mode).
// Below the slim system bar that keeps VKB reachable (decision 2026-12-05).

import { lazy, Suspense, useEffect } from 'react'
import type { ShellSlotProps } from '@/profiles/types'
import { useGraphData } from '@/graph/useGraphData'
import { OkbGraphCanvas } from '@/graph/okb/OkbGraphCanvas'
import { useViewerStore } from '@/store/viewer-store'
import { SystemSwitchBar } from '@/panels/SystemSwitchBar'
import { VokbRail } from './VokbRail'
import { VokbTopBar } from './VokbTopBar'
import { RecentEntities } from './RecentEntities'
import { NodeDetails } from './NodeDetails'
import { useVokbNavigation } from './navigation'

const IssueTriageView = lazy(() => import('@/routes/IssueTriageView'))

function Centered({ children }: { children: React.ReactNode }) {
  return <div className="absolute inset-0 flex items-center justify-center">{children}</div>
}

export function VokbShell({ system, apiClient }: ShellSlotProps) {
  const { entities, relations, ontology, isLoading, error } = useGraphData(apiClient, system)
  const mode = useViewerStore((s) => s.mode)
  const focalNodeId = useViewerStore((s) => s.focalNodeId)
  const ontologyClasses = ontology.map((c) => c.name)

  // Every selection, whoever made it (canvas, search, Recent Entities, triage),
  // goes through VOKB's selectEntityByKey: history for Back / Forward, and a
  // tour stops when the selection leaves its sequence.
  useEffect(() => {
    useVokbNavigation.getState().selectEntityByKey(focalNodeId)
  }, [focalNodeId])

  const content = (() => {
    if (mode === 'triage') {
      return (
        <Suspense fallback={<Centered><p className="text-gray-500">Loading triage…</p></Centered>}>
          <IssueTriageView entities={entities} relations={relations} />
        </Suspense>
      )
    }
    if (isLoading) {
      return (
        <Centered>
          <div className="text-center">
            <div className="inline-block animate-spin rounded-full h-12 w-12 border-b-2 border-blue-600" />
            <p className="mt-4 text-gray-600 dark:text-gray-400">Loading graph data...</p>
          </div>
        </Centered>
      )
    }
    if (error) {
      return (
        <Centered>
          <div className="text-center text-red-600 dark:text-red-400">
            <p className="text-lg font-semibold">Error</p>
            <p className="mt-2">{error.message}</p>
            <button
              onClick={() => window.location.reload()}
              className="mt-4 px-4 py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700 text-sm font-medium"
            >
              Retry
            </button>
          </div>
        </Centered>
      )
    }
    if (entities.length === 0) {
      return (
        <Centered>
          <div className="text-center text-gray-400 dark:text-gray-500">
            <p className="text-lg">No data to display</p>
            <p className="mt-2 text-sm">Start the OKB server and ingest data to see the graph</p>
          </div>
        </Centered>
      )
    }
    return <OkbGraphCanvas apiClient={apiClient} system={system} />
  })()

  return (
    // color-scheme 'normal' as in VOKB: the viewer's :root says 'light dark', which
    // lets native checkboxes follow the OS (dark squares on a light page).
    <div className="h-screen flex flex-col bg-gray-50 dark:bg-gray-900" style={{ colorScheme: 'normal' }} data-testid="vokb-shell">
      <SystemSwitchBar />
      <div className="flex flex-1 min-h-0 bg-gray-100 dark:bg-gray-900">
        <VokbRail apiClient={apiClient} entities={entities} ontologyClasses={ontologyClasses} />
        <div className="flex-1 flex flex-col min-w-0">
          <VokbTopBar apiClient={apiClient} system={system} />
          <div className="flex-1 relative bg-gray-50 dark:bg-gray-900" data-testid="viewer-canvas">
            {content}
          </div>
        </div>
        {mode === 'kg' && (
          focalNodeId ? (
            <div
              data-testid="vokb-entity-details"
              className="w-96 bg-white dark:bg-gray-800 border-l border-gray-200 dark:border-gray-700 overflow-hidden flex-shrink-0"
            >
              <NodeDetails apiClient={apiClient} system={system} />
            </div>
          ) : (
            <RecentEntities entities={entities} />
          )
        )}
      </div>
    </div>
  )
}

export default VokbShell
