// VOKB's navigation state (OKM viewer store/slices/navigationSlice.ts):
// entity history for Back / Forward, the guided tour, the pre-tour preview and
// the markdown viewer's history. Reducers are VOKB's.
//
// Selection itself lives in the unified viewer store (focalNodeId), which the
// canvas, triage and search write. `selectedEntityKey` here mirrors it:
// VokbShell feeds every focal change into `selectEntityByKey` (history push,
// tour sync), and the actions that move the selection themselves (Back,
// Forward, tour steps) set the mirror FIRST and then write the store, so the
// feed sees no change and pushes nothing twice.

import { create } from 'zustand'
import { useViewerStore } from '@/store/viewer-store'

export interface MarkdownHistoryItem {
  filePath: string
  title: string
}

interface VokbNavigationState {
  selectedEntityKey: string | null
  entityKeyHistory: string[]
  entityKeyHistoryIndex: number
  guidedTourActive: boolean
  guidedSequence: string[]
  guidedLabels: string[]
  guidedIndex: number
  tourPreviewKey: string | null
  markdownFile: string | null
  markdownHistory: MarkdownHistoryItem[]
  markdownHistoryIndex: number

  selectEntityByKey: (key: string | null) => void
  navigateBack: () => void
  navigateForward: () => void
  startGuidedTour: (p: { sequence: string[]; labels: string[] }) => void
  stopGuidedTour: () => void
  setTourPreviewKey: (key: string | null) => void
  guidedTourNext: () => void
  guidedTourBack: () => void
  guidedTourGoTo: (idx: number) => void
  openMarkdown: (filePath: string, baseUrl: string) => void
  closeMarkdown: () => void
  markdownBack: () => void
  markdownForward: () => void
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

export const useVokbNavigation = create<VokbNavigationState>((set, get) => ({
  selectedEntityKey: null,
  entityKeyHistory: [],
  entityKeyHistoryIndex: -1,
  ...NO_TOUR,
  tourPreviewKey: null,
  markdownFile: null,
  markdownHistory: [],
  markdownHistoryIndex: -1,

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
    if (sequence.length > 0) Object.assign(patch, { selectedEntityKey: sequence[0], ...pushHistory(s, sequence[0]) })
    set(patch)
    if (sequence.length > 0) selectInViewer(sequence[0])
  },

  stopGuidedTour: () => set({ ...NO_TOUR, tourPreviewKey: null }),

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

  // VOKB resolved relative paths against its own server (localhost:8090);
  // here they resolve against the system's API base.
  openMarkdown: (path, baseUrl) =>
    set((s) => {
      const filePath = path.startsWith('http') ? path : `${baseUrl}${path.startsWith('/') ? '' : '/'}${path}`
      const title = filePath.split('/').pop() || filePath
      const markdownHistory = s.markdownHistory.slice(0, s.markdownHistoryIndex + 1)
      markdownHistory.push({ filePath, title })
      return { markdownHistory, markdownHistoryIndex: markdownHistory.length - 1, markdownFile: filePath }
    }),
  closeMarkdown: () => set({ markdownFile: null }),
  markdownBack: () =>
    set((s) => (s.markdownHistoryIndex > 0
      ? { markdownHistoryIndex: s.markdownHistoryIndex - 1, markdownFile: s.markdownHistory[s.markdownHistoryIndex - 1].filePath }
      : {})),
  markdownForward: () =>
    set((s) => (s.markdownHistoryIndex < s.markdownHistory.length - 1
      ? { markdownHistoryIndex: s.markdownHistoryIndex + 1, markdownFile: s.markdownHistory[s.markdownHistoryIndex + 1].filePath }
      : {})),
}))
