// Slim system bar for shells that bring their own chrome (VOKB): only the
// VKB / VOKB switch and the theme toggle, nothing that competes with the
// system's own header. Decision 2026-12-05: /viewer/okb keeps VOKB's layout
// below this bar, so both systems stay reachable from either page.

import { Link, useParams } from 'react-router-dom'
import { Moon, Sun } from 'lucide-react'
import { SYSTEM_LABELS, VALID_SYSTEMS } from '@/config/system-endpoints'
import { useThemeToggle } from '@/hooks/useThemeToggle'

export function SystemSwitchBar() {
  const { system } = useParams<{ system: string }>()
  const { theme, toggleTheme } = useThemeToggle()
  return (
    <nav
      data-testid="system-switch-bar"
      className="h-8 flex-shrink-0 flex items-center justify-between px-3 bg-white dark:bg-gray-800 border-b border-gray-200 dark:border-gray-700"
    >
      <div className="flex items-center gap-3">
        {VALID_SYSTEMS.map((sys) => (
          <Link
            key={sys}
            to={`/viewer/${sys}`}
            data-testid={`system-switch-${sys}`}
            aria-current={sys === system ? 'page' : undefined}
            className={
              sys === system
                ? 'text-xs font-semibold text-blue-600 dark:text-blue-400'
                : 'text-xs text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-200'
            }
          >
            {SYSTEM_LABELS[sys]}
          </Link>
        ))}
      </div>
      <button
        type="button"
        onClick={toggleTheme}
        data-testid="theme-toggle"
        aria-label="Toggle theme"
        title={`Switch to ${theme === 'light' ? 'dark' : 'light'} mode`}
        className="p-1 rounded text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700"
      >
        {theme === 'light' ? <Moon className="h-3.5 w-3.5" /> : <Sun className="h-3.5 w-3.5" />}
      </button>
    </nav>
  )
}
