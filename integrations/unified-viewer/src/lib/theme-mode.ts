// Theme-mode persistence and resolution, kept out of the store module (whose
// state is session-only by contract, see viewer-store.test). The store seeds
// `themeMode` / `theme` from here; hooks/useThemeMode writes the choice back.

import type { ThemeMode, ThemePref } from '@/store/viewer-store'

/** The OS colour scheme; light where matchMedia is unavailable (jsdom / SSR). */
export function osTheme(): ThemePref {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return 'light'
  try {
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
  } catch {
    return 'light'
  }
}

/** Where the theme choice persists. A key of its own: the old 'viewer-theme'
 *  was written on every toggle but never read back, and honouring it now would
 *  pin pages whose users only ever followed the OS. */
export const THEME_MODE_KEY = 'viewer-theme-mode'

export function readPersistedThemeMode(): ThemeMode {
  try {
    const v = typeof window === 'undefined' ? null : window.localStorage.getItem(THEME_MODE_KEY)
    return v === 'light' || v === 'dark' ? v : 'system'
  } catch {
    return 'system'
  }
}

export function resolveTheme(mode: ThemeMode): ThemePref {
  return mode === 'system' ? osTheme() : mode
}
