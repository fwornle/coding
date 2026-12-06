// Shared steps for the okb-*.spec.ts suite (VOKB in the unified viewer,
// .planning/vokb-unified-migration.md step S7). The specs run against the live
// OKM server on :8090 and skip with a reason when it is down. They never click
// a write action (Ingest, LLM Save, Snapshot Restore, Run Analysis): those
// change OKM data.

import { expect, type Page, type Locator, type APIRequestContext, test } from '@playwright/test'

export const OKM_BASE = 'http://localhost:8090'

/** Skip the calling test unless OKM answers /api/v1/stats. The other workers'
 *  pages load the whole graph from the same server, so a single short probe
 *  can time out while OKM is up: retry before skipping. */
export async function requireOkm(request: APIRequestContext): Promise<void> {
  let reason = ''
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await request.get(`${OKM_BASE}/api/v1/stats`, { timeout: 15_000 })
      if (res.ok()) return
      reason = `HTTP ${res.status()}`
    } catch (err) {
      reason = (err as Error).message.split('\n')[0]
    }
  }
  test.skip(true, `OKM not reachable at ${OKM_BASE}: ${reason}`)
}

/** Open /viewer/okb and wait until the VOKB shell shows OKM's stats. */
export async function openOkb(page: Page, path = '/viewer/okb'): Promise<void> {
  await page.goto(path)
  await expect(page.getByTestId('vokb-shell')).toBeVisible()
  await expect(page.getByTestId('vokb-stats')).toContainText(/\d+ nodes/, { timeout: 30_000 })
}

/** Pin the page to the given theme through the NavBar's theme menu. */
export async function setTheme(page: Page, theme: 'light' | 'dark'): Promise<void> {
  const isDark = () => page.evaluate(() => document.documentElement.classList.contains('dark'))
  await page.getByTestId('theme-menu').click()
  await page.getByTestId(`theme-mode-${theme}`).click()
  await expect.poll(isDark).toBe(theme === 'dark')
}

/** The button whose accessible name starts with `text` (VOKB's markup has no test ids). */
export function buttonStartingWith(scope: Page | Locator, text: string) {
  const escaped = text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return scope.getByRole('button', { name: new RegExp(`^${escaped}`) })
}

/** Pick an incident in Issue Triage and open it in the graph. Returns its name. */
export async function openFirstIncidentInGraph(page: Page): Promise<string> {
  await page.getByTestId('mode-item-triage').click()
  const incident = page.getByTestId('vokb-shell').locator('button:has(span:text-matches("connections$"))').first()
  const name = ((await incident.locator('span').first().textContent()) ?? '').trim()
  await incident.click()
  await page.getByRole('button', { name: 'View in Graph' }).click()
  await expect(page.getByTestId('vokb-entity-details')).toContainText(name, { timeout: 15_000 })
  return name
}
