// VKB tabs and Chrome's connection limit.
//
// Every open viewer tab streams from obs-api (StatsBar /api/v1/stream and
// EtmTailSheet /api/coding/observations/stream). Chrome allows six HTTP/1.1
// connections per host:port per browser profile, shared by all its tabs, so
// with three viewer tabs open a fourth never got its data: "Showing 0 of 0",
// or a graph without teams and ontology classes, and no error anywhere
// (measured 2026-12-06). The streams now close while their tab is hidden
// (hooks/usePageVisible).
//
// One browser context is one connection pool. Headless Chromium reports every
// tab as visible, so the test hides the earlier tabs the way a tab switch
// does: visibilityState 'hidden' plus a visibilitychange event. The pool the
// hidden tabs release is the real one.

import { test, expect, type Page } from '@playwright/test'
import { waitForGraph } from './vkb-support'

async function setVisibility(page: Page, state: 'hidden' | 'visible') {
  await page.evaluate((s) => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => s })
    document.dispatchEvent(new Event('visibilitychange'))
  }, state)
}

test.describe('VKB — viewer tabs share the connection pool', () => {
  test('five tabs, each opened while the others are hidden, all load', async ({ context }) => {
    test.setTimeout(240_000)
    const pages: Page[] = []
    for (let n = 1; n <= 5; n++) {
      for (const p of pages) await setVisibility(p, 'hidden')
      const page = await context.newPage()
      pages.push(page)
      await page.goto('/viewer/coding')
      await waitForGraph(page)
    }
    // The newest tab also gets what loads after the graph.
    await expect(pages[4].getByTestId('live-indicator')).toContainText('LIVE', { timeout: 15_000 })

    // Back to the first tab: its streams reopen.
    await setVisibility(pages[4], 'hidden')
    await setVisibility(pages[0], 'visible')
    await expect(pages[0].getByTestId('live-indicator')).toContainText('LIVE', { timeout: 15_000 })
  })
})
