// PATTERN SOURCE: 45-RESEARCH.md § Pattern 1 (lines 367-384)
//   + 55-PATTERNS.md § routes/UnifiedViewer.tsx (EXTEND)
//
// CRITICAL: key={system} guarantees full unmount on system switch.
// React unmounts the entire subtree (including module-scoped Zustand
// state read by hooks under this tree) and remounts it fresh, so NO
// state can leak across /viewer/coding -> /viewer/okb transitions
// (Pitfall 2 lock).
//
// Plan 03 wires the full chrome: NavBar / FilterRail / SidePanel /
// Footer + global keyboard shortcuts + KeyboardHelpDialog + the State
// Contract surfaces. The graph canvas remains Plan 02's SigmaCanvas;
// Plan 03 just sits around it.
//
// Phase 55 Plan 07 extensions:
//   - StatsBar mounted between NavBar and the flex content row.
//   - LegendPanel mounted as the bottomSlot of FilterRail.
//   - The Issue Triage view lives in the okb profile's shell (shells/vokb,
//     plan step S5); this default layout always shows the graph canvas.
//   - URL `?mode=triage` persistence via useSearchParams (still used by the
//     okb shell, which renders below the hooks here).
//   - Keyboard shortcut `m` flips the mode via setMode.

import { useTeamRegistry } from '@/panels/filters/team-registry'
import { Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useParams, useSearchParams } from 'react-router-dom'
import {
  isValidSystem,
  SYSTEM_ENDPOINTS,
  type System,
} from '@/config/system-endpoints'
import { ApiClient } from '@/api/ApiClient'
import { SigmaCanvas } from '@/graph/SigmaCanvas'
import { useGraphData } from '@/graph/useGraphData'
import { useRefreshOnStatsChange } from '@/graph/useRefreshOnStatsChange'
import { useVisibleEntityIds } from '@/graph/useVisibleEntityIds'
import { useGraphVisibility, useDetailLevelCounts } from '@/graph/useGraphVisibility'
import { countUnanchored } from '@/graph/unanchored'
import { deriveParents } from '@/graph/hierarchy-parents'
import { TooltipProvider } from '@/components/ui/tooltip'
import { useViewerStore } from '@/store/viewer-store'
import { useKeyboardShortcuts } from '@/hooks/useKeyboardShortcuts'
import { KeyboardHelpDialog } from '@/components/KeyboardHelpDialog'
import { NavBar } from '@/panels/NavBar'
import { ChangesPanel } from '@/panels/ChangesPanel'
import { FilterRail } from '@/panels/FilterRail'
import { SidePanel } from '@/panels/SidePanel'
import { Footer } from '@/panels/Footer'
import { StatsBar } from '@/panels/StatsBar'
import { LegendPanel } from '@/panels/LegendPanel'
import { profileFor } from '@/profiles'
import {
  EmptyFilterState,
  EmptyNoDataState,
  EmptySearchState,
  ErrorCorsState,
  ErrorUnreachableState,
  InitialLoadingState,
} from '@/lib-domain/states'
import { UnknownSystem } from './UnknownSystem'
import { Logger } from '@/lib/logging'

interface ViewerCoreProps {
  system: System
  apiClient: ApiClient
}

function entitiesHaveIncidents(entities: ReadonlyArray<{ entityType?: unknown; ontologyClass?: unknown }>): boolean {
  return entities.some((e) => {
    const t = ((e.entityType as string | undefined) ?? (e.ontologyClass as string | undefined) ?? '')
    return /incident|failureincident/i.test(t)
  })
}

function isCorsError(err: Error | null): boolean {
  if (!err) return false
  // Browser fetch throws TypeError "Failed to fetch" on CORS failures —
  // and the error message has no useful subclass marker, so a substring
  // match against the canonical wording is the best signal available.
  return /Failed to fetch/i.test(err.message)
}

function ViewerCore({ system, apiClient }: ViewerCoreProps) {
  const profile = profileFor(system)
  const [helpDialogOpen, setHelpDialogOpen] = useState(false)

  // useKeyboardShortcuts mounts ONCE per ViewerCore — the per-system
  // key={system} remount in UnifiedViewer tears it down on system swap.
  const { registerSearchInputRef } = useKeyboardShortcuts({
    onOpenHelpDialog: () => setHelpDialogOpen(true),
    onCloseHelpDialog: () => {
      if (helpDialogOpen) {
        setHelpDialogOpen(false)
        return true
      }
      return false
    },
  })

  // E2E hook — Phase 56 Playwright spec drives selection via
  // window.__viewerStore.getState().setSelection({...}) / .clearSelection().
  // Same code path the in-tree click handlers use; avoids the unreliable
  // coordinate-based canvas hit-testing inside headless chromium when D3's
  // force layout is still settling. SSR guard mirrors viewer-store.ts:180-188.
  // Cleanup deletes the global on unmount so cross-system remounts don't
  // leak a stale reference.
  useEffect(() => {
    if (typeof window === 'undefined') return
    window.__viewerStore = useViewerStore
    return () => {
      if (typeof window !== 'undefined') {
        delete window.__viewerStore
      }
    }
  }, [])

  const { entities, relations, ontology, isLoading, error } = useGraphData(apiClient, system)
  // Once per viewer: refetch the graph when the live stats say it changed, so
  // a deleted or newly written entity does not wait for a reload.
  useRefreshOnStatsChange(apiClient, system)
  // Team registry + the dashboard's team selection, live (refetched on focus and
  // every 15s) whether or not the rail's Scope section is open.
  // Only where the backend serves it (profile.teamRegistry).
  useTeamRegistry(profile.teamRegistry ? apiClient : undefined)

  // Post-filter visible entity set (same predicate the canvas applies) so the
  // LegendPanel lists only classes actually on screen — no phantom rows for
  // classes whose nodes are all filtered out (2026-06-28).
  const visibleEntityIds = useVisibleEntityIds(apiClient, system)
  const legendEntities = useMemo(
    () => entities.filter((e) => visibleEntityIds.has(e.id)),
    [entities, visibleEntityIds],
  )


  // Phase 55 — Zustand mode slice.
  const mode = useViewerStore((s) => s.mode)
  const setMode = useViewerStore((s) => s.setMode)
  // 2026-06-11: subscribe to the renderer flag so the NavBar toggle
  // remounts the central canvas reactively (D3 ↔ Sigma).
  const renderer = useViewerStore((s) => s.renderer)
  const [searchParams, setSearchParams] = useSearchParams()
  const hasIncidents = useMemo(() => entitiesHaveIncidents(entities), [entities])

  // Each system opens in its profile's default mode unless the URL names one.
  // The store outlives a system switch, so without this a visit to one system
  // would leave the next one in the previous system's mode.
  useEffect(() => {
    const urlMode = searchParams.get('mode')
    if (urlMode !== 'triage' && urlMode !== 'kg' && urlMode !== 'changes' && useViewerStore.getState().mode !== profile.defaultMode) {
      setMode(profile.defaultMode)
    }
    // Mount only: the URL and the user's tab clicks own the mode afterwards.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Hydrate mode from `?mode=triage` URL param on first load (and on system
  // remount). Only honored if the entity set actually has incidents — per
  // UI-SPEC §9, the Triage mode is hidden entirely otherwise.
  useEffect(() => {
    const urlMode = searchParams.get('mode')
    if (urlMode === 'triage' && hasIncidents) {
      setMode('triage')
    } else if (urlMode === 'kg') {
      setMode('kg')
    } else if (urlMode === 'changes' && profile.navBar.modes.includes('changes')) {
      setMode('changes')
    }
    // No dep on setMode — Zustand setters are stable.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hasIncidents])

  // Persist mode → URL. Strip `?mode=kg` (the default) to keep the URL clean.
  // Never strip on the FIRST run: the store still holds its initial mode then,
  // and the URL's own `?mode=` has not been read into it yet (the hydrate
  // effect above sets it in this same commit) — stripping here is what made a
  // reload of `?mode=changes` land on the graph.
  const modeSyncedRef = useRef(false)
  useEffect(() => {
    const firstRun = !modeSyncedRef.current
    modeSyncedRef.current = true
    const current = searchParams.get('mode')
    if ((mode === 'triage' || mode === 'changes') && current !== mode) {
      const next = new URLSearchParams(searchParams)
      next.set('mode', mode)
      setSearchParams(next, { replace: true })
    } else if (!firstRun && mode === 'kg' && (current === 'triage' || current === 'changes')) {
      const next = new URLSearchParams(searchParams)
      next.delete('mode')
      setSearchParams(next, { replace: true })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode])

  // `?entity=<id>` — the deep link every `kb://<kb>/<type>/<id>` citation from
  // the `kb` CLI / knowledge MCP resolves to (KM roadmap P2). Selects the entity
  // once the graph has loaded, on the knowledge graph (a selection in another
  // mode shows nothing). Ids may be bare or `<layer>:<id>` (OKM search keys).
  const entityLinkDoneRef = useRef(false)
  useEffect(() => {
    if (entityLinkDoneRef.current || entities.length === 0) return
    const wanted = searchParams.get('entity')
    if (!wanted) return
    entityLinkDoneRef.current = true
    const bare = wanted.includes(':') ? wanted.slice(wanted.indexOf(':') + 1) : wanted
    const hit = entities.find((e) => e.id === wanted || e.id === bare || e.id.endsWith(`:${bare}`))
    if (!hit) {
      Logger.warn(Logger.Categories.PANELS, `?entity=${wanted}: not in this graph`)
      return
    }
    if (useViewerStore.getState().mode !== 'kg') setMode('kg')
    useViewerStore.getState().setSelection({
      nodeIds: new Set<string>([hit.id]),
      bucketKeys: new Set<string>(),
      focal: { nodeId: hit.id, bucketKey: null },
      highlightedRowKey: hit.id,
      source: 'history',
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [entities])

  // Phase 55 keyboard shortcut `m` — toggles mode (no-op if hidden).
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== 'm' && event.key !== 'M') return
      // Skip when an input or textarea has focus (same discipline as the
      // shared useKeyboardShortcuts hook).
      const el = document.activeElement
      const tag = el?.tagName
      if (tag === 'INPUT' || tag === 'TEXTAREA' || (el as HTMLElement | null)?.isContentEditable) return
      if (event.metaKey || event.ctrlKey || event.altKey) return
      if (entities.length === 0) return
      // Flips Knowledge Graph ↔ Issue Triage; from Changes it returns to the graph.
      const next = mode === 'kg' ? 'triage' : 'kg'
      if (next === 'triage' && !hasIncidents) return // Triage hidden — no-op
      setMode(next)
      Logger.info(Logger.Categories.PANELS, `Mode keyboard toggle → ${next}`)
      event.preventDefault()
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [mode, hasIncidents, entities.length, setMode])

  // Log fetch errors exactly once per error transition, not on every render.
  // Plan 03 wired Logger.error inline inside the canvas IIFE which fired
  // on every re-render while in the error state — the operator checkpoint
  // surfaced the resulting console spam.
  useEffect(() => {
    if (error) {
      Logger.error(Logger.Categories.API, `Graph fetch failed: ${error.message}`)
    }
  }, [error])

  // Derive the actual ontology classes present in the fetched entities so
  // FilterRail's "Class" section reflects reality. The km-core
  // /api/v1/ontology/classes endpoint returns a hardcoded 4-element list
  // (LearningArtifact / Observation / Digest / Insight) that doesn't
  // include the wave-analysis hierarchy classes (System / Project /
  // Component / SubComponent / Detail), so deriving from entities is the
  // only truthful representation until Plan 45-04 lands the display
  // overlay endpoint.
  const classOptions = useMemo<readonly string[]>(() => {
    const set = new Set<string>()
    for (const e of entities) {
      if (typeof e.ontologyClass === 'string' && e.ontologyClass.length > 0) {
        set.add(e.ontologyClass)
      }
    }
    return Array.from(set).sort()
  }, [entities])

  const searchQuery = useViewerStore((s) => s.searchQuery)

  // Auto-populate selectedClasses on first load. Plan 03 checkpoint
  // round 2 flipped the filter semantic from "empty Set = all visible"
  // to "what's checked is what's visible". To keep the default
  // experience as "everything shown", we seed selectedClasses with
  // every classOption on first load. Subsequent renders only top up
  // newly-discovered classes (data refresh) — never remove operator
  // selections.
  useEffect(() => {
    if (classOptions.length === 0) return
    const currentSel = useViewerStore.getState().selectedClasses
    const missing = classOptions.filter((c) => !currentSel.has(c))
    if (currentSel.size === 0) {
      useViewerStore.getState().setSelectedClasses(new Set(classOptions))
      Logger.info(
        Logger.Categories.FILTERS,
        `Auto-selected ${classOptions.length} classes on first load`,
      )
    } else if (missing.length > 0) {
      // Top up — new classes appeared in the data; add them to the
      // current selection so they're visible by default.
      const next = new Set(currentSel)
      for (const c of missing) next.add(c)
      useViewerStore.getState().setSelectedClasses(next)
      Logger.info(
        Logger.Categories.FILTERS,
        `Added ${missing.length} newly-discovered classes to selection`,
      )
    }
  }, [classOptions])

  // Footer count — "Showing N of M nodes". Delegates to useGraphVisibility,
  // the SAME bound predicate D3GraphCanvas filters its render set with, so the
  // number under the graph describes the graph by construction.
  //
  // This used to be a hand-rolled reduce re-implementing every rule inline,
  // and it had drifted from the predicate in five ways — each one a bug the
  // user saw as "the count doesn't match what I'm looking at":
  //   1. Observation/Digest were hidden unconditionally, ignoring the
  //      showDebugEntityTypes shield.
  //   2. The Teams filter was applied to structural backbone nodes
  //      (System/Project/Component), which the predicate deliberately exempts.
  //   3. Learning Source used a bare `source in {auto,online}` test instead of
  //      learningSourceOf(), mis-filing the ~138 entities that carry no source.
  //   4. Layer used an inline Insight/Pattern->pattern rule instead of
  //      deriveLayer(), so L2 inference never applied.
  //   5. The LSL session filter was not applied at all.
  // Collapsing onto the predicate fixes all five; the displayed number changes
  // accordingly, and that change is the fix, not a regression.
  // Sole writer of the hierarchy parent map. The SubComponent collapse needs
  // "which Component owns this SubComponent", which lives in edges
  // (`contains`, and `about` for an artifact's home), not on the entity — no writer has
  // ever set metadata.parent. deriveParents applies the ranking that picks ONE
  // parent deterministically; doing it here, once, is what keeps the canvas,
  // the footer count and the bucket list from each resolving it differently.
  const setHierarchyParents = useViewerStore((s) => s.setHierarchyParents)
  useEffect(() => {
    if (!profile.hierarchy.derive) return
    if (entities.length === 0) return
    // `metadata` rides along so deriveParents can read stage 4's explicit
    // placement (`metadata.parentId`), which outranks every edge — an Insight's
    // only placing edge is `about` its Project, which is a home, not a
    // position.
    const parents = deriveParents(
      entities as unknown as {
        id: string; name: string; ontologyClass: string
        metadata?: { parentId?: string }
      }[],
      relations as unknown as { from: string; to: string; type?: string }[],
    )
    const classes = new Map<string, string>()
    for (const e of entities) classes.set(e.id, e.ontologyClass)
    const childCount = new Map<string, number>()
    for (const [child, parent] of parents) {
      const cls = entities.find((e) => e.id === child)?.ontologyClass
      if (cls !== 'SubComponent') continue
      childCount.set(parent, (childCount.get(parent) ?? 0) + 1)
    }
    const summary = entities
      .filter((e) => e.ontologyClass === 'Component')
      .map((e) => ({ id: e.id, name: e.name ?? e.id, childCount: childCount.get(e.id) ?? 0 }))
      .sort((a, b) => b.childCount - a.childCount || a.name.localeCompare(b.name))
    setHierarchyParents(parents, summary, classes)
  }, [entities, relations, setHierarchyParents, profile.hierarchy.derive])

  // UI-SPEC §13.1 — the transient chip for the hierarchy navigator's subtree
  // focus. The chip lives here rather than in the rail because it has to sit
  // over the canvas it describes, and because it must stay reachable when the
  // focus empties the canvas: `EmptyFilterState` replaces the graph, and a
  // clear button that was inside the graph would go with it. Only the row's
  // identity and name are read here — the id SET that does the filtering
  // belongs to useGraphVisibility and is nobody else's business.
  const hierarchySubtreeFilter = useViewerStore((s) => s.hierarchySubtreeFilter)
  const hierarchySubtreeLabel = useViewerStore((s) => s.hierarchySubtreeLabel)
  const clearHierarchySubtreeFilter = useViewerStore((s) => s.clearHierarchySubtreeFilter)

  const isVisible = useGraphVisibility()
  const visibleCount = useMemo(
    () => entities.reduce((n, e) => n + (isVisible(e) ? 1 : 0), 0),
    [entities, isVisible],
  )
  const levelCounts = useDetailLevelCounts(entities)

  // Rendered rows with no Project/System above them. Computed here, off the
  // SAME predicate and the SAME hierarchy map the canvas lays out by, so the
  // rail's number cannot disagree with what is drawn — the drift that made the
  // footer diverge from the canvas in five ways.
  const hierarchyParentsMap = useViewerStore((s) => s.hierarchyParents)
  const hierarchyClassesMap = useViewerStore((s) => s.hierarchyClasses)
  // The rendered id set, computed ONCE and shared. `unanchoredCount` needs it,
  // and so does the Graph quality panel, which explains the same rows this
  // number counts — deriving it twice is how the two would come to disagree
  // about which rows they mean.
  const visibleIdSet = useMemo(() => {
    const ids = new Set<string>()
    for (const e of entities) if (isVisible(e)) ids.add(e.id)
    return ids
  }, [entities, isVisible])
  const unanchoredCount = useMemo(
    () => countUnanchored(visibleIdSet, hierarchyParentsMap, (id) => hierarchyClassesMap.get(id)),
    [visibleIdSet, hierarchyParentsMap, hierarchyClassesMap],
  )

  const canvas = (() => {
    if (isLoading) return <InitialLoadingState system={system} />
    if (error) {
      if (isCorsError(error)) {
        return (
          <ErrorCorsState
            system={system}
            baseUrl={apiClient.base}
            onRetry={() => window.location.reload()}
          />
        )
      }
      return (
        <ErrorUnreachableState
          system={system}
          baseUrl={apiClient.base}
          onRetry={() => window.location.reload()}
        />
      )
    }
    if (entities.length === 0) {
      return <EmptyNoDataState system={system} />
    }
    if (visibleCount === 0) {
      // Distinguish search-empty (search query active) from filter-empty
      // (level/class filter eliminated everything). Both copy strings
      // come verbatim from UI-SPEC § Copywriting.
      if (searchQuery.trim().length > 0) {
        return <EmptySearchState query={searchQuery.trim()} />
      }
      return (
        <EmptyFilterState
          onClear={() => {
            // Reset is in-system: clears search + selectedClasses but keeps
            // visibleLevels so the user can re-toggle. (Plan 01 store contract.)
            useViewerStore.getState().reset()
            Logger.info(Logger.Categories.FILTERS, 'Cleared filters via Empty state')
          }}
        />
      )
    }
    // 2026-06-11: a profile with a `canvas.d3` component uses it (VKB: the
    // port of memory-visualizer's GraphVisualization; VOKB: the port of OKM
    // viewer's); any other stays on the sigma WebGL canvas. The user can flip back to sigma
    // via the NavBar renderer toggle.
    // NOTE: `renderer` is captured at parent-render time (see the
    // subscribed value at the top of this component) so the toggle
    // re-mounts the canvas reactively.
    const D3Canvas = renderer === 'd3' ? profile.canvas.d3 : null
    return D3Canvas
      ? (
        <Suspense fallback={<InitialLoadingState system={system} />}>
          <D3Canvas apiClient={apiClient} system={system} />
        </Suspense>
      )
      : <SigmaCanvas apiClient={apiClient} system={system} />

  })()

  const { aboveFooter: AboveFooter, belowFooter: BelowFooter, overlay: Overlay } = profile.slots

  // A system with its own page layout (VOKB) renders it instead of the
  // default chrome below; the hooks above (keyboard shortcuts, mode/URL sync,
  // store seeding) still run for it.
  const Shell = profile.shell
  if (Shell) {
    return (
      <TooltipProvider delayDuration={400}>
        <Suspense fallback={<InitialLoadingState system={system} />}>
          <Shell system={system} apiClient={apiClient} onOpenHelpDialog={() => setHelpDialogOpen(true)} />
        </Suspense>
        <KeyboardHelpDialog open={helpDialogOpen} onOpenChange={setHelpDialogOpen} />
      </TooltipProvider>
    )
  }

  return (
    <TooltipProvider delayDuration={400}>
      <div className="flex flex-col h-screen bg-background text-foreground">
        <NavBar
          onOpenHelpDialog={() => setHelpDialogOpen(true)}
          entities={entities}
        />
        <StatsBar apiClient={apiClient} system={system} />
        <div className="flex flex-1 overflow-hidden">
          <FilterRail
            apiClient={apiClient}
            classOptions={classOptions}
            registerSearchInputRef={registerSearchInputRef}
            system={system}
            entities={entities}
            relations={relations}
            visibleCount={visibleCount}
            visibleIds={visibleIdSet}
            unanchoredCount={unanchoredCount}
            levelCounts={levelCounts}
            bottomSlot={<LegendPanel className="pt-2" entities={legendEntities} relations={relations} ontologyRegistry={ontology} hideLayers={profile.legend.hideLayers} defaultOpen />}
          />
          <main
            className="flex-1 bg-background overflow-hidden relative"
            data-testid="viewer-canvas"
          >
            {mode === 'changes' ? <ChangesPanel apiClient={apiClient} system={system} /> : canvas}
            {mode !== 'changes' && hierarchySubtreeFilter !== null && (
              // pointer-events-none on the positioner, auto on the chip: the
              // chip floats over a canvas you still need to drag through.
              <div
                data-testid="subtree-filter-chip"
                className="pointer-events-none absolute top-2 left-1/2 z-10 -translate-x-1/2"
              >
                <div className="pointer-events-auto flex max-w-[32rem] items-center gap-2 rounded-full border border-border bg-card/95 px-3 py-1 text-xs shadow-sm backdrop-blur">
                  <span className="shrink-0 text-muted-foreground">Focused on</span>
                  <span
                    className="truncate font-medium"
                    title={hierarchySubtreeLabel ?? hierarchySubtreeFilter}
                  >
                    {hierarchySubtreeLabel ?? hierarchySubtreeFilter}
                  </span>
                  <button
                    type="button"
                    aria-label="Clear subtree filter"
                    data-testid="subtree-filter-chip-clear"
                    className="shrink-0 rounded-full px-1 leading-none text-muted-foreground hover:text-foreground"
                    onClick={() => {
                      clearHierarchySubtreeFilter()
                      Logger.info(Logger.Categories.FILTERS, 'Cleared subtree filter via chip')
                    }}
                  >
                    ×
                  </button>
                </div>
              </div>
            )}
          </main>
          <SidePanel apiClient={apiClient} system={system} />
        </div>
        {/* Profile slot between the main content row and the Footer (UI-SPEC §6);
            coding mounts the LslTimelineStrip (Surface #14) here. */}
        {AboveFooter && <AboveFooter system={system} apiClient={apiClient} />}
        <Footer
          total={entities.length}
          visible={visibleCount}
          edges={relations.length}
        />
        {/* Profile slot below the Footer (UI-SPEC §13.4); coding mounts the
            WorkflowStatusPanel (Surface #16) here. */}
        {BelowFooter && <BelowFooter system={system} apiClient={apiClient} />}
        {/* Profile overlay slot, portaled and layout-neutral when closed;
            coding mounts the EtmTailSheet (Surface #15) here. */}
        {Overlay && <Overlay system={system} apiClient={apiClient} />}
        <KeyboardHelpDialog open={helpDialogOpen} onOpenChange={setHelpDialogOpen} />
      </div>
    </TooltipProvider>
  )
}

export function UnifiedViewer() {
  const { system } = useParams<{ system: string }>()
  const apiClient = useMemo(
    () =>
      isValidSystem(system)
        ? new ApiClient(SYSTEM_ENDPOINTS[system], {
            sourceEnrichment: profileFor(system).api.sourceEnrichment,
          })
        : null,
    [system],
  )
  // The store is module state and survives the key={system} remount, so a
  // switch would carry the old system's selection, search and filter values
  // (ontology classes, layers, domains) into the new one: VOKB then showed
  // Entity Details for a VKB node id it does not have. Clear them, then mount
  // the new system's viewer. A layout effect runs before paint, so nothing
  // flashes, and the new subtree's effects never see the old state.
  const [mountedSystem, setMountedSystem] = useState(system)
  useLayoutEffect(() => {
    if (system === mountedSystem) return
    useViewerStore.getState().resetForSystemSwitch()
    setMountedSystem(system)
  }, [system, mountedSystem])

  if (!isValidSystem(system) || !apiClient) {
    return <UnknownSystem />
  }
  if (system !== mountedSystem) return null
  return <ViewerCore key={system} system={system} apiClient={apiClient} />
}
