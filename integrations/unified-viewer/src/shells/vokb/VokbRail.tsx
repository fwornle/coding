// VOKB's left rail, ported from the original VOKB (OKM viewer/src/components:
// KnowledgeGraph/index.tsx header card, Filters/{SearchFilter, LayerFilter,
// DomainFilter, OntologyFilter, LegendPanel}.tsx) onto the unified store.
// Markup and classes are VOKB's. Two deliberate differences:
//   - Layer / Domain toggles use the store's fixed semantics (unchecking one
//     item unchecks only that item; unchecking the last hides everything).
//     VOKB's own toggle narrowed "all" down to the one clicked item.
//   - The Ontology tree's class toggles and group all | none work the same way
//     (../../panels/filters/ontology-selection). In VOKB a group's "none" did
//     nothing while every class was selected.
//   - A search hit selects the entity: OKM's /search prefixes ids with the
//     layer ("pattern:<uuid>"), which VOKB passed through and so selected
//     nothing.
// The plug-in sections (header buttons, Trending, Correlations, RCA) mount in
// plan step S5 through `extraSections`.

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import { entityIdOf, type ApiClient, type SearchResult } from '@/api/ApiClient'
import type { Entity } from '@/graph/types'
import { useViewerStore } from '@/store/viewer-store'
import { Logger } from '@/lib/logging'
import { entityDomain, entityLayer } from '@/graph/okb/visibility'
import { deselectClasses, isClassSelected, selectClasses, toggleClass } from '@/panels/filters/ontology-selection'
import { categoryColor, groupClassesByCategory, type OntologyHierarchy, type VokbLevel } from '@/graph/okb/ontologyLevels'

const CARD = 'bg-white dark:bg-gray-800 rounded-lg shadow p-2'
const COUNT = 'text-[10px] text-gray-500 dark:text-gray-400 bg-gray-100 dark:bg-gray-700 px-1.5 py-0.5 rounded'

function selectEntity(id: string) {
  useViewerStore.getState().setSelection({
    nodeIds: new Set<string>([id]),
    bucketKeys: new Set<string>(),
    focal: { nodeId: id, bucketKey: null },
    highlightedRowKey: id,
    source: 'history',
  })
}

// ── Header card ──────────────────────────────────────────────────────────

function HeaderCard({ apiClient, buttons }: { apiClient: ApiClient; buttons?: ReactNode }) {
  const health = useQuery({
    queryKey: ['health', apiClient.base],
    queryFn: () => apiClient.health(),
    refetchInterval: 30_000,
  })
  return (
    <div className="bg-white dark:bg-gray-700 rounded-lg shadow dark:shadow-gray-900 p-2" data-testid="vokb-header-card">
      <div className="flex items-center justify-between">
        <h1 className="text-base font-bold text-gray-800 dark:text-gray-100">VOKB</h1>
        {buttons && <div className="flex gap-1">{buttons}</div>}
      </div>
      <p className="text-xs text-gray-600 dark:text-gray-400 mt-0.5">
        {health.data ? 'Server Connected' : 'Server Unavailable'}
      </p>
    </div>
  )
}

// ── Search ───────────────────────────────────────────────────────────────

function SearchFilter({ apiClient }: { apiClient: ApiClient }) {
  const searchTerm = useViewerStore((s) => s.searchQuery)
  const setSearch = useViewerStore((s) => s.setSearch)
  const [results, setResults] = useState<SearchResult[]>([])
  const [showResults, setShowResults] = useState(false)
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const handleChange = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const value = e.target.value
    setSearch(value)
    if (debounceRef.current) clearTimeout(debounceRef.current)
    if (value.length < 2) {
      setResults([])
      setShowResults(false)
      return
    }
    debounceRef.current = setTimeout(async () => {
      try {
        setResults(await apiClient.search(value, 10))
        setShowResults(true)
      } catch {
        setResults([])
      }
    }, 300)
  }, [apiClient, setSearch])

  const handleClear = useCallback(() => {
    setSearch('')
    setResults([])
    setShowResults(false)
  }, [setSearch])

  useEffect(() => () => {
    if (debounceRef.current) clearTimeout(debounceRef.current)
  }, [])

  return (
    <div className={CARD} data-testid="vokb-search">
      <h3 className="text-xs font-semibold text-gray-700 dark:text-gray-300 mb-1.5">Search</h3>
      <div className="relative">
        <input
          type="text"
          value={searchTerm}
          onChange={handleChange}
          onFocus={() => results.length > 0 && setShowResults(true)}
          onBlur={() => { setTimeout(() => setShowResults(false), 200) }}
          autoComplete="off"
          placeholder="Search entities..."
          className="w-full px-2 py-1.5 text-xs border border-gray-300 dark:border-gray-600 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500 bg-white dark:bg-gray-700 text-gray-900 dark:text-gray-100 placeholder-gray-400 dark:placeholder-gray-500"
        />
        {searchTerm && (
          <button
            onClick={handleClear}
            className="absolute right-1.5 top-1/2 transform -translate-y-1/2 text-gray-400 hover:text-gray-600 dark:hover:text-gray-300 text-sm"
            aria-label="Clear search"
          >
            x
          </button>
        )}
        {showResults && results.length > 0 && (
          <div className="absolute z-50 mt-1 w-full bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-600 rounded-md shadow-lg max-h-48 overflow-y-auto">
            {results.map((r) => (
              <button
                key={r.nodeId}
                onClick={() => { selectEntity(entityIdOf(r.nodeId)); setShowResults(false) }}
                className="w-full text-left px-3 py-2 text-xs hover:bg-blue-50 dark:hover:bg-gray-700 border-b border-gray-100 dark:border-gray-700 last:border-0"
              >
                <div className="font-medium text-gray-900 dark:text-gray-100">{r.name}</div>
                <div className="text-gray-500 dark:text-gray-400 flex gap-2">
                  <span>{r.entityType}</span>
                  <span className={r.layer === 'evidence' ? 'text-blue-600' : 'text-amber-600'}>{r.layer}</span>
                </div>
              </button>
            ))}
          </div>
        )}
      </div>
      <p className="text-[10px] text-gray-500 dark:text-gray-400 mt-1 leading-tight">
        Min 2 characters. Matching nodes are highlighted in the graph.
      </p>
    </div>
  )
}

// ── Layer / Domain ───────────────────────────────────────────────────────

function CheckGroup({
  title, testId, items, selected, counts, onToggle,
}: {
  title: string
  testId: string
  items: readonly { value: string; label: string; colorClass?: string }[]
  selected: readonly string[]
  counts: Record<string, number>
  onToggle: (v: string) => void
}) {
  const [collapsed, setCollapsed] = useState(false)
  const isSelected = (v: string) => selected.length === 0 || selected.includes(v)
  return (
    <div className={CARD} data-testid={testId}>
      <button
        onClick={() => setCollapsed(!collapsed)}
        className="w-full flex items-center justify-between text-xs font-semibold text-gray-700 dark:text-gray-300 mb-1"
      >
        <span>{title}</span>
        <span className={`transform transition-transform ${collapsed ? '' : 'rotate-90'}`}>&gt;</span>
      </button>
      {!collapsed && (
        <div className="space-y-1">
          {items.map(({ value, label, colorClass }) => (
            <label key={value} className="flex items-center space-x-2 cursor-pointer hover:bg-gray-50 dark:hover:bg-gray-700 p-1 rounded">
              <input
                type="checkbox"
                checked={isSelected(value)}
                onChange={() => onToggle(value)}
                className="rounded text-blue-600 focus:ring-blue-500 w-3 h-3"
              />
              <span className={`text-xs flex-1 ${colorClass ?? 'text-gray-700 dark:text-gray-300'}`}>{label}</span>
              <span className={COUNT}>{counts[value] || 0}</span>
            </label>
          ))}
        </div>
      )}
    </div>
  )
}

const LAYERS = [
  { value: 'evidence', label: 'Evidence', colorClass: 'text-blue-600' },
  { value: 'pattern', label: 'Pattern', colorClass: 'text-amber-600' },
] as const

const DOMAIN_LABELS: Record<string, string> = { raas: 'RaaS', kpifw: 'KPI-FW', rdq: 'RDQ', general: 'General' }

/** Domains from the ontology files (business classes carry no domain of their own) plus "general". */
function domainItems(h: OntologyHierarchy | undefined): Array<{ value: string; label: string }> {
  const fromOntology = (h?.domains ?? ['raas', 'kpifw']).filter((d) => d !== 'business' && d !== 'upper')
  return [...fromOntology, 'general'].map((d) => ({ value: d, label: DOMAIN_LABELS[d] ?? d }))
}

function countBy(entities: readonly Entity[], key: (e: Entity) => string | undefined): Record<string, number> {
  const map: Record<string, number> = {}
  for (const e of entities) {
    const k = key(e)
    if (k) map[k] = (map[k] || 0) + 1
  }
  return map
}

// ── Ontology ─────────────────────────────────────────────────────────────

function GroupHeader({
  label, sub, collapsed, onToggle, onAll, onNone,
}: { label: string; sub?: boolean; collapsed: boolean; onToggle: () => void; onAll: () => void; onNone: () => void }) {
  return (
    <div className={sub ? 'flex items-center justify-between pl-3 pr-1 mb-0.5 mt-0.5' : 'flex items-center justify-between px-1 mb-0.5'}>
      <button
        onClick={onToggle}
        className={sub
          ? 'text-[9px] font-medium text-gray-400 dark:text-gray-500 tracking-wide flex items-center gap-1 hover:text-gray-600 dark:hover:text-gray-300'
          : 'text-[10px] font-semibold text-gray-500 dark:text-gray-400 uppercase tracking-wide flex items-center gap-1 hover:text-gray-700 dark:hover:text-gray-300'}
      >
        <span className={`transform transition-transform ${sub ? 'text-[7px]' : 'text-[8px]'} ${collapsed ? '' : 'rotate-90'}`}>&#9654;</span>
        {label}
      </button>
      <div className="flex gap-1">
        <button onClick={(e) => { e.stopPropagation(); onAll() }} className="text-[9px] text-gray-400 dark:text-gray-500 hover:text-gray-600 dark:hover:text-gray-300">all</button>
        <span className="text-[9px] text-gray-300 dark:text-gray-600">|</span>
        <button onClick={(e) => { e.stopPropagation(); onNone() }} className="text-[9px] text-gray-400 dark:text-gray-500 hover:text-gray-600 dark:hover:text-gray-300">none</button>
      </div>
    </div>
  )
}

function OntologyFilter({ entities, available, hierarchy }: { entities: readonly Entity[]; available: readonly string[]; hierarchy?: OntologyHierarchy }) {
  const selected = useViewerStore((s) => s.selectedOntologyClasses)
  const setSelected = useViewerStore((s) => s.setSelectedOntologyClasses)
  const [open, setOpen] = useState<Record<string, boolean>>({ all: true })
  const flip = (k: string) => setOpen((o) => ({ ...o, [k]: !o[k] }))

  const counts = useMemo(() => countBy(entities, (e) => e.ontologyClass || undefined), [entities])
  // One group per upper-ontology category (GET /api/okm/ontology), in display
  // order; only classes that occur in the data are listed.
  const groups = useMemo(
    () => groupClassesByCategory(hierarchy, available.filter((c) => (counts[c] ?? 0) > 0)),
    [hierarchy, available, counts],
  )

  // VOKB semantics ("all" adds the group, "none" removes it) on the store's
  // sentinels, so "none" and a single untick work from the all-selected start
  // (VOKB's empty selection meant "all", which made both no-ops or inverted).
  const isSelected = (c: string) => isClassSelected(selected, c)
  const selectGroup = (classes: string[]) => setSelected(selectClasses(selected, available, classes))
  const deselectGroup = (classes: string[]) => setSelected(deselectClasses(selected, available, classes))
  const toggle = (cls: string) => setSelected(toggleClass(selected, available, cls))

  const row = (cls: string, domain: string | null) => (
    <label key={cls} className="flex items-center space-x-2 cursor-pointer hover:bg-gray-50 dark:hover:bg-gray-700 p-1 rounded">
      <input type="checkbox" checked={isSelected(cls)} onChange={() => toggle(cls)} className="rounded text-purple-600 focus:ring-purple-500 w-3 h-3" />
      <span className="text-xs text-gray-700 dark:text-gray-300 flex-1">
        {cls}
        {domain && DOMAIN_LABELS[domain] && (
          <span className="ml-1 text-[9px] text-gray-400 dark:text-gray-500">{DOMAIN_LABELS[domain]}</span>
        )}
      </span>
      <span className={COUNT}>{counts[cls] || 0}</span>
    </label>
  )

  if (groups.length === 0) return null
  return (
    <div className={CARD} data-testid="vokb-ontology-filter">
      <button
        onClick={() => flip('all')}
        className="w-full flex items-center justify-between text-xs font-semibold text-gray-700 dark:text-gray-300 mb-1"
      >
        <span>Ontology Class</span>
        <span className={`transform transition-transform ${open.all ? 'rotate-90' : ''}`}>v</span>
      </button>
      {open.all && (
        <div className="space-y-1 max-h-72 overflow-y-auto">
          {groups.map((g) => {
            const names = g.classes.map((c) => c.name)
            const total = names.reduce((n, c) => n + (counts[c] ?? 0), 0)
            return (
              <div key={g.category} data-testid={`vokb-category-${g.category}`}>
                <div className="flex items-center gap-1">
                  <span className="inline-block w-2 h-2 rounded-full flex-shrink-0" style={{ background: categoryColor(g.category) }} />
                  <div className="flex-1">
                    <GroupHeader
                      label={`${g.category} (${total})`}
                      collapsed={!open[g.category]}
                      onToggle={() => flip(g.category)}
                      onAll={() => selectGroup(names)}
                      onNone={() => deselectGroup(names)}
                    />
                  </div>
                </div>
                {open[g.category] && g.classes.map((c) => row(c.name, c.domain))}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

const LEVELS: ReadonlyArray<{ value: VokbLevel; label: string; hint: string }> = [
  { value: 'summary', label: 'Summary', hint: 'One node per ontology category (System, Workflow, Execution, Data, Failure, Knowledge, Organization)' },
  { value: 'overview', label: 'Overview', hint: 'One node per ontology class, sized by how many nodes it holds' },
  { value: 'full', label: 'Full', hint: 'Every node and relation' },
]

/** Summary / Overview / Full — the graph's level of detail (VKB's DetailLevel for the OKB). */
function DetailLevelSwitch() {
  const level = useViewerStore((s) => s.vokbLevel)
  const setLevel = useViewerStore((s) => s.setVokbLevel)
  const setFocusClass = useViewerStore((s) => s.setVokbFocusClass)
  return (
    <div className={CARD} data-testid="vokb-detail-level">
      <div className="text-xs font-semibold text-gray-700 dark:text-gray-300 mb-1">Detail</div>
      <div className="grid grid-cols-3 gap-1">
        {LEVELS.map((l) => (
          <button
            key={l.value}
            type="button"
            title={l.hint}
            aria-pressed={level === l.value}
            data-testid={`vokb-level-${l.value}`}
            onClick={() => {
              Logger.info(Logger.Categories.FILTERS, `VOKB detail level: ${l.value}`)
              setFocusClass(null)
              setLevel(l.value)
            }}
            className={level === l.value
              ? 'text-xs py-1 rounded bg-purple-600 text-white font-medium'
              : 'text-xs py-1 rounded bg-gray-100 dark:bg-gray-700 text-gray-600 dark:text-gray-300 hover:bg-gray-200 dark:hover:bg-gray-600'}
          >
            {l.label}
          </button>
        ))}
      </div>
    </div>
  )
}

// ── Toggles + legend ─────────────────────────────────────────────────────

function Toggle({ checked, onChange, label, hint, nested }: { checked: boolean; onChange: () => void; label: string; hint?: string; nested?: boolean }) {
  return (
    <>
      <label className={nested
        ? 'flex items-center gap-2 text-xs text-gray-500 dark:text-gray-400 cursor-pointer ml-6'
        : 'flex items-center gap-2 text-xs text-gray-700 dark:text-gray-300 cursor-pointer'}
      >
        <input type="checkbox" checked={checked} onChange={onChange} className="w-3.5 h-3.5 rounded border-gray-300" />
        {label}
      </label>
      {checked && hint && <p className="text-[10px] text-gray-400 dark:text-gray-500 leading-tight ml-6">{hint}</p>}
    </>
  )
}

const LEGEND_ROW = 'flex items-center gap-2 text-xs text-gray-700 dark:text-gray-300'
const LEGEND_HEAD = 'text-[10px] font-semibold text-gray-400 dark:text-gray-500 mb-0.5'

function LegendPanel() {
  const s = useViewerStore()
  return (
    <div className={`${CARD} space-y-2`} data-testid="vokb-legend-panel">
      <div className="space-y-1">
        <Toggle checked={s.showEdges} onChange={s.toggleShowEdges} label="Show All Relations" />
        {s.showEdges && <Toggle nested checked={s.showRelationLabels} onChange={s.toggleShowRelationLabels} label="Labels" />}
        <Toggle checked={s.showClusters} onChange={s.toggleShowClusters} label="Show Clusters" hint="Halos = connectivity clusters (densely linked groups)" />
        <Toggle checked={s.showMergedOnly} onChange={s.toggleShowMergedOnly} label="Merged Only" hint="Nodes with content from multiple ingestion runs" />
        <Toggle checked={s.hideDocNodes} onChange={s.toggleHideDocNodes} label="Hide Documentation" hint="Hides the dark-green Knowledge nodes (documents, decisions, requirements, risks, action items)" />
        <Toggle checked={s.docsMap} onChange={s.toggleDocsMap} label="Documentation Map" hint="Documentation pages as a tree (from their Confluence paths) with their links; other nodes fade with their distance to the nearest page" />
        {s.docsMap && <Toggle nested checked={s.docsOnly} onChange={s.toggleDocsOnly} label="Docs only" hint="Only the pages, the tree and the nodes linked directly to a page" />}
      </div>
      <details className="group">
        <summary className="text-[10px] font-semibold text-gray-400 dark:text-gray-500 uppercase tracking-wide cursor-pointer select-none">Legend</summary>
        <div className="mt-1.5 space-y-2">
          <div>
            <p className={LEGEND_HEAD}>Domains</p>
            <div className="space-y-0.5">
              <div className={LEGEND_ROW}><svg width="14" height="14"><circle cx="7" cy="7" r="5" fill="#3b82f6" /></svg><span>RaaS</span></div>
              <div className={LEGEND_ROW}><svg width="14" height="14"><polygon points="7,2 12,7 7,12 2,7" fill="#3b82f6" /></svg><span>KPI-FW</span></div>
              <div className={LEGEND_ROW}><svg width="14" height="14"><polygon points="7,2 12,12 2,12" fill="#3b82f6" /></svg><span>RDQ</span></div>
              <div className={LEGEND_ROW}><svg width="14" height="14"><rect x="2" y="2" width="10" height="10" fill="#3b82f6" /></svg><span>General</span></div>
            </div>
          </div>
          <div>
            <p className={LEGEND_HEAD}>Layers</p>
            <div className="space-y-0.5">
              {([
                ['#3b82f6', 'Evidence (Execution)'], ['#93c5fd', 'Evidence (Failure)'],
                ['#f59e0b', 'Pattern (Execution)'], ['#fdba74', 'Pattern (Failure)'],
                ['#047857', 'Knowledge (documentation, decisions)'],
                ['#64748b', 'Source page (not documentation)'],
              ] as const).map(([c, l]) => (
                <div key={l} className={LEGEND_ROW}><div className="w-3 h-3 rounded-full" style={{ backgroundColor: c }} /><span>{l}</span></div>
              ))}
            </div>
          </div>
          <div>
            <p className={LEGEND_HEAD}>Source</p>
            <div className="space-y-0.5">
              {([['#10b981', '2.5', 'Official Docs'], ['#14b8a6', '2', 'Team Knowledge'], ['#6b7280', '1.5', 'Automated RCA']] as const).map(([c, w, l]) => (
                <div key={l} className={LEGEND_ROW}><svg width="14" height="14"><circle cx="7" cy="7" r="5" fill="none" stroke={c} strokeWidth={w} /></svg><span>{l}</span></div>
              ))}
            </div>
          </div>
          <div>
            <p className={LEGEND_HEAD}>Relationships</p>
            <div className="space-y-0.5">
              {([['#9ca3af', '', 'DERIVED_FROM'], ['#ef4444', '', 'CAUSED_BY'], ['#a855f7', '4 2', 'CORRELATED_WITH'], ['#d1d5db', '', 'RELATES_TO']] as const).map(([c, d, l]) => (
                <div key={l} className={LEGEND_ROW}><svg width="24" height="8"><line x1="0" y1="4" x2="24" y2="4" stroke={c} strokeWidth="2" strokeDasharray={d || undefined} /></svg><span>{l}</span></div>
              ))}
            </div>
          </div>
          {s.docsMap && (
            <div data-testid="vokb-legend-docs-map">
              <p className={LEGEND_HEAD}>Documentation Map</p>
              <div className="space-y-0.5">
                <div className={LEGEND_ROW}><svg width="24" height="8"><line x1="0" y1="4" x2="24" y2="4" stroke="#34d399" strokeWidth="2.5" /></svg><span>Documentation tree</span></div>
                <div className={LEGEND_ROW}><svg width="14" height="14"><rect x="2" y="2" width="10" height="10" fill="#022c22" stroke="#34d399" strokeWidth="1.5" strokeDasharray="3 2" /></svg><span>Section (parent page not in the graph)</span></div>
                <div className={LEGEND_ROW}><span className="w-3.5 text-center">◐</span><span>Fainter = more links from the nearest page</span></div>
              </div>
            </div>
          )}
        </div>
      </details>
    </div>
  )
}

// ── Rail ─────────────────────────────────────────────────────────────────

export interface VokbRailProps {
  apiClient: ApiClient
  entities: readonly Entity[]
  ontologyClasses: readonly string[]
  /** Category → class hierarchy from GET /api/okm/ontology (undefined until loaded). */
  hierarchy?: OntologyHierarchy
  /** Header-card buttons (LLM, Stats, Logger) — plug-ins, plan step S5. */
  headerButtons?: ReactNode
  /** Sections below the legend (Trending, Correlations, RCA) — plug-ins, S5. */
  extraSections?: ReactNode
}

export function VokbRail({ apiClient, entities, ontologyClasses, hierarchy, headerButtons, extraSections }: VokbRailProps) {
  const selectedLayers = useViewerStore((s) => s.selectedLayers)
  const selectedDomains = useViewerStore((s) => s.selectedDomains)
  const toggleLayer = useViewerStore((s) => s.toggleLayer)
  const toggleDomain = useViewerStore((s) => s.toggleDomain)
  const layerCounts = useMemo(() => countBy(entities, entityLayer), [entities])
  const domainCounts = useMemo(() => countBy(entities, entityDomain), [entities])
  const domains = useMemo(() => domainItems(hierarchy), [hierarchy])
  return (
    <div
      data-testid="vokb-rail"
      className="w-72 bg-gray-50 dark:bg-gray-800 border-r border-gray-200 dark:border-gray-700 overflow-y-auto p-3 space-y-2 flex-shrink-0"
    >
      <HeaderCard apiClient={apiClient} buttons={headerButtons} />
      <SearchFilter apiClient={apiClient} />
      <DetailLevelSwitch />
      <CheckGroup title="Layer" testId="vokb-layer-filter" items={LAYERS} selected={selectedLayers} counts={layerCounts} onToggle={toggleLayer} />
      <CheckGroup title="Domain" testId="vokb-domain-filter" items={domains} selected={selectedDomains} counts={domainCounts} onToggle={toggleDomain} />
      <OntologyFilter entities={entities} available={ontologyClasses} hierarchy={hierarchy} />
      <LegendPanel />
      {extraSections}
    </div>
  )
}
