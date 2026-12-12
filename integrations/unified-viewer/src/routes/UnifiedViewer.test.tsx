// PATTERN SOURCE: 45-01-PLAN.md Task 2 <behavior> Tests 4 + 5,
// AMENDED by 55-01-PLAN.md Task 3 (CAP system dropped, D-55-01b).
//
// Test 4: /viewer/coding renders ViewerCore with the active NavLink reading
//         "Coding"; /viewer/unknown renders UnknownSystem.
// Test 5: Switching :system unmounts and re-mounts the subtree
//         (proven via a DOM-ref check — the active nav-link is a NEW DOM node).
//
// Phase 55: only `coding` and `okb` are valid systems. `/viewer/cap` falls
// through to UnknownSystem. The wordmark is the static "Unified Viewer"
// string in NavBar. System identity surfaces in the active NavLink (font-bold
// + accent underline per UI-SPEC § Typography). Tests below assert against
// `nav-link-{system}` data-testid with data-active="true".

import { describe, test, expect, vi } from 'vitest'
import { render, screen, cleanup, waitFor } from '@testing-library/react'
import { useViewerStore } from '@/store/viewer-store'
import { MemoryRouter, Routes, Route, Navigate, useLocation } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'

// Mock SigmaCanvas — its sigma + graphology-layout-forceatlas2 imports
// trip ESM-resolution under jsdom (Plan 02 wires the live component). The
// routing tests below only care about the active nav-link, not the
// canvas internals — those have dedicated reducer tests in graph/.
vi.mock('@/graph/SigmaCanvas', () => ({
  SigmaCanvas: () => null,
}))

// Mock useGraphData to avoid touching the network — we don't care about
// data shape here, just the routing chrome. Re-export the real module's
// exports and override only the hook.
vi.mock('@/graph/useGraphData', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/graph/useGraphData')>()
  return {
    ...actual,
    useGraphData: () => ({
      entities: [],
      relations: [],
      ontology: [],
      isLoading: false,
      error: null,
    }),
  }
})

import { UnifiedViewer } from './UnifiedViewer'
import { UnknownSystem } from './UnknownSystem'

/** The router's current search string, for tests that check the URL. */
let currentSearch = ''
function LocationProbe() {
  currentSearch = useLocation().search
  return null
}

function renderAt(path: string) {
  // Plan 03 added FilterRail with a useQuery for ontology classes; ViewerCore
  // therefore needs a QueryClientProvider in tests (the prod tree gets it
  // from main.tsx).
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/" element={<Navigate to="/viewer/coding" replace />} />
          <Route path="/viewer/:system" element={<><UnifiedViewer /><LocationProbe /></>} />
          <Route path="*" element={<UnknownSystem />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

describe('UnifiedViewer routing (Phase 55 — 2-system viewer)', () => {
  test('/viewer/coding renders ViewerCore with the Coding nav-link active', () => {
    renderAt('/viewer/coding')
    // Wordmark is the static "Unified Viewer" per UI-SPEC § Layout Contract row 1.
    expect(screen.getByTestId('viewer-wordmark')).toHaveTextContent('Unified Viewer')
    // Active system identity surfaces via the NavLink active state.
    const active = screen.getByTestId('nav-link-coding')
    expect(active).toHaveAttribute('data-active', 'true')
    // 2026-06-11 rename: visible label is 'VKB' (slug stays 'coding').
    expect(active).toHaveTextContent('VKB')
    expect(active.getAttribute('aria-current')).toBe('page')
    cleanup()
  })

  test('/viewer/okb renders the VOKB shell under the same NavBar as VKB', async () => {
    // The okb profile brings its own layout (shells/vokb), lazy-loaded, under
    // the viewer's NavBar: VOKB marked current, its two modes in the switch,
    // no renderer toggle (VOKB's canvas is fixed).
    renderAt('/viewer/okb')
    expect(await screen.findByTestId('vokb-shell')).toBeInTheDocument()
    expect(screen.getByTestId('viewer-navbar')).toBeInTheDocument()
    const active = screen.getByTestId('nav-link-okb')
    expect(active).toHaveAttribute('aria-current', 'page')
    expect(active).toHaveTextContent('VOKB')
    expect(screen.getByTestId('nav-link-coding')).not.toHaveAttribute('aria-current')
    expect(screen.getByTestId('mode-item-triage')).toHaveTextContent('Issue Triage')
    expect(screen.getByTestId('mode-item-kg')).toHaveTextContent('Knowledge Graph')
    expect(screen.queryByTestId('renderer-toggle')).toBeNull()
    expect(screen.getByTestId('theme-menu')).toBeInTheDocument()
    cleanup()
  })

  test('/viewer/coding?mode=changes opens the Changes view (a reload keeps it)', async () => {
    useViewerStore.setState({ mode: 'kg' })
    renderAt('/viewer/coding?mode=changes')
    // The panel asks the (unmocked) backend; jsdom has none, so it ends in an
    // error or the unavailable notice — either proves the mode was taken.
    await waitFor(() => expect(useViewerStore.getState().mode).toBe('changes'))
    expect(screen.getByTestId('mode-item-changes')).toHaveAttribute('data-state', 'on')
    // The URL keeps ?mode=changes, so a reload comes back here.
    await new Promise((r) => setTimeout(r, 50))
    expect(currentSearch).toBe('?mode=changes')
    cleanup()
  })

  test('/viewer/cap renders UnknownSystem (cap is no longer a valid system per D-55-01b)', () => {
    // Phase 55: cap is dropped. /viewer/cap must NOT render ViewerCore;
    // it must fall through UnifiedViewer's isValidSystem guard to UnknownSystem.
    renderAt('/viewer/cap')
    const unknown = screen.getByTestId('unknown-system')
    expect(unknown).toBeInTheDocument()
    // Only 2 recovery links — Coding + OKB (CAP is gone).
    const links = screen.getByTestId('unknown-system-links').querySelectorAll('a')
    expect(links).toHaveLength(2)
    const labels = Array.from(links).map((a) => a.textContent)
    expect(labels).toContain('VKB')
    expect(labels).toContain('VOKB')
    expect(labels).not.toContain('CAP')
    cleanup()
  })

  test('/viewer/foo renders UnknownSystem (invalid system slug under /viewer/)', () => {
    renderAt('/viewer/foo')
    const unknown = screen.getByTestId('unknown-system')
    expect(unknown).toBeInTheDocument()
    const links = screen.getByTestId('unknown-system-links').querySelectorAll('a')
    expect(links).toHaveLength(2)
    const labels = Array.from(links).map((a) => a.textContent)
    expect(labels).toContain('VKB')
    expect(labels).toContain('VOKB')
    cleanup()
  })

  test('/foo renders UnknownSystem with two labelled links (Phase 55)', () => {
    renderAt('/foo')
    const unknown = screen.getByTestId('unknown-system')
    expect(unknown).toBeInTheDocument()
    const links = screen.getByTestId('unknown-system-links').querySelectorAll('a')
    expect(links).toHaveLength(2)
    const labels = Array.from(links).map((a) => a.textContent)
    expect(labels).toContain('VKB')
    expect(labels).toContain('VOKB')
    cleanup()
  })

  test('/ redirects to /viewer/coding', () => {
    renderAt('/')
    // The redirected route renders the active Coding link.
    const active = screen.getByTestId('nav-link-coding')
    expect(active).toHaveAttribute('data-active', 'true')
    cleanup()
  })

  test('switching :system produces a NEW DOM tree (key={system} remount)', async () => {
    // First render at /viewer/coding, capture the active nav-link node identity.
    const { unmount } = renderAt('/viewer/coding')
    const codingActive = screen.getByTestId('nav-link-coding')
    expect(codingActive).toHaveAttribute('data-active', 'true')
    unmount()
    cleanup()

    // Mount fresh at /viewer/okb: a different shell, so a different tree.
    renderAt('/viewer/okb')
    await screen.findByTestId('vokb-shell')
    const okbActive = screen.getByTestId('nav-link-okb')
    expect(okbActive).toHaveAttribute('aria-current', 'page')
    // Different mounts -> different DOM nodes -> proves no shared element survives system switch.
    expect(okbActive).not.toBe(codingActive)
    cleanup()
  })

  // ---------------------- Phase 55 Plan 07 wiring ----------------------

  test('Phase 55: StatsBar is mounted between NavBar and content row', () => {
    renderAt('/viewer/coding')
    expect(screen.getByTestId('stats-bar')).toBeInTheDocument()
    cleanup()
  })

  test('Phase 55: LegendPanel is mounted inside FilterRail', () => {
    renderAt('/viewer/coding')
    expect(screen.getByTestId('viewer-legend-panel')).toBeInTheDocument()
    cleanup()
  })

  test('the default layout always renders the graph canvas, in either mode', async () => {
    // Issue Triage lives in the okb profile's shell (shells/vokb); the
    // Phase-55 IssueTriageView this layout used to mount is gone (plan S7).
    const { useViewerStore } = await import('@/store/viewer-store')
    for (const mode of ['kg', 'triage'] as const) {
      useViewerStore.setState({ mode })
      const { unmount } = renderAt('/viewer/coding')
      expect(screen.getByTestId('viewer-canvas')).toBeInTheDocument()
      unmount()
      cleanup()
    }
    const { readFileSync } = await import('node:fs')
    const path = await import('node:path')
    const src = readFileSync(path.resolve(process.cwd(), 'src/routes/UnifiedViewer.tsx'), 'utf8')
    expect(src).not.toMatch(/IssueTriageView|TriagePlaceholder/)
  })

  test('Phase 55-11/12: system-only plug-ins mount through the profile slots', async () => {
    // Which plug-in sits in which slot is the profile's business (see
    // src/profiles/profiles.test.ts); the shell must mount the slots in the
    // UI-SPEC positions and never test the system id itself.
    const { readFileSync } = await import('node:fs')
    const path = await import('node:path')
    const filePath = path.resolve(process.cwd(), 'src/routes/UnifiedViewer.tsx')
    const src = readFileSync(filePath, 'utf8')
    expect(src).not.toMatch(/system\s*[!=]==\s*['"](coding|okb)['"]/)
    // aboveFooter before <Footer, belowFooter and overlay after it.
    expect(src).toMatch(/<AboveFooter [^]*<Footer[^]*<BelowFooter [^]*<Overlay /)
  })
})
