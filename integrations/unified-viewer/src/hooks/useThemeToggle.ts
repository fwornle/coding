// The viewer's theme: the store's `theme`, persisted under 'viewer-theme', and
// mirrored onto <html class="dark"> on mount and on every change. Shared by
// every shell's theme toggle (VKB's NavBar, VOKB's system bar).
//
// The class sync runs on mount too: when localStorage persisted 'dark', the
// store loads 'dark' but <html> never got the class if only the click handler
// toggled it — the app stayed light and the first click seemed to do nothing.

import { useEffect } from 'react'
import { useViewerStore, type ThemePref } from '@/store/viewer-store'
import { Logger } from '@/lib/logging'

function persistTheme(t: 'light' | 'dark') {
  try {
    if (typeof window === 'undefined') return
    window.localStorage.setItem('viewer-theme', t)
  } catch {
    // ignore — quota / restricted contexts
  }
}

export function useThemeToggle(): { theme: ThemePref; toggleTheme: () => void } {
  const theme = useViewerStore((s) => s.theme)
  const setTheme = useViewerStore((s) => s.setTheme)

  useEffect(() => {
    if (typeof document === 'undefined') return
    document.documentElement.classList.toggle('dark', theme === 'dark')
  }, [theme])

  const toggleTheme = () => {
    const next = theme === 'light' ? 'dark' : 'light'
    setTheme(next)
    persistTheme(next)
    Logger.info(Logger.Categories.PANELS, `Theme switched to ${next}`)
  }
  return { theme, toggleTheme }
}
