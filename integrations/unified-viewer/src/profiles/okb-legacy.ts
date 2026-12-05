// TEMPORARY — the Phase 55/61 okb behaviour, moved here unchanged so
// /viewer/okb keeps doing what it did while the core is refactored.
// Replaced by the OKB profile in plan step S4 (.planning/vokb-unified-migration.md),
// which also removes the ApiClient 'legacy' variant this selects.

import { VOKB_SCHEMA } from '@/panels/filters/OntologyFilter'
import type { SystemProfile } from './types'

export const okbLegacyProfile: SystemProfile = {
  id: 'okb',
  // OKM's April server mounted only /api/*. OKM HEAD serves /api/v1 + /api/okm,
  // so this variant now 404s (see .planning/vokb-migration/reference/README.md).
  api: { variant: 'legacy' },
  canvas: { d3: false },
  relations: { capped: true },
  hierarchy: { derive: true },
  legend: { hideLayers: false },
  filterRail: {
    ontologySchema: VOKB_SCHEMA,
    layerFilter: true,
    navigatorSections: [],
  },
  sidePanel: { markdownTab: true },
  navBar: { observationStream: false },
  slots: {},
}
