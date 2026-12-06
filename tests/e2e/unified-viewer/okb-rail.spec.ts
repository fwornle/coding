// VOKB view 5 (plan S6): the left rail. Search, Layer / Domain with counts,
// the Ontology tree with all | none, the four toggles, the Legend, Trending
// Patterns, Cross-Pipeline Correlations and RCA Operations (rendered only:
// Run Analysis and Ingest change OKM data and are never clicked here).

import { test, expect } from '@playwright/test'
import { buttonStartingWith, openOkb, requireOkm } from './okb-support'

test.describe('okb — left rail', () => {
  test.beforeEach(async ({ request }) => requireOkm(request))

  test('header card, Layer and Domain groups with counts', async ({ page }) => {
    await openOkb(page)
    const rail = page.getByTestId('vokb-rail')
    await expect(page.getByTestId('vokb-header-card')).toContainText('Server Connected')
    for (const [group, items] of [
      ['vokb-layer-filter', ['Evidence', 'Pattern']],
      ['vokb-domain-filter', ['RaaS', 'KPI-FW', 'General']],
    ] as const) {
      const box = page.getByTestId(group)
      for (const item of items) {
        await expect(box.getByText(item, { exact: true })).toBeVisible()
      }
      expect(await box.locator('input[type=checkbox]:checked').count()).toBe(items.length)
    }
    // The layer counts add up to the stats bar's node total.
    const counts = await page.getByTestId('vokb-layer-filter').locator('span.rounded').allTextContents()
    const sum = counts.map(Number).reduce((a, b) => a + b, 0)
    await expect(page.getByTestId('vokb-stats')).toContainText(`${sum} nodes`)
    await expect(rail).toBeVisible()
  })

  test('unchecking one layer unchecks only that one', async ({ page }) => {
    await openOkb(page)
    const box = page.getByTestId('vokb-layer-filter')
    await box.getByText('Pattern', { exact: true }).click()
    await expect(box.locator('input[type=checkbox]:checked')).toHaveCount(1)
    await box.getByText('Pattern', { exact: true }).click()
    await expect(box.locator('input[type=checkbox]:checked')).toHaveCount(2)
  })

  test('Ontology tree: groups with all | none and per-class counts', async ({ page }) => {
    await openOkb(page)
    const tree = page.getByTestId('vokb-ontology-filter')
    await expect(tree).toContainText(/upper ontology/i)
    await expect(tree).toContainText('Execution Model')
    expect(await tree.getByRole('button', { name: 'all', exact: true }).count()).toBeGreaterThan(1)
    expect(await tree.getByRole('button', { name: 'none', exact: true }).count()).toBeGreaterThan(1)
    // Every class starts selected, each row with a count.
    const boxes = tree.locator('input[type=checkbox]')
    const total = await boxes.count()
    expect(total).toBeGreaterThan(0)
    await expect(tree.locator('input[type=checkbox]:not(:checked)')).toHaveCount(0)
    await expect(tree.getByText('Component', { exact: true })).toBeVisible()
    // "none" on Execution Model unticks that group only, from the
    // all-selected start (a no-op in VOKB); "all" brings it back.
    // The innermost block holding the group header and its rows.
    const exec = tree.locator('div')
      .filter({ has: page.getByRole('button', { name: /Execution Model$/ }) })
      .filter({ has: page.locator('input[type=checkbox]') })
      .last()
    const execBoxes = await exec.locator('input[type=checkbox]').count()
    expect(execBoxes).toBeGreaterThan(0)
    await exec.getByRole('button', { name: 'none', exact: true }).click()
    await expect(tree.locator('input[type=checkbox]:not(:checked)')).toHaveCount(execBoxes)
    await expect(exec.locator('input[type=checkbox]:checked')).toHaveCount(0)
    await exec.getByRole('button', { name: 'all', exact: true }).click()
    await expect(tree.locator('input[type=checkbox]:not(:checked)')).toHaveCount(0)
    // A single class unticks only itself.
    await tree.getByText('Component', { exact: true }).click()
    await expect(tree.locator('input[type=checkbox]:checked')).toHaveCount(total - 1)
  })

  test('toggles and Legend', async ({ page }) => {
    await openOkb(page)
    const rail = page.getByTestId('vokb-rail')
    for (const t of ['Show All Relations', 'Show Clusters', 'Merged Only', 'Hide Documentation']) {
      await expect(rail.getByText(t, { exact: true })).toBeVisible()
    }
    const legend = page.getByTestId('vokb-legend-panel')
    await legend.getByText(/legend/i).first().click()
    for (const s of ['RaaS', 'Evidence (Execution)', 'Pattern (Failure)', 'Official Docs']) {
      await expect(legend.getByText(s, { exact: true })).toBeVisible()
    }
  })

  test('search hit selects the entity', async ({ page }) => {
    await openOkb(page)
    await page.getByTestId('mode-item-kg').click()
    await page.getByPlaceholder('Search entities...').fill('credential')
    const hit = page.getByTestId('vokb-search').locator('button:not([aria-label="Clear search"])').first()
    await expect(hit).toBeVisible({ timeout: 10_000 })
    await hit.click()
    await expect(page.getByTestId('vokb-entity-details')).toBeVisible()
  })

  test('Trending Patterns, Correlations and RCA Operations render (no write action fired)', async ({ page }) => {
    await openOkb(page)
    const rail = page.getByTestId('vokb-rail')
    await buttonStartingWith(rail, 'Trending Patterns').click()
    await expect(rail.getByRole('button').filter({ hasText: /\d+\.\d/ }).first()).toBeVisible()

    await buttonStartingWith(rail, 'Cross-Pipeline Correlations').click()
    await expect(rail.getByRole('button', { name: 'Run Analysis' })).toBeVisible()

    await buttonStartingWith(rail, 'RCA Operations').click()
    await expect(rail.getByText('Force re-ingest')).toBeVisible()
    await expect(rail.getByText('Quick Ingest (latest)')).toBeVisible()
    await expect(rail.getByRole('button', { name: 'Refresh' })).toBeVisible()
  })
})
