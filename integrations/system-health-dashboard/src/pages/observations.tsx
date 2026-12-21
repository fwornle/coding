import { useState, useEffect, useCallback, useRef } from 'react'
import { Eye, Filter, List, LayoutList } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { ScrollArea } from '@/components/ui/scroll-area'
import { ObservationCard } from '@/components/observation-card'
import type { Observation } from '@/components/observation-card'
import { ObservationFilters, getDefaultFilters } from '@/components/observation-filters'
import type { FilterState } from '@/components/observation-filters'
import { PaginationBar } from '@/components/pagination-bar'
import { RefreshButton } from '@/components/ui/refresh-button'
import { KnowledgeViewerButton } from '@/components/knowledge-viewer-link'
import { TimelineHeaderButton } from '@/components/timeline-link'
import { fetchJsonWithTimeout, ServiceFetchError } from '@/lib/fetch-with-timeout'

const API_PORT = process.env.SYSTEM_HEALTH_API_PORT || '3033'
const API_BASE_URL = `http://localhost:${API_PORT}`
const PAGE_SIZE = 50
const REFRESH_INTERVAL = 30_000
// Give up on a page of observations after this long and say which service did
// not answer, instead of showing the loading skeleton indefinitely.
const FETCH_TIMEOUT_MS = 10_000
const OBS_SERVICE = `The health API (localhost:${API_PORT})`

interface ObservationResponse {
  data: Observation[]
  total: number
  limit: number
  offset: number
  /** partial: obs-api answered from its recent window while older history
   *  was still loading (progressive hydration); `total` counts that window. */
  _metadata?: { partial?: boolean }
}

/** How soon to ask again after a partial answer: the history finishes
 *  loading in the background within seconds of obs-api starting. */
const PARTIAL_RETRY_MS = 2_000

function buildQueryString(filters: FilterState, page: number): string {
  const params = new URLSearchParams()
  params.set('limit', String(PAGE_SIZE))
  params.set('offset', String((page - 1) * PAGE_SIZE))

  if (filters.agents.length > 0 && filters.agents.length < 4) {
    filters.agents.forEach(a => params.append('agent', a))
  }
  if (filters.from) params.set('from', filters.from)
  if (filters.to) params.set('to', filters.to.includes('T') ? filters.to : `${filters.to}T23:59:59.999Z`)
  if (filters.project) params.set('project', filters.project)
  if (filters.q) params.set('q', filters.q)
  if (filters.hideLow) params.set('quality', 'high,normal')
  if (filters.hideProgress) params.set('excludeKind', 'progress')

  return params.toString()
}

function hasActiveFilters(filters: FilterState): boolean {
  const defaults = getDefaultFilters()
  return (
    filters.agents.length !== defaults.agents.length ||
    filters.project !== '' ||
    filters.q !== ''
  )
}

export function ObservationsPage() {
  const [filters, setFilters] = useState<FilterState>(getDefaultFilters())
  const [observations, setObservations] = useState<Observation[]>([])
  const [total, setTotal] = useState(0)
  const [page, setPage] = useState(1)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [fetching, setFetching] = useState(false)
  const [expandedId, setExpandedId] = useState<string | null>(null)
  const [sidebarOpen, setSidebarOpen] = useState(false)
  const [compact, setCompact] = useState(true)
  const intervalRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const contentRef = useRef<HTMLDivElement>(null)

  const fetchObservations = useCallback(async (f: FilterState, p: number, isAutoRefresh = false) => {
    if (!isAutoRefresh) setLoading(true)
    setFetching(true)
    setError(null)

    try {
      const qs = buildQueryString(f, p)
      const data = await fetchJsonWithTimeout<ObservationResponse>(`${API_BASE_URL}/api/observations?${qs}`, {
        service: OBS_SERVICE, timeoutMs: FETCH_TIMEOUT_MS,
      })
      setObservations(data.data || [])
      setTotal(data.total || 0)
      if (data._metadata?.partial) {
        setTimeout(() => { void fetchObservations(f, p, true) }, PARTIAL_RETRY_MS)
      }
    } catch (err) {
      // The health API forwards to obs-api (:12436) on the host; a timeout or a
      // 502 there is usually obs-api busy or restarting, which its log names
      // ("event loop blocked …" in /private/tmp/obs-api.log).
      const why = err instanceof ServiceFetchError ? err.message : `${OBS_SERVICE} failed: ${String(err)}`
      setError(`Failed to load observations — ${why}. It reads from obs-api (127.0.0.1:12436).`)
      if (!isAutoRefresh) {
        setObservations([])
        setTotal(0)
      }
    } finally {
      setLoading(false)
      setFetching(false)
    }
  }, [])

  // Initial load
  useEffect(() => {
    fetchObservations(filters, page)
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  // Auto-refresh polling — recompute 'to' date so the window doesn't go stale overnight
  useEffect(() => {
    intervalRef.current = setInterval(() => {
      const freshTo = new Date().toISOString().split('T')[0]
      const refreshFilters = { ...filters, to: freshTo }
      fetchObservations(refreshFilters, page, true)
    }, REFRESH_INTERVAL)

    return () => {
      if (intervalRef.current) clearInterval(intervalRef.current)
    }
  }, [filters, page, fetchObservations])

  // Refetch immediately when the tab regains focus/visibility. setInterval is
  // throttled in background tabs and frozen during system sleep, so the 30s poll
  // alone leaves the view stale (showing last-session data) until the next tick
  // after you return — this catches it up the moment the tab is foregrounded.
  useEffect(() => {
    const refetchIfVisible = () => {
      if (document.visibilityState !== 'visible') return
      const freshTo = new Date().toISOString().split('T')[0]
      fetchObservations({ ...filters, to: freshTo }, page, true)
    }
    document.addEventListener('visibilitychange', refetchIfVisible)
    window.addEventListener('focus', refetchIfVisible)
    return () => {
      document.removeEventListener('visibilitychange', refetchIfVisible)
      window.removeEventListener('focus', refetchIfVisible)
    }
  }, [filters, page, fetchObservations])

  // Close expanded card on ESC
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && expandedId) {
        setExpandedId(null)
      }
    }
    document.addEventListener('keydown', handleKeyDown)
    return () => document.removeEventListener('keydown', handleKeyDown)
  }, [expandedId])

  // Close expanded card on click outside any card
  const handleContentClick = useCallback((e: React.MouseEvent) => {
    if (!expandedId) return
    const target = e.target as HTMLElement
    if (!target.closest('[data-observation-card]')) {
      setExpandedId(null)
    }
  }, [expandedId])

  const handleApplyFilters = (newFilters: FilterState) => {
    setPage(1)
    setFilters(newFilters)
    setSidebarOpen(false)
    fetchObservations(newFilters, 1)
  }

  const handlePageChange = (newPage: number) => {
    setPage(newPage)
    setExpandedId(null)
    fetchObservations(filters, newPage)
  }

  const handleRefresh = () => fetchObservations(filters, page)

  const handleToggle = (id: string) => {
    setExpandedId(prev => (prev === id ? null : id))
  }

  const totalPages = Math.ceil(total / PAGE_SIZE)
  const isFiltered = hasActiveFilters(filters)

  return (
    <div className="flex flex-col h-[calc(100vh-3rem)]">
      {/* Header */}
      <div className="flex items-center justify-between px-6 py-4 border-b border-border">
        <h1 className="text-xl font-semibold">Observations</h1>
        <div className="flex items-center gap-2">
          <KnowledgeViewerButton />
          <TimelineHeaderButton />
          <Button
            variant="ghost"
            size="sm"
            onClick={() => setCompact(c => !c)}
            aria-label="Toggle compact view"
            title={compact ? 'Normal view' : 'Compact view'}
          >
            {compact ? <LayoutList className="h-4 w-4" /> : <List className="h-4 w-4" />}
          </Button>
          <RefreshButton variant="ghost" iconOnly label="Refresh observations" onRefresh={handleRefresh} busy={fetching} />
          {/* Mobile filter toggle */}
          <Button
            variant="ghost"
            size="sm"
            className="lg:hidden"
            onClick={() => setSidebarOpen(!sidebarOpen)}
          >
            <Filter className="h-4 w-4" />
          </Button>
        </div>
      </div>

      {/* Body */}
      <div className="flex flex-1 overflow-hidden">
        {/* Sidebar - desktop always visible, mobile toggleable */}
        <aside
          className={`w-[280px] shrink-0 border-r border-border overflow-y-auto ${
            sidebarOpen ? 'block' : 'hidden'
          } lg:block`}
        >
          <ObservationFilters filters={filters} onApply={handleApplyFilters} />
        </aside>

        {/* Content area */}
        <div className="flex-1 flex flex-col overflow-hidden" style={{ marginLeft: '0' }} ref={contentRef} onClick={handleContentClick}>
          {/* Error state */}
          {error && (
            <div className="px-6 pt-4">
              <Alert variant="destructive">
                <AlertDescription>
                  {error}
                  <Button variant="ghost" size="sm" className="ml-2" onClick={handleRefresh}>
                    Retry
                  </Button>
                </AlertDescription>
              </Alert>
            </div>
          )}

          {/* Loading state */}
          {loading && !error && (
            <div className="px-6 py-4 space-y-3">
              {[1, 2, 3].map(i => (
                <div key={i} className="h-16 w-full rounded-lg bg-muted animate-pulse" />
              ))}
            </div>
          )}

          {/* Empty state */}
          {!loading && !error && observations.length === 0 && (
            <div className="flex-1 flex items-center justify-center">
              <div className="text-center space-y-3">
                <Eye className="h-12 w-12 text-muted-foreground mx-auto" />
                <h2 className="text-lg font-medium">
                  {isFiltered ? 'No matching observations' : 'No observations yet'}
                </h2>
                <p className="text-sm text-muted-foreground max-w-sm">
                  {isFiltered
                    ? 'Try adjusting the filters or search terms to find what you are looking for.'
                    : 'Observations will appear here as coding sessions generate them. Start a session with `coding --claude` to begin.'}
                </p>
              </div>
            </div>
          )}

          {/* Observation list */}
          {!loading && observations.length > 0 && (
            <>
              <ScrollArea className="flex-1">
                <div className={`px-6 py-4 ${compact ? 'space-y-1' : 'space-y-2'}`}>
                  {observations.map(obs => (
                    <div key={obs.id} data-observation-card>
                      <ObservationCard
                        observation={obs}
                        isExpanded={expandedId === obs.id}
                        onToggle={() => handleToggle(obs.id)}
                        compact={compact}
                      />
                    </div>
                  ))}
                </div>
              </ScrollArea>
              <div className="border-t border-border px-6">
                <PaginationBar
                  currentPage={page}
                  totalPages={totalPages}
                  onPageChange={handlePageChange}
                />
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  )
}
