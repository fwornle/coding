// VOKB (/viewer/okb) — the operational knowledge base on OKM :8090
// (/api/v1/* for the graph, /api/okm/* for OKM's own panels).
//
// The reference is the original VOKB on :3002, rebuilt from OKM HEAD
// (.planning/vokb-migration/reference/). Plan step S3 fills this profile in
// one capability at a time; until a capability lands, the field keeps the
// Phase 55/61 behaviour.

import { lazy } from 'react'
import { VOKB_SCHEMA } from '@/panels/filters/OntologyFilter'
import type { SystemProfile } from './types'

export const okbProfile: SystemProfile = {
  id: 'okb',
  api: { sourceEnrichment: false },
  // VOKB's focus canvas (graph/okb); lazy so VKB's bundle does not carry it.
  canvas: { d3: lazy(() => import('@/graph/okb/OkbGraphCanvas')) },
  // VOKB's own layout (shells/vokb), lazy like the canvas.
  shell: lazy(() => import('@/shells/vokb/VokbShell')),
  defaultMode: 'triage',
  hierarchy: { derive: true },
  legend: { hideLayers: false },
  filterRail: {
    ontologySchema: VOKB_SCHEMA,
    layerFilter: true,
    navigatorSections: [],
  },
  sidePanel: { markdownTab: true },
  teamRegistry: false,
  navBar: { observationStream: false, modes: ['triage', 'kg'], rendererToggle: false },
  slots: {},
}
