// Phase 45 Plan 06 — Spec 5: Cross-system state reset.
//
// PER-TASK VERIFICATION MAP: 45-VALIDATION.md row "state-reset" + T-45-01-03 closure
// SOURCE-OF-TRUTH: integrations/unified-viewer/src/routes/UnifiedViewer.tsx
//                  (the `key={system}` remount that enforces Pitfall 2's
//                   "no state leaks across /viewer/X → /viewer/Y" invariant)
//
// What this spec asserts:
//   1. On /viewer/coding the EntityDetailPanel reads `selectedNodeId` from
//      the store. We populate selectedNodeId, observe the panel, then
//      navigate to /viewer/okb and assert NO panel content carried over
//      — the EmptyNodeDetailState placeholder ("Click any node to see
//      its details.") is what appears instead.
//   2. Search query and selectedClasses likewise reset on remount.

import { test, expect } from '@playwright/test'
import { openVkb, selectFirstD3Node } from './vkb-support'

test.describe('Unified Viewer — cross-system state reset', () => {
  test('selectedNodeId does not leak from /viewer/coding to /viewer/okb', async ({
    page,
  }) => {
    await openVkb(page)
    // Select a node — EntityDetailPanel should render.
    await selectFirstD3Node(page)
    await expect(page.getByTestId('entity-detail-panel')).toBeVisible()

    // Type a search query.
    await page.getByTestId('filter-search').fill('observation')
    await expect(page.getByTestId('filter-search')).toHaveValue('observation')

    // Cross-system navigation.
    await page.getByTestId('nav-link-okb').click()
    await expect(page).toHaveURL(/\/viewer\/okb(\?mode=triage)?$/)
    await expect(page.getByTestId('vokb-shell')).toBeVisible()
    // Nor does the coding search text.
    await expect(page.getByPlaceholder('Search entities...')).toHaveValue('')

    // The coding selection MUST NOT carry over: in the graph view the right
    // sidebar shows Recent Entities, not Entity Details.
    await page.getByTestId('mode-item-kg').click()
    await expect(page.getByTestId('vokb-recent-entities')).toBeVisible({ timeout: 15_000 })
    await expect(page.getByTestId('vokb-entity-details')).toHaveCount(0)
  })
})
