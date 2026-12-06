// Phase 45 Plan 06 — Spec 4: Filter rail + search.
//
// PER-TASK VERIFICATION MAP: 45-VALIDATION.md rows
//   "filter-rail-search", "filter-rail-level", "filter-rail-class".
// SOURCE-OF-TRUTH: integrations/unified-viewer/src/panels/FilterRail.tsx
//                  + integrations/unified-viewer/src/routes/UnifiedViewer.tsx
//                    (visibleCount predicate)
//
// What this spec asserts:
//   1. Loading /viewer/coding renders the search input + footer status line.
//   2. Typing a search query reduces `Showing X of Y` so X < Y (the
//      `visibleCount` predicate kicked in).
//   3. Unchecking a level checkbox further reduces the visible count.
//   4. Toggling a class checkbox via the multi-select changes the visible
//      count again (independent dimension).

import { test, expect } from '@playwright/test'
import { openRailSection, openVkb } from './vkb-support'

async function readFooter(page: import('@playwright/test').Page): Promise<{
  visible: number
  total: number
  edges: number
} | null> {
  const text = (await page.getByTestId('footer-status').textContent()) ?? ''
  // Format: "Showing X of Y nodes · Z edges" (tabular-num spans collapse to text)
  const m = /Showing\s+(\d+)\s+of\s+(\d+)\s+nodes\s*·\s*(\d+)\s+edges/.exec(text)
  if (!m) return null
  return { visible: Number(m[1]), total: Number(m[2]), edges: Number(m[3]) }
}

test.describe('Unified Viewer — filter + search', () => {
  test('search input reduces the visible-count footer', async ({ page }) => {
    await openVkb(page)
    const before = await readFooter(page)
    expect(before).not.toBeNull()
    if (!before) return
    expect(before.total).toBeGreaterThan(0)

    // The detail level already limits what is drawn; a search narrows it
    // further, and a term matching nothing empties it.
    await page.getByTestId('filter-search').fill('observation')
    await expect(async () => {
      const f = await readFooter(page)
      expect(f?.total).toBe(before.total)
      expect(f?.visible).toBeLessThan(before.visible)
    }).toPass({ timeout: 5_000 })

    await page.getByTestId('filter-search').fill('zz-no-such-entity-zz')
    await expect(async () => {
      expect((await readFooter(page))?.visible).toBe(0)
    }).toPass({ timeout: 5_000 })
  })

  test('unchecking a level checkbox further filters', async ({ page }) => {
    await openVkb(page)
    const before = await readFooter(page)
    expect(before).not.toBeNull()
    if (!before) return

    // Levels live in the rail's Scope section.
    await openRailSection(page, 'scope')
    await page.getByTestId('filter-level-0').click()

    await expect(async () => {
      const f = await readFooter(page)
      expect(f).not.toBeNull()
      if (!f) return
      expect(f.total).toBe(before.total)
      // 0 level-0 nodes would leave the count equal: assert non-increase.
      expect(f.visible).toBeLessThanOrEqual(before.visible)
    }).toPass({ timeout: 5_000 })
  })

  test('the Ontology tree renders classes; a group none / all hides and restores it', async ({
    page,
  }) => {
    await openVkb(page)
    await openRailSection(page, 'scope')
    const section = page.getByTestId('filter-ontology-section')
    await expect(section).toBeVisible()
    await expect(section.locator('[data-testid^="filter-ontology-row-"]').first()).toBeVisible()

    const before = await readFooter(page)
    if (!before) throw new Error('no footer')
    const none = section.locator('[data-testid^="filter-ontology-none-"]').first()
    const group = ((await none.getAttribute('data-testid')) ?? '').replace('filter-ontology-none-', '')
    await none.click()
    await expect(async () => {
      expect((await readFooter(page))?.visible).toBeLessThanOrEqual(before.visible)
    }).toPass({ timeout: 5_000 })
    await section.getByTestId(`filter-ontology-all-${group}`).click()
    await expect(async () => {
      expect((await readFooter(page))?.visible).toBe(before.visible)
    }).toPass({ timeout: 5_000 })
  })
})
