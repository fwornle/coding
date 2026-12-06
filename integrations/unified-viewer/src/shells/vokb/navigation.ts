// VOKB's navigation state (OKM viewer store/slices/navigationSlice.ts):
// entity history for Back / Forward, the guided tour and the pre-tour preview.
// Reducers are VOKB's. The slice's markdown-viewer half is not ported: in OKM
// HEAD nothing opens the viewer (openMarkdown is dispatched only from links
// inside an already-open document, and no first document is ever set).
//
// Selection itself lives in the unified viewer store (focalNodeId), which the
// canvas, triage and search write. `selectedEntityKey` here mirrors it:
// VokbShell feeds every focal change into `selectEntityByKey` (history push,
// tour sync), and the actions that move the selection themselves (Back,
// Forward, tour steps) set the mirror FIRST and then write the store, so the
// feed sees no change and pushes nothing twice.

import { create } from 'zustand'
import { useViewerStore } from '@/store/viewer-store'

interface VokbNavigationState {
  selectedEntityKey: string | null
  entityKeyHistory: string[]
  entityKeyHistoryIndex: number
  guidedTourActive: boolean
  guidedSequence: string[]
  guidedLabels: string[]
  guidedIndex: number
  tourPreviewKey: string | null

  selectEntityByKey: (key: string | null) => void
  navigateBack: () => void
  navigateForward: () => void
  startGuidedTour: (p: { sequence: string[]; labels: string[] }) => void
  stopGuidedTour: () => void
  setTourPreviewKey: (key: string | null) => void
  guidedTourNext: () => void
  guidedTourBack: () => void
  guidedTourGoTo: (idx: number) => void
}

const NO_TOUR = { guidedTourActive: false, guidedSequence: [] as string[], guidedLabels: [] as string[], guidedIndex: 0 }

function pushHistory(s: VokbNavigationState, key: string) {
  const entityKeyHistory = s.entityKeyHistory.slice(0, s.entityKeyHistoryIndex + 1)
  entityKeyHistory.push(key)
  return { entityKeyHistory, entityKeyHistoryIndex: entityKeyHistory.length - 1 }
}

/** Write the unified selection (what the canvas and panels render from). */
export function selectInViewer(key: string | null) {
  const store = useViewerStore.getState()
  if (key === null) {
    store.clearSelection()
    return
  }
  store.setSelection({
    nodeIds: new Set<string>([key]),
    bucketKeys: new Set<string>(),
    focal: { nodeId: key, bucketKey: null },
    highlightedRowKey: key,
    source: 'history',
  })
}

/**
 * Select an entity and switch to the Knowledge Graph, where the selection is
 * shown. From Issue Triage a bare selection changes nothing visible: the
 * Trending Patterns rail section is on screen in both modes, and its clicks
 * did nothing until something else had switched to the graph.
 */
export function showInGraph(key: string) {
  selectInViewer(key)
  useViewerStore.getState().setMode('kg')
}

export const useVokbNavigation = create<VokbNavigationState>((set, get) => ({
  selectedEntityKey: null,
  entityKeyHistory: [],
  entityKeyHistoryIndex: -1,
  ...NO_TOUR,
  tourPreviewKey: null,

  selectEntityByKey: (key) =>
    set((s) => {
      if (!key) {
        return { selectedEntityKey: null, tourPreviewKey: null, ...(s.guidedTourActive ? NO_TOUR : {}) }
      }
      if (s.selectedEntityKey === key) return {}
      const next: Partial<VokbNavigationState> = { selectedEntityKey: key, ...pushHistory(s, key) }
      if (s.guidedTourActive) {
        const idx = s.guidedSequence.indexOf(key)
        Object.assign(next, idx >= 0 ? { guidedIndex: idx } : NO_TOUR)
      }
      return next
    }),

  navigateBack: () => {
    const s = get()
    if (s.entityKeyHistoryIndex <= 0) return
    const idx = s.entityKeyHistoryIndex - 1
    const key = s.entityKeyHistory[idx]
    set({ entityKeyHistoryIndex: idx, selectedEntityKey: key })
    selectInViewer(key)
  },

  navigateForward: () => {
    const s = get()
    if (s.entityKeyHistoryIndex >= s.entityKeyHistory.length - 1) return
    const idx = s.entityKeyHistoryIndex + 1
    const key = s.entityKeyHistory[idx]
    set({ entityKeyHistoryIndex: idx, selectedEntityKey: key })
    selectInViewer(key)
  },

  startGuidedTour: ({ sequence, labels }) => {
    const s = get()
    const patch: Partial<VokbNavigationState> = {
      guidedTourActive: true, guidedSequence: sequence, guidedLabels: labels, guidedIndex: 0, tourPreviewKey: null,
    }
    // The seed is normally the current selection already: no second entry.
    if (sequence.length > 0 && sequence[0] !== s.selectedEntityKey) {
      Object.assign(patch, { selectedEntityKey: sequence[0], ...pushHistory(s, sequence[0]) })
    }
    set(patch)
    if (sequence.length > 0) selectInViewer(sequence[0])
  },

  // Exit returns to the seed by moving the history pointer back to the
  // seed's latest entry, as Back would. VOKB pushed the seed as a new entry,
  // which cut off the tour stops from Forward; here Forward still walks them.
  stopGuidedTour: () => {
    const s = get()
    const seed = s.guidedSequence[0]
    if (!s.guidedTourActive || seed === undefined || s.selectedEntityKey === seed) {
      set({ ...NO_TOUR, tourPreviewKey: null })
      return
    }
    const idx = s.entityKeyHistory.lastIndexOf(seed, s.entityKeyHistoryIndex)
    const history = idx >= 0 ? { entityKeyHistoryIndex: idx } : pushHistory(s, seed)
    set({ ...NO_TOUR, tourPreviewKey: null, selectedEntityKey: seed, ...history })
    selectInViewer(seed)
  },

  setTourPreviewKey: (key) => set({ tourPreviewKey: key }),

  guidedTourNext: () => {
    const s = get()
    if (!s.guidedTourActive || s.guidedIndex >= s.guidedSequence.length - 1) return
    get().guidedTourGoTo(s.guidedIndex + 1)
  },

  guidedTourBack: () => {
    const s = get()
    if (!s.guidedTourActive || s.guidedIndex <= 0) return
    get().guidedTourGoTo(s.guidedIndex - 1)
  },

  guidedTourGoTo: (idx) => {
    const s = get()
    if (!s.guidedTourActive || idx < 0 || idx >= s.guidedSequence.length) return
    const key = s.guidedSequence[idx]
    set({ guidedIndex: idx, selectedEntityKey: key, ...pushHistory(s, key) })
    selectInViewer(key)
  },
}))
