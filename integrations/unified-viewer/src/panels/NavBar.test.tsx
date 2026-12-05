// PATTERN SOURCE: 45-03-PLAN.md Task 2 NavBar behavior tests
//   + 55-07-PLAN.md Task 2 (NavBar Mode toggle)
//
//   Test 1: Three Link components with SYSTEM_LABELS, active link styled
//           with font-bold + accent underline.
//   Test 2: Theme-toggle IconButton has aria-label='Toggle theme';
//           clicking toggles `theme` in the store.
//   Test 3: Keyboard-help IconButton has aria-label='Show keyboard shortcuts'
//           and calls onOpenHelpDialog.
//
// Phase 55:
//   Mode toggle: center-cluster <ToggleGroup type="single">, hidden when
//   entities.length === 0. It holds only Knowledge Graph: Issue Triage is
//   the okb profile's own shell (shells/vokb, plan step S5), not this chrome.

import { describe, test, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, cleanup } from '@testing-library/react'
import { MemoryRouter, Routes, Route } from 'react-router-dom'
import { TooltipProvider } from '@/components/ui/tooltip'
import { useViewerStore } from '@/store/viewer-store'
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
    useViewerStore.setState({ theme: 'light' })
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

  test('Test 2: Theme-toggle IconButton has aria-label "Toggle theme" and toggles store', () => {
    renderAt('/viewer/coding')
    const btn = screen.getByRole('button', { name: 'Toggle theme' })
    expect(btn).toBeInTheDocument()
    expect(useViewerStore.getState().theme).toBe('light')
    fireEvent.click(btn)
    expect(useViewerStore.getState().theme).toBe('dark')
    fireEvent.click(btn)
    expect(useViewerStore.getState().theme).toBe('light')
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

  test('Phase 55: Mode ToggleGroup is HIDDEN when entities.length === 0', () => {
    renderAt('/viewer/coding', vi.fn(), [])
    expect(screen.queryByTestId('viewer-mode-toggle')).toBeNull()
  })

  test('Mode ToggleGroup holds only Knowledge Graph, even when incidents exist (triage is the okb shell)', () => {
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
})
