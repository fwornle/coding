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

/** Props every shell-level plug-in slot receives. */
export interface ShellSlotProps {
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

  /** Which API namespace the system's server mounts. */
  api: { variant: 'v1' | 'legacy' }

  /**
   * Whether the D3 canvas is available. When false the viewer always uses the
   * Sigma canvas and ignores the renderer toggle.
   */
  canvas: { d3: boolean }

  /**
   * The server caps `/relations` and reports the uncapped `total`; the footer
   * shows "N of total" from it.
   */
  relations: { capped: boolean }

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

  sidePanel: { markdownTab: boolean }

  navBar: { observationStream: boolean }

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
