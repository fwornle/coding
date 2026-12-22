// Single source of truth for "is this entity on the canvas right now?".
//
// Three consumers need that answer and all three used to compute it
// themselves — each subscribing to the same eleven store fields, each
// assembling the same `VisibilityFilters` literal by hand:
//
//   1. D3GraphCanvas.visibleEntities  — the graph itself (the authority)
//   2. UnifiedViewer.visibleCount     — the "Showing N of M nodes" footer
//   3. useVisibleEntityIds            — the LSL strip, bucket list, and the
//                                       nodeToBuckets reverse index
//
// Three hand-built copies of one rule set is three chances to drift, and
// they did drift. The footer had diverged in five ways (see the
// UnifiedViewer note) and this hook in a sixth: it never applied
// `hiddenNodeTypes`, so switching an ontologyClass off in the legend
// removed it from the graph while the strip and the bucket list carried on
// resolving clicks to nodes that were no longer rendered.
//
// The fix is structural rather than another copy of the guard: the store
// reads and the filter literal live here once, `hiddenNodeTypes` moved
// INSIDE `VisibilityFilters` (so it cannot be omitted by a call site that
// forgets to append `&& !hidden.has(...)`), and every consumer takes the
// same `isVisible` callback.
//
// Reference stability — load-bearing, not incidental. D3GraphCanvas's
// `visibleEntities` memo must keep its reference across identical-content
// writes or the force simulation restarts and the viewport jumps (PATTERNS
// Locked Contract #3, gates G9/G13). `isVisible` is memoised on the same
// eleven fields the canvas memo used to list directly, so it changes
// exactly when they change — the canvas recomputes on precisely the same
// cadence as before, no more and no less.

import { useMemo } from 'react'

import { useViewerStore, DETAIL_LEVEL_FLAGS } from '@/store/viewer-store'
import type { Entity } from './types'
import { isEntityVisible, type VisibilityFilters } from './visibility-predicate'

export type VisibilityPredicate = (e: Entity) => boolean

/**
 * Returns the predicate the D3 canvas renders by, bound to the current
 * filter state. Callers pass entities; nobody passes filters.
 */
export function useGraphVisibility(): VisibilityPredicate {
  const filters = useVisibilityFilters()
  // Memoised on the filter object, which is memoised on every field it reads:
  // the predicate keeps its reference exactly as long as the filters do.
  return useMemo<VisibilityPredicate>(() => (e: Entity) => isEntityVisible(e, filters), [filters])
}

/**
 * How many entities each detail-level preset would render, under every OTHER
 * filter as it stands. The rail labels its three buttons with these, so a
 * button says what pressing it will show instead of a target measured once on
 * an older corpus (the "≤40" that read 487).
 */
export function useDetailLevelCounts(entities: readonly Entity[]): Record<keyof typeof DETAIL_LEVEL_FLAGS, number> {
  const filters = useVisibilityFilters()
  return useMemo(() => {
    const out = {} as Record<keyof typeof DETAIL_LEVEL_FLAGS, number>
    for (const [level, flags] of Object.entries(DETAIL_LEVEL_FLAGS) as [keyof typeof DETAIL_LEVEL_FLAGS, typeof DETAIL_LEVEL_FLAGS[keyof typeof DETAIL_LEVEL_FLAGS]][]) {
      const f = { ...filters, ...flags }
      let n = 0
      for (const e of entities) if (isEntityVisible(e, f)) n++
      out[level] = n
    }
    return out
  }, [entities, filters])
}

/** The filter object every visibility answer is computed from. Store reads live here once. */
function useVisibilityFilters(): VisibilityFilters {
  const selectedTeams = useViewerStore((s) => s.selectedTeams)
  const teamScope = useViewerStore((s) => s.teamScope)
  const teamProjects = useViewerStore((s) => s.teamProjects)
  const visibleLevels = useViewerStore((s) => s.visibleLevels)
  const selectedClasses = useViewerStore((s) => s.selectedClasses)
  const searchQuery = useViewerStore((s) => s.searchQuery)
  const learningSource = useViewerStore((s) => s.learningSource)
  const selectedLayers = useViewerStore((s) => s.selectedLayers)
  const hideDocNodes = useViewerStore((s) => s.hideDocNodes)
  // Split 2026-09-25: `archivedAt` marks two unrelated populations, so the
  // predicate takes two flags. See the VisibilityFilters docs.
  const hideRolledUp = useViewerStore((s) => s.hideRolledUp)
  const showStale = useViewerStore((s) => s.showStale)
  const lslFilterEntityIds = useViewerStore((s) => s.lslFilterEntityIds)
  // Hierarchy navigator subtree focus. Resolved to ids by the navigator (the
  // producer) because the two spines walk different edge types; the predicate
  // only does the membership test. Same shape as the LSL filter above.
  const hierarchySubtreeIds = useViewerStore((s) => s.hierarchySubtreeIds)
  // Phase 60 Plan 03 (G3 — D-09..D-11): when ON, the predicate skips the
  // Observation/Digest hard-exclusion branch so those types re-appear.
  // Default OFF (architecture-bleed shield).
  const showDebugEntityTypes = useViewerStore((s) => s.showDebugEntityTypes)
  const hiddenNodeTypes = useViewerStore((s) => s.hiddenNodeTypes)
  // Which of the two trees is on screen. A SWITCH, not a filter — it chooses
  // which derivation is being looked at, so it gates the `Intent` class rather
  // than narrowing a population. Lives in the store because the rail sets it
  // and the canvas reads it; while it was `useState` inside HierarchyNavigator
  // the canvas rendered both trees at once in either mode.
  const hierarchySpine = useViewerStore((s) => s.hierarchySpine)
  // Aggregates-only: roll-up parents + architecture backbone. See the
  // VisibilityFilters doc for why no existing filter could express this.
  const aggregatesOnly = useViewerStore((s) => s.aggregatesOnly)
  // SubComponent collapse — the rule needs a parent lookup the predicate
  // cannot do itself, so the resolved map rides along with the flags.
  const collapseSubComponents = useViewerStore((s) => s.collapseSubComponents)
  const expandedComponentIds = useViewerStore((s) => s.expandedComponentIds)
  const foldKeyInsights = useViewerStore((s) => s.foldKeyInsights)
  const expandedProjectIds = useViewerStore((s) => s.expandedProjectIds)
  const hierarchyParents = useViewerStore((s) => s.hierarchyParents)
  // Ancestor class lookup for the transitive collapse. Memoised on the map
  // itself so `isVisible` keeps the reference stability the canvas viewport
  // depends on (Locked Contract #3) — an inline arrow here would rebuild the
  // predicate every render and restart the force simulation.
  const hierarchyClasses = useViewerStore((s) => s.hierarchyClasses)
  const hierarchyClassOf = useMemo(
    () => (id: string): string | undefined => hierarchyClasses.get(id),
    [hierarchyClasses],
  )

  return useMemo<VisibilityFilters>(() => {
    const filters: VisibilityFilters = {
      searchQueryLowered: searchQuery.trim().toLowerCase(),
      selectedTeams,
      teamScope,
      teamProjects,
      learningSource,
      selectedLayers,
      hideDocNodes,
      hideRolledUp,
      showStale,
      selectedClasses,
      visibleLevels,
      lslFilterEntityIds,
      hierarchySubtreeIds,
      showDebugEntityTypes,
      hiddenNodeTypes,
      aggregatesOnly,
      collapseSubComponents,
      expandedComponentIds,
      foldKeyInsights,
      expandedProjectIds,
      hierarchyParents,
      hierarchyClassOf,
      hierarchySpine,
    }
    return filters
  }, [
    selectedTeams,
    teamScope,
    teamProjects,
    visibleLevels,
    selectedClasses,
    searchQuery,
    learningSource,
    selectedLayers,
    hideDocNodes,
    hideRolledUp,
    showStale,
    lslFilterEntityIds,
    hierarchySubtreeIds,
    showDebugEntityTypes,
    hiddenNodeTypes,
    aggregatesOnly,
    collapseSubComponents,
    expandedComponentIds,
    foldKeyInsights,
    expandedProjectIds,
    hierarchyParents,
    hierarchySpine,
    // Both: `hierarchyClassOf` is what the predicate takes, `hierarchyClasses`
    // is what it is memoised on. The source-grep gate in the test file checks
    // every `useViewerStore` read appears here by name, and it cannot see
    // through the derivation.
    hierarchyClasses,
    hierarchyClassOf,
  ])
}
