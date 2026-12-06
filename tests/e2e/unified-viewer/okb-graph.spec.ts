// VOKB views 2–4 (plan S6): the Knowledge Graph without and with a selection,
// Entity Details (sub-tabs, relationships, sources, raw metadata), Back /
// Forward, and the guided Tour.

import { test, expect } from '@playwright/test'
import { buttonStartingWith, openFirstIncidentInGraph, openOkb, requireOkm } from './okb-support'

test.describe('okb — Knowledge Graph', () => {
  test.beforeEach(async ({ request }) => requireOkm(request))

  test('no selection: VOKB canvas with all edges, Recent Entities sidebar', async ({ page }) => {
    await openOkb(page)
    await page.getByTestId('mode-item-kg').click()
    const canvas = page.getByTestId('viewer-canvas')
    await expect(canvas.locator('svg')).toBeVisible({ timeout: 30_000 })
    await expect.poll(() => canvas.locator('svg circle, svg path, svg rect').count(), { timeout: 30_000 }).toBeGreaterThan(500)
    const recent = page.getByTestId('vokb-recent-entities')
    await expect(recent).toContainText('Recent Entities')
    await expect(recent).toContainText(/\d+ entities/)
    await expect(page.getByTestId('vokb-entity-details')).toHaveCount(0)
  })

  test('selection: Entity Details with chips, four sub-tabs, relationships, sources, raw metadata', async ({ page }) => {
    await openOkb(page)
    await openFirstIncidentInGraph(page)
    const details = page.getByTestId('vokb-entity-details')
    await expect(details).toContainText('Entity Details')
    await expect(details).toContainText(/\d+%/) // confidence chip
    for (const tab of ['Default', 'Evolution', 'Confidence', 'Timeline']) {
      await expect(details.getByRole('button', { name: tab, exact: true })).toBeVisible()
    }
    await details.getByRole('button', { name: 'Confidence', exact: true }).click()
    await expect(details).toContainText('Entity Confidence')
    await details.getByRole('button', { name: 'Timeline', exact: true }).click()
    await expect(details).toContainText(/Entity Timeline \(\d+ events\)/)
    await details.getByRole('button', { name: 'Evolution', exact: true }).click()
    await expect(details).toContainText('Entity Provenance Timeline')
    await details.getByRole('button', { name: 'Default', exact: true }).click()

    await expect(details).toContainText(/Relationships \(\d+\)/)
    await expect(details).toContainText(/Sources & Evidence \(\d+ links?\)/)
    await details.getByText('Raw Metadata').click()
    await expect(details.locator('pre')).toContainText('{')
  })

  test('Back / Forward walk the selection history', async ({ page }) => {
    await openOkb(page)
    const first = await openFirstIncidentInGraph(page)
    const details = page.getByTestId('vokb-entity-details')
    const title = details.locator('h4.text-2xl')
    await expect(title).toHaveText(first)
    // Move to a neighbour with the tour, then Exit, which steps back in the
    // history to the tour's start (VOKB pushed it as a new entry instead).
    // VOKB's tour-invite-pulse animation keeps the Tour button from ever being
    // "stable" for Playwright's actionability check.
    await buttonStartingWith(page, 'Tour (').click({ force: true })
    await buttonStartingWith(page, 'Next').click()
    const neighbour = ((await title.textContent()) ?? '').trim()
    expect(neighbour).not.toBe(first)
    await buttonStartingWith(page, 'Exit').click()
    await expect(title).toHaveText(first)
    const back = details.getByRole('button', { name: 'Back', exact: true })
    const forward = details.getByRole('button', { name: 'Forward', exact: true })
    await expect(back).toBeDisabled()
    await forward.click()
    await expect(title).toHaveText(neighbour)
    await back.click()
    await expect(title).toHaveText(first)
    await expect(back).toBeDisabled()
  })

  test('Tour: progress, Prev / Next, Exit', async ({ page }) => {
    await openOkb(page)
    await openFirstIncidentInGraph(page)
    const details = page.getByTestId('vokb-entity-details')
    // VOKB's tour-invite-pulse animation keeps the button from ever being
    // "stable" for Playwright's actionability check.
    await buttonStartingWith(page, 'Tour (').click({ force: true })
    await expect(details).toContainText(/Guided Tour/i)
    await expect(details).toContainText(/1 \/ \d+/)
    await buttonStartingWith(page, 'Next').click()
    await expect(details).toContainText(/2 \/ \d+/)
    await buttonStartingWith(page, 'Prev').click()
    await expect(details).toContainText(/1 \/ \d+/)
    await buttonStartingWith(page, 'Exit').click()
    await expect(details).not.toContainText(/Guided Tour/i)
    await expect(buttonStartingWith(page, 'Tour (')).toBeVisible()
  })
})
