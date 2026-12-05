import { beforeEach, describe, expect, test } from 'vitest'
import { useVokbNavigation } from './navigation'
import { useViewerStore } from '@/store/viewer-store'

const nav = () => useVokbNavigation.getState()

beforeEach(() => {
  useVokbNavigation.setState({
    selectedEntityKey: null, entityKeyHistory: [], entityKeyHistoryIndex: -1,
    guidedTourActive: false, guidedSequence: [], guidedLabels: [], guidedIndex: 0, tourPreviewKey: null,
  })
  useViewerStore.getState().clearSelection()
})

describe('VOKB navigation (navigationSlice parity)', () => {
  test('selections push history once; Back / Forward move through it and drive the viewer selection', () => {
    nav().selectEntityByKey('a')
    nav().selectEntityByKey('a')
    nav().selectEntityByKey('b')
    expect(nav().entityKeyHistory).toEqual(['a', 'b'])
    nav().navigateBack()
    expect(nav().selectedEntityKey).toBe('a')
    expect(useViewerStore.getState().focalNodeId).toBe('a')
    // The shell feeds the focal change back in: no second push.
    nav().selectEntityByKey('a')
    expect(nav().entityKeyHistory).toEqual(['a', 'b'])
    nav().navigateForward()
    expect(useViewerStore.getState().focalNodeId).toBe('b')
    // A new selection after going back truncates the forward branch.
    nav().navigateBack()
    nav().selectEntityByKey('c')
    expect(nav().entityKeyHistory).toEqual(['a', 'c'])
  })

  test('tour: start selects the seed; steps follow the sequence; leaving it stops the tour', () => {
    nav().startGuidedTour({ sequence: ['s', 'n1', 'n2'], labels: ['S', 'N1', 'N2'] })
    expect(useViewerStore.getState().focalNodeId).toBe('s')
    nav().guidedTourNext()
    expect(nav().guidedIndex).toBe(1)
    expect(useViewerStore.getState().focalNodeId).toBe('n1')
    // Clicking an upcoming stop jumps the tour there.
    nav().selectEntityByKey('n2')
    expect(nav().guidedIndex).toBe(2)
    // Selecting a node outside the sequence ends the tour.
    nav().selectEntityByKey('elsewhere')
    expect(nav().guidedTourActive).toBe(false)
  })

  test('deselecting stops a running tour', () => {
    nav().startGuidedTour({ sequence: ['s', 'n1'], labels: ['S', 'N1'] })
    nav().selectEntityByKey(null)
    expect(nav().guidedTourActive).toBe(false)
    expect(nav().selectedEntityKey).toBeNull()
  })

  test('start on the selected seed adds no second history entry', () => {
    nav().selectEntityByKey('s')
    nav().startGuidedTour({ sequence: ['s', 'n1'], labels: ['S', 'N1'] })
    expect(nav().entityKeyHistory).toEqual(['s'])
  })

  test('Exit returns to the seed by moving back in history; Forward replays the stops', () => {
    nav().selectEntityByKey('s')
    nav().startGuidedTour({ sequence: ['s', 'n1', 'n2'], labels: ['S', 'N1', 'N2'] })
    nav().guidedTourNext()
    nav().guidedTourNext()
    nav().stopGuidedTour()
    expect(nav().guidedTourActive).toBe(false)
    expect(nav().selectedEntityKey).toBe('s')
    expect(useViewerStore.getState().focalNodeId).toBe('s')
    expect(nav().entityKeyHistory).toEqual(['s', 'n1', 'n2'])
    expect(nav().entityKeyHistoryIndex).toBe(0)
    // The shell's feed sees no change and pushes nothing.
    nav().selectEntityByKey('s')
    expect(nav().entityKeyHistory).toEqual(['s', 'n1', 'n2'])
    nav().navigateForward()
    expect(nav().selectedEntityKey).toBe('n1')
  })

  test('Exit on the seed only ends the tour', () => {
    nav().selectEntityByKey('s')
    nav().startGuidedTour({ sequence: ['s', 'n1'], labels: ['S', 'N1'] })
    nav().stopGuidedTour()
    expect(nav().guidedTourActive).toBe(false)
    expect(nav().entityKeyHistory).toEqual(['s'])
    expect(nav().entityKeyHistoryIndex).toBe(0)
  })
})
