// SystemProfile — the one place a system's differences live.
//
// The viewer is one core (canvas, detail shell, filter rail, legend, stats bar,
// sidebars) plus one profile per system. Core components never test
// `system === '…'`; they read the profile, and a core component that needs a
// new branch gets a new profile field instead. System-only panels (plug-ins)
// are mounted through the profile's slots. See
// .planning/vokb-unified-migration.md §2.

import type { ComponentType } from 'react'
import type { ApiClient, Entity } from '@/api/ApiClient'
import type { System } from '@/config/system-endpoints'
import type { HierarchyEdge } from '@/graph/hierarchy-parents'
import type { OntologyGroupSchema } from '@/panels/filters/OntologyFilter'
import type { ViewerMode } from '@/store/viewer-store'

/** Props every shell-level plug-in slot receives. */
export interface ShellSlotProps {
  system: System
  apiClient: ApiClient
}

/** A shell's props: a slot's, plus what its NavBar needs from the route. */
export interface ShellProps extends ShellSlotProps {
  /** Opens the keyboard-shortcuts dialog (NavBar button, same as `?`). */
  onOpenHelpDialog: () => void
}

/** Props every graph canvas receives. */
export interface CanvasProps {
  system: System
  apiClient: ApiClient
}

/** Props a filter-rail navigator section receives. */
export interface RailSectionProps extends ShellSlotProps {
  entities: readonly Entity[]
  relations?: readonly HierarchyEdge[]
}

/**
 * One collapsible section in the rail's Navigators accordion. The rail wraps
 * `Component` in a Suspense with the given fallback, so a lazy component is
 * the expected shape.
 */
export interface RailSection {
  value: string
  label: string
  triggerTestId: string
  fallbackTestId: string
  fallbackText: string
  Component: ComponentType<RailSectionProps>
}

export interface SystemProfile {
  id: System

  /** Optional backend routes beyond the shared /api/v1 graph contract. */
  api: { sourceEnrichment: boolean }

  /**
   * The system's D3 canvas (VKB: hierarchy canvas, VOKB: focus canvas), both
   * built on graph/d3-core. Null means the Sigma canvas only, ignoring the
   * renderer toggle. A lazy component is fine: the shell renders it inside
   * Suspense.
   */
  canvas: { d3: ComponentType<CanvasProps> | null }

  /** Derive the System → Project → Component hierarchy from the edges. */
  hierarchy: { derive: boolean }

  legend: { hideLayers: boolean }

  filterRail: {
    /**
     * Fixed ontology grouping. Undefined means the API-driven L1 → L2 groups
     * from `/ontology/classes?withDisplay=true`.
     */
    ontologySchema?: OntologyGroupSchema
    /** Show the Evidence/Pattern layer filter in the Scope section. */
    layerFilter: boolean
    /** System-only sections in the Navigators accordion, after Trending. */
    navigatorSections: readonly RailSection[]
  }

  /**
   * The backend serves the team registry (`GET /api/teams`, obs-api). The OKM
   * server has no such route: polling it there only filled the console with a
   * 404 every 15 seconds.
   */
  teamRegistry: boolean

  navBar: {
    observationStream: boolean
    /** The NavBar's mode switch, in order (VOKB: Issue Triage, Knowledge Graph). */
    modes: readonly ViewerMode[]
    /** The D3 ↔ Sigma renderer toggle; only for the default shell's canvas. */
    rendererToggle: boolean
    /** Offer the Blood port of this system's viewer where the server has one. */
    bloodVersion: boolean
  }

  /**
   * The page layout. Null = the default shell in routes/UnifiedViewer (NavBar,
   * StatsBar, FilterRail, canvas, SidePanel, Footer). A system whose original
   * viewer is laid out differently brings its own (VOKB). Rendered inside
   * Suspense, so a lazy component is fine.
   */
  shell: ComponentType<ShellProps> | null

  /** The mode a fresh visit opens in, unless the URL names one (`?mode=`). */
  defaultMode: 'kg' | 'triage'

  /** System-only plug-ins mounted by the shell. */
  slots: {
    /** Between the main content row and the footer. */
    aboveFooter?: ComponentType<ShellSlotProps>
    /** Below the footer. */
    belowFooter?: ComponentType<ShellSlotProps>
    /** Portaled overlays (sheets, dialogs); layout-neutral when closed. */
    overlay?: ComponentType<ShellSlotProps>
  }
}
