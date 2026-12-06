// VKB (/viewer/coding) — the coding knowledge graph on obs-api :12436.
//
// Every value here reproduces what the viewer rendered before profiles
// existed; the VKB baseline (.planning/vokb-migration/baseline/) pins it.

import { lazy } from 'react'
import LslTimelineStrip from '@/panels/coding/LslTimelineStrip'
import EtmTailSheet from '@/panels/coding/EtmTailSheet'
import WorkflowStatusPanel from '@/panels/coding/WorkflowStatusPanel'
import { D3GraphCanvas } from '@/graph/D3GraphCanvas'
import type { RailSectionProps, SystemProfile } from './types'

const HierarchyNavigator = lazy(() => import('@/panels/coding/HierarchyNavigator'))

function HierarchySection({ system, entities, relations }: RailSectionProps) {
  return <HierarchyNavigator system={system} entities={entities} relations={relations} />
}

export const codingProfile: SystemProfile = {
  id: 'coding',
  api: { sourceEnrichment: true },
  canvas: { d3: D3GraphCanvas },
  shell: null,
  defaultMode: 'kg',
  hierarchy: { derive: true },
  // Layer (Evidence/Pattern) is the km-core LearningArtifact axis, not a
  // coding-KG concept (in VKB it only means Insight = pattern).
  legend: { hideLayers: true },
  filterRail: {
    ontologySchema: undefined,
    layerFilter: false,
    navigatorSections: [
      {
        value: 'hierarchy',
        label: 'Hierarchy',
        triggerTestId: 'filter-nav-hierarchy',
        fallbackTestId: 'hierarchy-navigator-fallback',
        fallbackText: 'Loading hierarchy…',
        Component: HierarchySection,
      },
    ],
  },
  sidePanel: { markdownTab: false },
  teamRegistry: true,
  navBar: { observationStream: true, modes: ['kg'], rendererToggle: true },
  slots: {
    aboveFooter: LslTimelineStrip,
    belowFooter: WorkflowStatusPanel,
    overlay: EtmTailSheet,
  },
}
