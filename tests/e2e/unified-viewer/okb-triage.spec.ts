// VOKB view 1 (plan S6): Issue Triage, the okb default mode.
// Incident list with count and search, the trending strip, an incident's RCA
// chain and evidence, and View in Graph.

import { test, expect } from '@playwright/test'
import { openOkb, requireOkm, setTheme } from './okb-support'

test.describe('okb — Issue Triage', () => {
  test.beforeEach(async ({ request }) => requireOkm(request))

  test('opens in Issue Triage with the incident list and trending strip', async ({ page }) => {
    await openOkb(page)
    await expect(page).toHaveURL(/mode=triage/)
    await expect(page.getByTestId('mode-item-triage')).toHaveAttribute('data-state', 'on')
    const count = page.getByText(/^\d+ of \d+ incidents$/)
    await expect(count).toBeVisible()
    const [shown, total] = ((await count.textContent()) ?? '').match(/\d+/g)!.map(Number)
    expect(total).toBeGreaterThan(0)
    expect(shown).toBe(total)
    await expect(page.getByText(/^Trending Patterns \(\d+\)$/)).toBeVisible()
    await expect(page.getByText('Select an incident to investigate')).toBeVisible()
    // No entity sidebar in triage mode.
    await expect(page.getByTestId('vokb-entity-details')).toHaveCount(0)
    await expect(page.getByTestId('vokb-recent-entities')).toHaveCount(0)
  })

  test('search narrows the incident list', async ({ page }) => {
    await openOkb(page)
    await page.getByPlaceholder('Search incidents...').fill('zz-no-such-incident-zz')
    await expect(page.getByText(/^0 of \d+ incidents$/)).toBeVisible()
    await expect(page.getByText('No incidents match your search.')).toBeVisible()
  })

  test('an incident shows its RCA chain and evidence; View in Graph selects it', async ({ page }) => {
    await openOkb(page)
    const incident = page.locator('button:has(span:text-matches("connections$"))').first()
    const name = ((await incident.locator('span').first().textContent()) ?? '').trim()
    await incident.click()
    await expect(page.getByRole('heading', { level: 2, name })).toBeVisible()
    // At least one chain section (Symptoms / Root Causes / Resolutions / …) or
    // the explicit empty message.
    await expect(
      page.getByText(/^(Symptoms|Failure Patterns|Root Causes|Resolutions|Risks|Decisions)$|No RCA chain found/).first(),
    ).toBeVisible()
    await page.getByRole('button', { name: 'View in Graph' }).click()
    await expect(page).not.toHaveURL(/mode=triage/)
    await expect(page.getByTestId('mode-item-kg')).toHaveAttribute('data-state', 'on')
    await expect(page.getByTestId('vokb-entity-details')).toContainText(name)
  })

  test('a trending pattern click selects that entity in the graph', async ({ page }) => {
    await openOkb(page)
    const strip = page.getByText(/^Trending Patterns \(\d+\)$/).locator('xpath=ancestor::div[1]')
    const first = strip.locator('button').nth(1)
    const name = ((await first.locator('span').first().textContent()) ?? '').trim()
    await first.click()
    // OKM's trending ids are "pattern:<uuid>"; the viewer resolves them.
    await expect(page.getByTestId('vokb-entity-details')).toContainText(name, { timeout: 15_000 })
  })

  test('a click in the rail\'s Trending Patterns opens it in the graph, starting from triage', async ({ page }) => {
    // The rail section is on screen in Issue Triage too; a bare selection there
    // changed nothing visible until something else had switched to the graph.
    await openOkb(page)
    await expect(page.getByTestId('mode-item-triage')).toHaveAttribute('data-state', 'on')
    const section = page.getByRole('button', { name: /^Trending Patterns\s*\d+/ })
    await section.click()
    // The counts are measured back from the last ingestion, and say so.
    await expect(page.getByTestId('trending-as-of')).toContainText(/as of \d{1,2} \w{3} \d{4} \(last ingestion\)/)
    const first = section.locator('xpath=following-sibling::div[1]').locator('button').first()
    const name = ((await first.locator('span[title]').first().getAttribute('title')) ?? '').trim()
    await first.click()
    await expect(page.getByTestId('mode-item-kg')).toHaveAttribute('data-state', 'on')
    await expect(page.getByTestId('vokb-entity-details')).toContainText(name, { timeout: 15_000 })
  })

  test('visual baseline: triage default (light)', async ({ page }) => {
    await openOkb(page)
    await setTheme(page, 'light')
    await expect(page).toHaveScreenshot('okb-triage-light.png', {
      maxDiffPixelRatio: 0.05,
      animations: 'disabled',
      // Live counts and the LIVE pulse change between runs.
      mask: [page.getByTestId('vokb-stats')],
    })
  })
})
