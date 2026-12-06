// Phase 55 Plan 13 — Spec: the VKB FilterRail (SC-5 / UI-SPEC §6), as the
// rail is laid out today.
//
// SCOPE: The coding rail keeps its filters in collapsed accordion sections:
//          Scope            Teams / Views, Level, Ontology Class (grouped tree)
//          Knowledge source batch / online / combined
//          Content          Hide Documentation, Show stale, debug entity types
//          Structure        rolled-up rows, aggregates only, collapse sub-components
//        Layer and Domain are VOKB axes: the coding profile hides the Layer
//        filter (profile.filterRail.layerFilter = false) and the Domain filter
//        renders nothing for data without domains. VOKB's own rail (Layer,
//        Domain, its Ontology tree and toggles) is covered by okb-rail.spec.ts.
//
// What this spec asserts:
//   1. /viewer/coding: each section opens and holds its filters; no Layer or
//      Domain section.
//   2. The Level group's Select None hides every level and Select All brings
//      them back, through the footer count.
//   3. Forbidden-string gate (D-55-01c).
//
// SOURCE-OF-TRUTH:
//   - integrations/unified-viewer/src/panels/FilterRail.tsx
//   - integrations/unified-viewer/src/panels/filters/{Teams,Ontology,GraphToggles,LearningSource}Filter*.tsx
//   - integrations/unified-viewer/src/profiles/coding.tsx

import { test, expect } from '@playwright/test'
import { openRailSection, openVkb, visibleNodeCount } from './vkb-support'

test.describe('Phase 55 — VKB FilterRail', () => {
  test('/viewer/coding: Scope, Knowledge source, Content and Structure hold their filters', async ({
    page,
  }) => {
    await openVkb(page)
    await expect(page.getByTestId('viewer-filter-rail')).toBeVisible()

    await openRailSection(page, 'scope')
    await expect(page.getByTestId('filter-teams')).toBeVisible()
    await expect(page.getByTestId('filter-level-0')).toBeVisible()
    await expect(page.getByTestId('filter-ontology-section')).toBeVisible()
    await expect(page.getByTestId('filter-layer-section')).toHaveCount(0)
    await expect(page.getByTestId('filter-domain-section')).toHaveCount(0)

    await openRailSection(page, 'source')
    await expect(page.getByTestId('filter-learning-source')).toBeVisible()

    await openRailSection(page, 'content')
    for (const id of ['graph-toggle-hide-doc', 'graph-toggle-show-stale', 'graph-toggle-debug-entity-types']) {
      await expect(page.getByTestId(id)).toBeVisible()
    }

    await openRailSection(page, 'structure')
    for (const id of ['graph-toggle-hide-rolled-up', 'graph-toggle-aggregates-only', 'graph-toggle-collapse-subcomponents']) {
      await expect(page.getByTestId(id)).toBeVisible()
    }

    // Forbidden-string gate (D-55-01c).
    const body = (await page.locator('body').textContent()) ?? ''
    expect(body).not.toContain('cc.bmwgroup.net')
  })

  test('Level Select None hides every node, Select All restores them', async ({ page }) => {
    await openVkb(page)
    const before = await visibleNodeCount(page)
    await openRailSection(page, 'scope')
    const levels = page.getByTestId('filter-level-0').locator('xpath=ancestor::div[contains(@class,"space-y-2")][1]')
    await levels.getByRole('button', { name: 'Select None' }).click()
    await expect.poll(() => visibleNodeCount(page)).toBe(0)
    await levels.getByRole('button', { name: 'Select All' }).click()
    await expect.poll(() => visibleNodeCount(page)).toBe(before)
  })
})
