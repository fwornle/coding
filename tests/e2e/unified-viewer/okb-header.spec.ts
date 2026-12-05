// VOKB view 6 (plan S6): the stats bar with LIVE, and the header buttons —
// LLM settings (both tabs), Stats (History + Snapshots) and Logger. Save and
// Restore change OKM data and are never clicked here.

import { test, expect } from '@playwright/test'
import { openOkb, requireOkm } from './okb-support'

test.describe('okb — top bar and header modals', () => {
  test.beforeEach(async ({ request }) => requireOkm(request))

  test('stats bar shows OKM counts and LIVE', async ({ page }) => {
    await openOkb(page)
    const stats = page.getByTestId('vokb-stats')
    for (const re of [/\d+ nodes/, /\d+ edges/, /\d+ evidence/, /\d+ patterns/, /\d+% connected/]) {
      await expect(stats).toContainText(re)
    }
    await expect(stats).toContainText(/LIVE|@ [0-9a-f]{7}/)
  })

  test('LLM settings: Providers & Quality, Pipeline Steps; Cancel closes', async ({ page }) => {
    await openOkb(page)
    await page.getByTestId('vokb-btn-llm').click()
    await expect(page.getByText('Ingestion Settings')).toBeVisible()
    await expect(page.getByText('Quality Level')).toBeVisible()
    await expect(page.getByText('Provider Priority')).toBeVisible()
    await page.getByRole('button', { name: 'Pipeline Steps' }).click()
    await expect(page.getByText('Entity Extraction')).toBeVisible()
    await expect(page.getByText('Deduplication Matching').first()).toBeVisible()
    await page.getByRole('button', { name: 'Cancel' }).click()
    await expect(page.getByText('Ingestion Settings')).toHaveCount(0)
  })

  test('Stats: History with run totals, Snapshots list; Escape closes', async ({ page }) => {
    await openOkb(page)
    await page.getByTestId('vokb-btn-stats').click()
    await expect(page.getByText('Ingestion History')).toBeVisible()
    await expect(page.getByText(/\d+ runs recorded/)).toBeVisible()
    await expect(page.getByText('Tokens In')).toBeVisible()
    await page.getByRole('button', { name: /^Snapshots \(\d+\)$/ }).click()
    await expect(page.getByText('Snapshots are git commits that touched KB exports')).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(page.getByText('Ingestion History')).toHaveCount(0)
  })

  test("Logger lists the unified viewer's levels and categories", async ({ page }) => {
    await openOkb(page)
    await page.getByTestId('vokb-btn-logger').click()
    await expect(page.getByText('Logging Configuration')).toBeVisible()
    for (const t of ['ERROR', 'WARN', 'INFO', 'DEBUG', 'TRACE', 'ROUTING', 'PANELS']) {
      await expect(page.getByText(t, { exact: true })).toBeVisible()
    }
    await page.getByRole('button', { name: 'Done' }).click()
    await expect(page.getByText('Logging Configuration')).toHaveCount(0)
  })

  test('visual baseline: LLM settings (light)', async ({ page }) => {
    await openOkb(page)
    await page.evaluate(() => {
      if (document.documentElement.classList.contains('dark'))
        (document.querySelector('[data-testid=theme-toggle]') as HTMLElement).click()
    })
    await page.getByTestId('vokb-btn-llm').click()
    await expect(page.getByText('Quality Level')).toBeVisible()
    const dialog = page.getByText('Ingestion Settings').locator('xpath=ancestor::div[contains(@class,"rounded")][1]')
    await expect(dialog).toHaveScreenshot('okb-llm-settings-light.png', { maxDiffPixelRatio: 0.03, animations: 'disabled' })
  })
})
