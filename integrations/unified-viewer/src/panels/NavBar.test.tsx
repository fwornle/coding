// PATTERN SOURCE: 45-03-PLAN.md Task 2 NavBar behavior tests
//   + 55-07-PLAN.md Task 2 (NavBar Mode toggle)
//
//   Test 1: Three Link components with SYSTEM_LABELS, active link styled
//           with font-bold + accent underline.
//   Test 2: Theme menu — System (follows the OS, the default), Light, Dark;
//           the choice persists, System clears it.
//   Test 3: Keyboard-help IconButton has aria-label='Show keyboard shortcuts'
//           and calls onOpenHelpDialog.
//
// Phase 55:
//   Mode toggle: center-cluster <ToggleGroup type="single">, hidden when
//   entities.length === 0 unless the profile offers more than one mode. Its
//   items are the profile's `navBar.modes`: VKB only Knowledge Graph, VOKB
//   Issue Triage and Knowledge Graph.

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, render, screen, fireEvent, cleanup } from '@testing-library/react'
import { MemoryRouter, Routes, Route } from 'react-router-dom'
import { TooltipProvider } from '@/components/ui/tooltip'
import { useViewerStore } from '@/store/viewer-store'
import { THEME_MODE_KEY } from '@/lib/theme-mode'
import type { Entity } from '@/api/ApiClient'
import { NavBar } from './NavBar'

function renderAt(
  path: string,
  onOpenHelpDialog = vi.fn(),
  entities: ReadonlyArray<Entity> = [],
) {
  return render(
    <TooltipProvider delayDuration={0}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route
            path="/viewer/:system"
            element={
              <NavBar onOpenHelpDialog={onOpenHelpDialog} entities={entities} />
            }
          />
        </Routes>
      </MemoryRouter>
    </TooltipProvider>,
  )
}

function ent(id: string, ontologyClass: string, entityType?: string): Entity {
  return {
    id,
    name: id,
    ontologyClass,
    entityType: entityType ?? ontologyClass,
  } as Entity
}

describe('NavBar', () => {
  beforeEach(() => {
    useViewerStore.setState({ theme: 'light', themeMode: 'system' })
    window.localStorage.removeItem(THEME_MODE_KEY)
    cleanup()
  })

  test('Test 1: renders two NavLinks Coding/OKB; active matches :system (Phase 55)', () => {
    // Phase 55: 2-system viewer (CAP dropped per D-55-01b).
    renderAt('/viewer/okb')
    // 2026-06-11 rename: visible labels are 'VKB'/'VOKB' (slugs stay coding/okb).
    expect(screen.getByTestId('nav-link-coding')).toHaveTextContent('VKB')
    expect(screen.getByTestId('nav-link-okb')).toHaveTextContent('VOKB')
    // CAP nav link is gone.
    expect(screen.queryByTestId('nav-link-cap')).toBeNull()
    expect(screen.getByTestId('nav-link-okb')).toHaveAttribute('data-active', 'true')
    expect(screen.getByTestId('nav-link-coding')).toHaveAttribute('data-active', 'false')
    // Active link styled with font-bold + accent underline per UI-SPEC § Typography
    expect(screen.getByTestId('nav-link-okb').className).toMatch(/font-bold/)
    expect(screen.getByTestId('nav-link-okb').className).toMatch(/underline/)
  })

  test('Test 2: theme menu pins Light / Dark, persists, and System follows the OS', () => {
    // A controllable OS colour scheme.
    let osDark = true
    const listeners = new Set<() => void>()
    const original = window.matchMedia
    window.matchMedia = ((q: string) => ({
      matches: q.includes('dark') ? osDark : false,
      media: q,
      addEventListener: (_: string, f: () => void) => listeners.add(f),
      removeEventListener: (_: string, f: () => void) => listeners.delete(f),
    })) as unknown as typeof window.matchMedia
    try {
      renderAt('/viewer/coding')
      const trigger = screen.getByTestId('theme-menu')
      expect(trigger).toHaveAttribute('aria-label', 'Theme')
      expect(trigger).toHaveAttribute('data-mode', 'system')
      // System: the OS says dark, so the page is dark — and follows a switch.
      expect(useViewerStore.getState().theme).toBe('dark')
      expect(document.documentElement.classList.contains('dark')).toBe(true)
      osDark = false
      act(() => listeners.forEach((f) => f()))
      expect(useViewerStore.getState().theme).toBe('light')

      fireEvent.click(trigger)
      fireEvent.click(screen.getByTestId('theme-mode-dark'))
      expect(useViewerStore.getState().themeMode).toBe('dark')
      expect(useViewerStore.getState().theme).toBe('dark')
      expect(window.localStorage.getItem(THEME_MODE_KEY)).toBe('dark')
      // Pinned: an OS switch no longer moves it.
      act(() => listeners.forEach((f) => f()))
      expect(useViewerStore.getState().theme).toBe('dark')

      fireEvent.click(screen.getByTestId('theme-menu'))
      expect(screen.getByTestId('theme-mode-dark')).toHaveAttribute('aria-checked', 'true')
      fireEvent.click(screen.getByTestId('theme-mode-light'))
      expect(useViewerStore.getState().theme).toBe('light')

      fireEvent.click(screen.getByTestId('theme-menu'))
      fireEvent.click(screen.getByTestId('theme-mode-system'))
      expect(useViewerStore.getState().themeMode).toBe('system')
      expect(useViewerStore.getState().theme).toBe('light') // the OS is light now
      expect(window.localStorage.getItem(THEME_MODE_KEY)).toBeNull()
    } finally {
      window.matchMedia = original
    }
  })

  test('Test 3: Keyboard-help IconButton aria-label "Show keyboard shortcuts" + opens dialog binding', () => {
    const onOpenHelpDialog = vi.fn()
    renderAt('/viewer/coding', onOpenHelpDialog)
    const btn = screen.getByRole('button', { name: 'Show keyboard shortcuts' })
    expect(btn).toBeInTheDocument()
    fireEvent.click(btn)
    expect(onOpenHelpDialog).toHaveBeenCalledTimes(1)
  })

  test('Wordmark "Unified Viewer" present per UI-SPEC § Layout Contract row 1', () => {
    renderAt('/viewer/coding')
    expect(screen.getByTestId('viewer-wordmark')).toHaveTextContent('Unified Viewer')
  })

  // ------------------------- Phase 55 Mode toggle -------------------------

  test('coding: the mode switch shows before data, because Changes (the review queue) needs no graph', () => {
    renderAt('/viewer/coding', vi.fn(), [])
    expect(screen.getByTestId('viewer-mode-toggle')).toBeInTheDocument()
    expect(screen.getByTestId('mode-item-changes')).toHaveTextContent('Changes')
    fireEvent.click(screen.getByTestId('mode-item-changes'))
    expect(useViewerStore.getState().mode).toBe('changes')
  })

  test('coding: no Issue Triage even when incidents exist (triage is the okb shell)', () => {
    const entities: Entity[] = [
      ent('e1', 'Component'),
      ent('inc1', 'Incident', 'Incident'),
    ]
    renderAt('/viewer/coding', vi.fn(), entities)
    expect(screen.getByTestId('viewer-mode-toggle')).toBeInTheDocument()
    expect(screen.getByTestId('mode-item-kg')).toHaveTextContent('Knowledge Graph')
    expect(screen.getByLabelText('Knowledge Graph mode')).toBeInTheDocument()
    expect(screen.queryByTestId('mode-item-triage')).toBeNull()
  })

  test('okb: the mode switch offers Issue Triage and Knowledge Graph, even before data; no renderer toggle', () => {
    useViewerStore.setState({ mode: 'triage' })
    renderAt('/viewer/okb', vi.fn(), [])
    expect(screen.getByTestId('mode-item-triage')).toHaveTextContent('Issue Triage')
    expect(screen.getByTestId('mode-item-triage')).toHaveAttribute('data-state', 'on')
    fireEvent.click(screen.getByTestId('mode-item-kg'))
    expect(useViewerStore.getState().mode).toBe('kg')
    expect(screen.queryByTestId('renderer-toggle')).toBeNull()
    renderAt('/viewer/coding', vi.fn(), [])
    expect(screen.getByTestId('renderer-toggle')).toBeInTheDocument()
  })

  // ------------------------- Phase 55-12 ETM tail trigger -------------------------

  test('Phase 55-12: ETM tail trigger renders on coding tab when system === "coding"', () => {
    renderAt('/viewer/coding', vi.fn(), [])
    // 📡 (Radio) icon button — dynamic aria-label depends on etmSheetOpen.
    useViewerStore.setState({ etmSheetOpen: false })
    cleanup()
    renderAt('/viewer/coding', vi.fn(), [])
    expect(screen.getByTestId('etm-tail-trigger')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Open observation stream' })).toBeInTheDocument()
  })

  test('Phase 55-12: ETM tail trigger is NOT rendered on okb tab', () => {
    renderAt('/viewer/okb', vi.fn(), [])
    expect(screen.queryByTestId('etm-tail-trigger')).toBeNull()
  })

  test('Phase 55-12: ETM tail trigger aria-label flips when etmSheetOpen', () => {
    useViewerStore.setState({ etmSheetOpen: true })
    renderAt('/viewer/coding', vi.fn(), [])
    expect(screen.getByRole('button', { name: 'Close observation stream' })).toBeInTheDocument()
  })

  test('Phase 55-12: clicking ETM tail trigger toggles etmSheetOpen', () => {
    useViewerStore.setState({ etmSheetOpen: false })
    renderAt('/viewer/coding', vi.fn(), [])
    fireEvent.click(screen.getByTestId('etm-tail-trigger'))
    expect(useViewerStore.getState().etmSheetOpen).toBe(true)
    fireEvent.click(screen.getByTestId('etm-tail-trigger'))
    expect(useViewerStore.getState().etmSheetOpen).toBe(false)
  })

  test('Phase 55-12: when etmSheetOpen === false and there are recent observations, badge shows count', () => {
    const now = new Date()
    useViewerStore.setState({
      etmSheetOpen: false,
      etmObservations: [
        {
          id: 'a',
          agent: 'claude',
          project: 'p',
          content: 'c',
          artifacts: [],
          timestamp: now.toISOString(),
        },
        {
          id: 'b',
          agent: 'copilot',
          project: 'p',
          content: 'c',
          artifacts: [],
          timestamp: now.toISOString(),
        },
      ],
    })
    renderAt('/viewer/coding', vi.fn(), [])
    const badge = screen.getByTestId('etm-tail-trigger-badge')
    expect(badge.textContent).toBe('2')
  })

  describe('Blood version button', () => {
    const answer = (ui: string) => vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { headers: { 'X-Coding-Viewer-UI': ui } }))
    afterEach(() => { vi.restoreAllMocks() })

    test('links to the same page with ui=blood where the server has the build', async () => {
      answer('blood')
      renderAt('/viewer/coding?entity=abc&ui=react&mode=changes')
      expect(await screen.findByTestId('switch-to-blood')).toHaveAttribute('href', '/viewer/coding?entity=abc&ui=blood')
    })

    test('VKB leads back to the Blood version for a visitor it sent to VOKB', () => {
      renderAt('/viewer/okb?ui=blood')
      expect(screen.getByTestId('nav-link-coding')).toHaveAttribute('href', '/viewer/coding?ui=blood')
      cleanup()
      renderAt('/viewer/okb')
      expect(screen.getByTestId('nav-link-coding')).toHaveAttribute('href', '/viewer/coding')
    })

    test('is absent without the build, and on VOKB', async () => {
      const asked = answer('js')
      renderAt('/viewer/coding')
      await act(async () => {})
      expect(asked).toHaveBeenCalledTimes(1)
      expect(screen.queryByTestId('switch-to-blood')).toBeNull()
      cleanup()
      renderAt('/viewer/okb')
      await act(async () => {})
      expect(asked).toHaveBeenCalledTimes(1)
    })
  })
})
