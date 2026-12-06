// The viewer's theme. `themeMode` is the user's choice — System (the default),
// Light or Dark — persisted under THEME_MODE_KEY; `theme` is what it resolves
// to, mirrored onto <html class="dark"> on mount and on every change. While the
// mode is System, an OS switch (macOS auto appearance, for one) follows live.
// Mounted by the NavBar, which every system's page carries.
//
// The class sync runs on mount too: the store starts in the resolved theme, but
// <html> only gets the class from this effect.

import { useEffect } from 'react'
import { useViewerStore, type ThemeMode, type ThemePref } from '@/store/viewer-store'
import { THEME_MODE_KEY, osTheme } from '@/lib/theme-mode'
import { Logger } from '@/lib/logging'

export function useThemeMode(): {
  theme: ThemePref
  mode: ThemeMode
  setMode: (m: ThemeMode) => void
} {
  const theme = useViewerStore((s) => s.theme)
  const mode = useViewerStore((s) => s.themeMode)
  const setThemeMode = useViewerStore((s) => s.setThemeMode)

  useEffect(() => {
    if (typeof document === 'undefined') return
    document.documentElement.classList.toggle('dark', theme === 'dark')
  }, [theme])

  useEffect(() => {
    if (mode !== 'system' || typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const mq = window.matchMedia('(prefers-color-scheme: dark)')
    const follow = () => useViewerStore.getState().setTheme(osTheme())
    follow()
    mq.addEventListener('change', follow)
    return () => mq.removeEventListener('change', follow)
  }, [mode])

  const setMode = (m: ThemeMode) => {
    setThemeMode(m)
    try {
      if (m === 'system') window.localStorage.removeItem(THEME_MODE_KEY)
      else window.localStorage.setItem(THEME_MODE_KEY, m)
    } catch {
      // ignore — quota / restricted contexts
    }
    Logger.info(Logger.Categories.PANELS, `Theme mode → ${m}`)
  }
  return { theme, mode, setMode }
}
