// Phase 45 Plan 06 — Spec 9: WebGL context lifecycle (20-cycle loop).
//
// PER-TASK VERIFICATION MAP: 45-VALIDATION.md row "webgl-context" +
//   T-45-02-01 Denial-of-Service mitigation closure.
// SOURCE-OF-TRUTH: integrations/unified-viewer/src/graph/SigmaCanvas.tsx
//                  (the `<SigmaContainer>` cleanup discharged by the
//                  `key={system}` remount in UnifiedViewer.tsx)
//
// Pitfall 8: Chrome bumps the WebGL context count limit at 16 active
// contexts. Each `<SigmaContainer>` mount allocates ONE WebGL context;
// if the previous container is not cleaned up, a 20-iteration switch
// loop blows past the limit and the canvas refuses to render the 17th+
// container.
//
// What this spec asserts:
//   1. With the renderer switched to Sigma (D3 is the default), switch
//      VKB → VOKB → VKB through the in-app links for 20 cycles (40
//      switches). In-app, not page.goto: a reload frees every context.
//   2. After the loop, the canvas still renders (sigma-canvas-root testid
//      visible) on the final route.
//   3. NO console message matches `/WebGL.*context/i` across the entire
//      run (Chrome's specific warning is "WARNING: Too many active WebGL
//      contexts. Oldest context will be lost." — case-insensitive
//      `webgl.*context` covers it).

import { test, expect } from '@playwright/test'
import { openVkb, useSigma } from './vkb-support'

// Chrome caps live WebGL contexts at 16 and warns past it, so a leak only
// shows after more than 16 mounts.
const CYCLES = Number(process.env.WEBGL_CYCLES ?? 20)

test.describe('Unified Viewer — WebGL context lifecycle', () => {
  test('20-cycle system switch leaks no WebGL contexts', async ({ page }) => {
    // Re-entering VKB refetches and rebuilds the coding graph: ~23 s a cycle
    // alone, more with other workers running.
    test.setTimeout(CYCLES * 45_000 + 60_000)

    const webglWarnings: string[] = []
    page.on('console', (msg) => {
      const text = msg.text()
      if (/webgl.*context/i.test(text)) {
        webglWarnings.push(`[${msg.type()}] ${text}`)
      }
    })

    // Sigma is opt-in (D3 is the default renderer), and the switches go
    // through the in-app links: a page.goto reload frees every context and
    // would hide a leak.
    // The leak is per mount, not per node: draw the Summary level (≤10
    // nodes) so a cycle does not wait on a 300-node software-WebGL layout.
    await openVkb(page)
    await page.getByTestId('detail-level-summary').click()
    await useSigma(page)

    for (let i = 0; i < CYCLES; i++) {
      await page.getByTestId('nav-link-okb').click()
      await expect(page.getByTestId('vokb-shell')).toBeVisible({ timeout: 30_000 })
      await page.getByTestId('nav-link-coding').click()
      await expect(page.getByTestId('sigma-canvas-root')).toBeVisible({ timeout: 30_000 })
    }

    const contexts = await page.locator('[data-testid=sigma-canvas-root] canvas').count()
    expect(contexts).toBeGreaterThan(0)

    // Zero WebGL context warnings across the entire run.
    expect(webglWarnings).toEqual([])
  })
})
