import { describe, expect, test } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import LslTimelineStrip from '@/panels/coding/LslTimelineStrip'
import EtmTailSheet from '@/panels/coding/EtmTailSheet'
import WorkflowStatusPanel from '@/panels/coding/WorkflowStatusPanel'
import { VOKB_SCHEMA } from '@/panels/filters/OntologyFilter'
import { VALID_SYSTEMS } from '@/config/system-endpoints'
import { PROFILES, profileFor } from './index'

describe('system profiles', () => {
  test('every system has a profile keyed by its own id', () => {
    for (const s of VALID_SYSTEMS) expect(profileFor(s).id).toBe(s)
  })

  test('coding: the values VKB rendered before profiles existed', () => {
    const p = PROFILES.coding
    expect(p.api.variant).toBe('v1')
    expect(p.canvas.d3).toBe(true)
    expect(p.relations.capped).toBe(false)
    expect(p.legend.hideLayers).toBe(true)
    expect(p.filterRail.ontologySchema).toBeUndefined()
    expect(p.filterRail.layerFilter).toBe(false)
    expect(p.filterRail.navigatorSections.map((s) => s.value)).toEqual(['hierarchy'])
    expect(p.sidePanel.markdownTab).toBe(false)
    expect(p.navBar.observationStream).toBe(true)
    // Phase 55-11 / 55-12 surfaces and their UI-SPEC positions.
    expect(p.slots.aboveFooter).toBe(LslTimelineStrip)
    expect(p.slots.belowFooter).toBe(WorkflowStatusPanel)
    expect(p.slots.overlay).toBe(EtmTailSheet)
  })

  test('okb-legacy: the Phase 55/61 okb behaviour, no coding plug-ins', () => {
    const p = PROFILES.okb
    expect(p.api.variant).toBe('legacy')
    expect(p.canvas.d3).toBe(false)
    expect(p.relations.capped).toBe(true)
    expect(p.legend.hideLayers).toBe(false)
    expect(p.filterRail.ontologySchema).toBe(VOKB_SCHEMA)
    expect(p.filterRail.layerFilter).toBe(true)
    expect(p.filterRail.navigatorSections).toEqual([])
    expect(p.sidePanel.markdownTab).toBe(true)
    expect(p.navBar.observationStream).toBe(false)
    expect(p.slots).toEqual({})
  })

  test('core shell components never branch on the system id', () => {
    const core = [
      'src/routes/UnifiedViewer.tsx',
      'src/panels/FilterRail.tsx',
      'src/panels/SidePanel.tsx',
      'src/panels/NavBar.tsx',
    ]
    for (const f of core) {
      const src = readFileSync(path.resolve(process.cwd(), f), 'utf8')
      expect(src, f).not.toMatch(/[Ss]ystem\s*[!=]==\s*['"](coding|okb)['"]/)
    }
  })
})
