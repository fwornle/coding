// VOKB's page layout (OKM viewer App.tsx + KnowledgeGraph/index.tsx), the
// okb profile's shell: left rail · (top bar over triage or graph) · right
// sidebar (Recent Entities, or the selected entity's details in graph mode).
// Under the viewer's NavBar, the same header VKB has: system switch, the
// Issue Triage / Knowledge Graph mode switch, theme and keyboard help.

import { useEffect, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import type { ShellProps } from '@/profiles/types'
import { useGraphData } from '@/graph/useGraphData'
import { OkbGraphCanvas } from '@/graph/okb/OkbGraphCanvas'
import { OkbOntologyMap } from '@/graph/okb/OkbOntologyMap'
import { useViewerStore } from '@/store/viewer-store'
import { NavBar } from '@/panels/NavBar'
import { VokbRail } from './VokbRail'
import { VokbTopBar } from './VokbTopBar'
import { RecentEntities } from './RecentEntities'
import { NodeDetails } from './NodeDetails'
import { useVokbNavigation } from './navigation'
import { IssueTriage } from './IssueTriage'
import { ChangesPanel } from '@/panels/ChangesPanel'
import { TrendingPanel } from './TrendingPanel'
import { CorrelationPanel } from './CorrelationPanel'
import { RcaOperationsPanel } from './RcaOperationsPanel'
import { LlmSettingsControl } from './LlmSettingsControl'
import { IngestionStats } from './IngestionStats'
import { LoggingControl } from './LoggingControl'
import { reloadOkmGraph, useOkmOntology } from './okmState'
import { Logger } from '@/lib/logging'

const HEADER_BUTTON =
  'text-xs px-1.5 py-0.5 border border-gray-300 dark:border-gray-600 rounded hover:bg-gray-50 dark:hover:bg-gray-700 flex items-center gap-1 text-gray-500 dark:text-gray-400'

function Centered({ children }: { children: React.ReactNode }) {
  return <div className="absolute inset-0 flex items-center justify-center">{children}</div>
}

export function VokbShell({ system, apiClient, onOpenHelpDialog }: ShellProps) {
  const { entities, ontology, isLoading, error } = useGraphData(apiClient, system)
  const queryClient = useQueryClient()
  const [loggingOpen, setLoggingOpen] = useState(false)
  const [llmSettingsOpen, setLlmSettingsOpen] = useState(false)
  const [statsOpen, setStatsOpen] = useState(false)
  const reload = () => reloadOkmGraph(queryClient, system, apiClient.base)
  const mode = useViewerStore((s) => s.mode)
  const theme = useViewerStore((s) => s.theme)
  const focalNodeId = useViewerStore((s) => s.focalNodeId)
  const ontologyClasses = ontology.map((c) => c.name)
  const hierarchy = useOkmOntology(apiClient)
  const vokbLevel = useViewerStore((s) => s.vokbLevel)
  const vokbFocusClass = useViewerStore((s) => s.vokbFocusClass)
  const setVokbFocusClass = useViewerStore((s) => s.setVokbFocusClass)

  // Every selection, whoever made it (canvas, search, Recent Entities, triage),
  // goes through VOKB's selectEntityByKey: history for Back / Forward, and a
  // tour stops when the selection leaves its sequence.
  useEffect(() => {
    useVokbNavigation.getState().selectEntityByKey(focalNodeId)
  }, [focalNodeId])

  const content = (() => {
    if (mode === 'triage') {
      return <IssueTriage apiClient={apiClient} system={system} />
    }
    if (mode === 'changes') {
      return <ChangesPanel apiClient={apiClient} system={system} />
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
    if (vokbLevel !== 'full') {
      return <OkbOntologyMap apiClient={apiClient} system={system} hierarchy={hierarchy} level={vokbLevel} />
    }
    return (
      <>
        {vokbFocusClass && (
          <div
            data-testid="vokb-focus-chip"
            className="absolute top-2 left-3 z-10 flex items-center gap-2 text-xs bg-white dark:bg-gray-800 border border-gray-300 dark:border-gray-600 rounded-full px-3 py-1 shadow-sm text-gray-700 dark:text-gray-200"
          >
            <span>Focus: <strong>{vokbFocusClass}</strong> and its direct neighbours, relations shown</span>
            <button
              type="button"
              aria-label="Clear focus"
              onClick={() => setVokbFocusClass(null)}
              className="text-gray-400 hover:text-gray-700 dark:hover:text-gray-200"
            >
              ✕
            </button>
          </div>
        )}
        <OkbGraphCanvas apiClient={apiClient} system={system} hierarchy={hierarchy} />
      </>
    )
  })()

  return (
    // color-scheme as in VOKB (index.css: html.dark → dark, otherwise normal). The
    // viewer's :root says 'light dark', which lets native checkboxes follow the OS
    // instead of the page theme (dark squares on a light page, light on dark).
    <div
      className="h-screen flex flex-col bg-gray-50 dark:bg-gray-900"
      style={{ colorScheme: theme === 'dark' ? 'dark' : 'normal' }}
      data-testid="vokb-shell"
    >
      <NavBar onOpenHelpDialog={onOpenHelpDialog} entities={entities} />
      <div className="flex flex-1 min-h-0 bg-gray-100 dark:bg-gray-900">
        <VokbRail
          apiClient={apiClient}
          entities={entities}
          ontologyClasses={ontologyClasses}
          hierarchy={hierarchy}
          headerButtons={
            <>
              <button
                data-testid="vokb-btn-llm"
                onClick={() => {
                  Logger.info(Logger.Categories.PANELS, 'Opening LLM settings modal')
                  setLlmSettingsOpen(true)
                }}
                className={HEADER_BUTTON}
                title="LLM provider & quality settings"
              >
                <span className="text-[10px]">LLM</span>
              </button>
              <button
                data-testid="vokb-btn-stats"
                onClick={() => {
                  Logger.info(Logger.Categories.PANELS, 'Opening ingestion stats modal')
                  setStatsOpen(true)
                }}
                className={HEADER_BUTTON}
                title="Ingestion run history & token stats"
              >
                <span className="text-[10px]">Stats</span>
              </button>
              <button
                data-testid="vokb-btn-logger"
                onClick={() => {
                  Logger.info(Logger.Categories.PANELS, 'Opening Logger configuration modal')
                  setLoggingOpen(true)
                }}
                className={HEADER_BUTTON}
              >
                <span className="font-mono text-[10px]">{'>_'}</span>
                <span className="text-[10px]">Logger</span>
              </button>
            </>
          }
          extraSections={
            <>
              <TrendingPanel apiClient={apiClient} />
              <CorrelationPanel apiClient={apiClient} system={system} />
              <RcaOperationsPanel apiClient={apiClient} onGraphReload={reload} />
            </>
          }
        />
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

      {/* Modals */}
      <LoggingControl isOpen={loggingOpen} onClose={() => setLoggingOpen(false)} />
      <LlmSettingsControl apiClient={apiClient} isOpen={llmSettingsOpen} onClose={() => setLlmSettingsOpen(false)} />
      <IngestionStats
        apiClient={apiClient}
        system={system}
        isOpen={statsOpen}
        onClose={() => setStatsOpen(false)}
        onGraphReload={() => {
          useViewerStore.getState().clearSelection()
          reload()
        }}
      />
    </div>
  )
}

export default VokbShell
