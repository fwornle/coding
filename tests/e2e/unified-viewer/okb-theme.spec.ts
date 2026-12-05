// VOKB view 8 (plan S6): dark mode. The shell follows the theme, including
// native controls (VOKB: html.dark { color-scheme: dark }), and switching
// systems keeps VKB reachable from the slim system bar.

import { test, expect } from '@playwright/test'
import { openOkb, requireOkm, setTheme } from './okb-support'

const checkboxScheme = (page: import('@playwright/test').Page) =>
  page.evaluate(() => getComputedStyle(document.querySelector('[data-testid=vokb-rail] input[type=checkbox]')!).colorScheme)

test.describe('okb — theme and system bar', () => {
  test.beforeEach(async ({ request }) => requireOkm(request))

  test('dark and light: page theme and native checkboxes agree', async ({ page }) => {
    await openOkb(page)
    await setTheme(page, 'dark')
    await expect.poll(() => checkboxScheme(page)).toBe('dark')
    await expect(page.getByTestId('vokb-top-bar')).toHaveCSS('background-color', 'rgb(31, 41, 55)') // gray-800
    await setTheme(page, 'light')
    await expect.poll(() => checkboxScheme(page)).toBe('normal')
    await expect(page.getByTestId('vokb-top-bar')).toHaveCSS('background-color', 'rgb(255, 255, 255)')
  })

  test('system bar switches to VKB and back', async ({ page }) => {
    await openOkb(page)
    await expect(page.getByTestId('system-switch-okb')).toHaveAttribute('aria-current', 'page')
    await page.getByTestId('system-switch-coding').click()
    await expect(page).toHaveURL(/\/viewer\/coding/)
    await expect(page.getByTestId('viewer-navbar')).toBeVisible()
    await expect(page.getByTestId('vokb-shell')).toHaveCount(0)
    await page.getByTestId('nav-link-okb').click()
    await expect(page.getByTestId('vokb-shell')).toBeVisible()
  })
})
