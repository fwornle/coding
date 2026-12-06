// The NavBar's theme control: System (follow the OS — the default), Light or
// Dark. The trigger shows the chosen mode's icon; the menu marks the current
// one. State and persistence: hooks/useThemeMode.

import { useState } from 'react'
import { Check, Monitor, Moon, Sun, type LucideIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { useThemeMode } from '@/hooks/useThemeMode'
import type { ThemeMode } from '@/store/viewer-store'
import { cn } from '@/lib/utils'

const MODES: readonly { mode: ThemeMode; label: string; icon: LucideIcon }[] = [
  { mode: 'system', label: 'System', icon: Monitor },
  { mode: 'light', label: 'Light', icon: Sun },
  { mode: 'dark', label: 'Dark', icon: Moon },
]

export function ThemeMenu() {
  const { theme, mode, setMode } = useThemeMode()
  const [open, setOpen] = useState(false)
  const current = MODES.find((m) => m.mode === mode) ?? MODES[0]
  const tooltip = mode === 'system' ? `Theme: System (${theme === 'dark' ? 'Dark' : 'Light'})` : `Theme: ${current.label}`

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Tooltip>
        <TooltipTrigger asChild>
          <PopoverTrigger asChild>
            <Button
              variant="ghost"
              size="icon"
              type="button"
              aria-label="Theme"
              data-testid="theme-menu"
              data-mode={mode}
            >
              <current.icon className="h-4 w-4" />
            </Button>
          </PopoverTrigger>
        </TooltipTrigger>
        <TooltipContent>{tooltip}</TooltipContent>
      </Tooltip>
      <PopoverContent align="end" className="w-40 p-1" role="menu" aria-label="Theme" data-testid="theme-menu-content">
        {MODES.map(({ mode: m, label, icon: Icon }) => (
          <button
            key={m}
            type="button"
            role="menuitemradio"
            aria-checked={mode === m}
            data-testid={`theme-mode-${m}`}
            onClick={() => {
              setMode(m)
              setOpen(false)
            }}
            className={cn(
              'flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-sm hover:bg-accent hover:text-accent-foreground',
              mode === m && 'font-medium',
            )}
          >
            <Icon className="h-4 w-4" />
            <span className="flex-1 text-left">{label}</span>
            {mode === m && <Check className="h-4 w-4" />}
          </button>
        ))}
      </PopoverContent>
    </Popover>
  )
}
