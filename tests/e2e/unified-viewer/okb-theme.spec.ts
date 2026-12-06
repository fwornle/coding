// VOKB view 8 (plan S6): dark mode. The shell follows the theme, including
// native controls (VOKB: html.dark { color-scheme: dark }); the theme menu's
// System mode (the default) follows the OS; the NavBar — the same one VKB has —
// switches systems.

import { test, expect } from '@playwright/test'
import { openOkb, requireOkm, setTheme } from './okb-support'

const checkboxScheme = (page: import('@playwright/test').Page) =>
  page.evaluate(() => getComputedStyle(document.querySelector('[data-testid=vokb-rail] input[type=checkbox]')!).colorScheme)

test.describe('okb — theme and NavBar', () => {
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

  test('System mode follows the OS colour scheme; a pinned theme does not', async ({ page }) => {
    await page.emulateMedia({ colorScheme: 'dark' })
    await openOkb(page)
    const isDark = () => page.evaluate(() => document.documentElement.classList.contains('dark'))
    await expect(page.getByTestId('theme-menu')).toHaveAttribute('data-mode', 'system')
    await expect.poll(isDark).toBe(true)
    await page.emulateMedia({ colorScheme: 'light' })
    await expect.poll(isDark).toBe(false)

    await setTheme(page, 'dark')
    await expect(page.getByTestId('theme-menu')).toHaveAttribute('data-mode', 'dark')
    await page.emulateMedia({ colorScheme: 'light' })
    await page.reload()
    await expect(page.getByTestId('vokb-shell')).toBeVisible()
    await expect.poll(isDark).toBe(true) // the choice outlives a reload

    await page.getByTestId('theme-menu').click()
    await page.getByTestId('theme-mode-system').click()
    await expect.poll(isDark).toBe(false)
  })

  test('the NavBar switches to VKB and back', async ({ page }) => {
    await openOkb(page)
    await expect(page.getByTestId('nav-link-okb')).toHaveAttribute('aria-current', 'page')
    await page.getByTestId('nav-link-coding').click()
    await expect(page).toHaveURL(/\/viewer\/coding/)
    await expect(page.getByTestId('viewer-navbar')).toBeVisible()
    await expect(page.getByTestId('vokb-shell')).toHaveCount(0)
    await page.getByTestId('nav-link-okb').click()
    await expect(page.getByTestId('vokb-shell')).toBeVisible()
  })
})
