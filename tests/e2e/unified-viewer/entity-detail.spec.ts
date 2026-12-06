// Phase 45 Plan 06 — Spec 2: Entity detail panel.
//
// PER-TASK VERIFICATION MAP: 45-VALIDATION.md row "entity-detail"
// SOURCE-OF-TRUTH: integrations/unified-viewer/src/panels/EntityDetailPanel.tsx
//                  + integrations/unified-viewer/src/store/viewer-store.ts
//
// What this spec asserts:
//   1. Loading /viewer/coding draws the graph (D3, the default renderer).
//   2. Clicking a node on the canvas surfaces the EntityDetailPanel with a
//      non-empty entity name and the class badge.
//   3. The Phase 44 camelCase wire-shape lock holds — a `digest`-like
//      entity carries `observationIds` (camelCase, array), NOT
//      `observation_ids` (snake_case, undefined). We test this by
//      calling the obs-api directly: `/api/coding/digests?limit=1`.

import { test, expect } from '@playwright/test'
import { openVkb, selectFirstD3Node } from './vkb-support'

test.describe('Unified Viewer — entity detail panel', () => {
  test('selecting a node surfaces the entity detail panel', async ({ page }) => {
    await openVkb(page)
    await selectFirstD3Node(page)
    await expect(page.getByTestId('entity-detail-panel')).toBeVisible()
    await expect(page.getByTestId('identity-name')).not.toHaveText('')
    await expect(page.getByTestId('identity-class-badge')).toBeVisible()
  })

  test('camelCase wire shape: digest.observationIds is the array key', async ({
    request,
  }) => {
    // Phase 44 Plan 16 lock: typed-view envelope returns camelCase. The
    // viewer trusts this contract end-to-end. Run the assertion directly
    // against the live A backend (the dashboard already runs this idiom).
    const res = await request.get('http://localhost:12436/api/coding/digests?limit=1')
    expect(res.ok()).toBe(true)
    const body = (await res.json()) as {
      data: Array<Record<string, unknown>>
    }
    expect(Array.isArray(body.data)).toBe(true)
    if (body.data.length === 0) {
      // Empty database is acceptable — wire shape verification is moot.
      test.skip(true, 'No digests to verify wire shape against')
      return
    }
    const digest = body.data[0]
    // camelCase MUST be present.
    expect(digest).toHaveProperty('observationIds')
    expect(Array.isArray(digest.observationIds)).toBe(true)
    // snake_case MUST NOT be present.
    expect(digest).not.toHaveProperty('observation_ids')
  })
})
