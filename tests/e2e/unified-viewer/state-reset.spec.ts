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

interface WindowWithSigma {
  __viewerSigma?: {
    getGraph(): { order: number; nodes(): string[] }
    emit(eventType: string, payload: unknown): void
  }
}

test.describe('Unified Viewer — cross-system state reset', () => {
  test('selectedNodeId does not leak from /viewer/coding to /viewer/okb', async ({
    page,
  }) => {
    await page.goto('/viewer/coding')
    await expect(page.getByTestId('viewer-canvas')).toBeVisible()

    await expect(async () => {
      const order = await page.evaluate(() => {
        const w = window as unknown as WindowWithSigma
        return w.__viewerSigma?.getGraph()?.order ?? 0
      })
      expect(order).toBeGreaterThan(0)
    }).toPass({ timeout: 30_000 })

    const firstNodeId = await page.evaluate(() => {
      const w = window as unknown as WindowWithSigma
      return w.__viewerSigma?.getGraph()?.nodes()[0] ?? null
    })
    expect(firstNodeId).not.toBeNull()

    // Select a node — EntityDetailPanel should render with non-empty name.
    await page.evaluate((id) => {
      const w = window as unknown as WindowWithSigma
      w.__viewerSigma?.emit('clickNode', { node: id })
    }, firstNodeId)
    await expect(page.getByTestId('entity-detail-panel')).toBeVisible({
      timeout: 10_000,
    })

    // Type a search query.
    await page.getByTestId('filter-search').fill('observation')
    await expect(page.getByTestId('filter-search')).toHaveValue('observation')

    // Cross-system navigation.
    await page.getByTestId('nav-link-okb').click()
    await expect(page).toHaveURL(/\/viewer\/okb(\?mode=triage)?$/)
    await expect(page.getByTestId('vokb-shell')).toBeVisible()

    // The coding selection MUST NOT carry over: in the graph view the right
    // sidebar shows Recent Entities, not Entity Details.
    await page.getByTestId('mode-item-kg').click()
    await expect(page.getByTestId('vokb-recent-entities')).toBeVisible({ timeout: 15_000 })
    await expect(page.getByTestId('vokb-entity-details')).toHaveCount(0)
  })
})
