import { describe, it, expect } from 'vitest'
import { canonicalizeRelationType, DEFAULT_HIDDEN_RELATION_TYPES, parentEdgeOf, PARENT_EDGE_TYPES, PROVENANCE_RELATION_TYPES, SYSTEM_RELATION_TYPES } from './relation-types'

describe('canonicalizeRelationType', () => {
  it('folds space-separated LLM phrases into snake_case', () => {
    expect(canonicalizeRelationType('implemented in')).toBe('implemented_in')
    expect(canonicalizeRelationType('contributes to')).toBe('contributes_to')
    expect(canonicalizeRelationType('originally developed in')).toBe('originally_developed_in')
  })

  it('merges a free-text phrase with its existing snake_case twin', () => {
    // The whole point of #7: both must collapse to one key.
    expect(canonicalizeRelationType('implemented in')).toBe(canonicalizeRelationType('implemented_in'))
    expect(canonicalizeRelationType('contributes to')).toBe(canonicalizeRelationType('contributes_to'))
  })

  it('leaves every vocabulary type and the store bookkeeping untouched', () => {
    for (const t of ['contains', 'about', 'mentions', 'derived_from', 'serves', 'supersedes', 'related_to', 'SUPERSEDED_BY']) {
      expect(canonicalizeRelationType(t)).toBe(t)
    }
  })

  it('handles trailing/leading whitespace and mixed case in phrases', () => {
    expect(canonicalizeRelationType('  Implemented In  ')).toBe('implemented_in')
  })

  it('is null/empty safe', () => {
    expect(canonicalizeRelationType(null)).toBe('')
    expect(canonicalizeRelationType(undefined)).toBe('')
    expect(canonicalizeRelationType('')).toBe('')
  })

  it('is idempotent', () => {
    const once = canonicalizeRelationType('implemented in')
    expect(canonicalizeRelationType(once)).toBe(once)
  })
})

describe('PROVENANCE_RELATION_TYPES', () => {
  it('names the reference edges, not the tree', () => {
    // Widening this set is a real decision — every addition removes structure
    // from the default view — so the contents are locked here rather than left
    // to drift. `about` is a home (one per artifact), not a reference.
    expect([...PROVENANCE_RELATION_TYPES].sort()).toEqual(['derived_from', 'mentions'])
    for (const t of PROVENANCE_RELATION_TYPES) expect(PARENT_EDGE_TYPES.has(t)).toBe(false)
  })

  it('holds types canonicalizeRelationType leaves alone', () => {
    // The store seeds `hiddenRelationTypes` with these, and the canvas matches
    // them against CANONICALIZED edge types. A member that canonicalized to
    // something else would hide nothing at all, silently.
    for (const t of PROVENANCE_RELATION_TYPES) {
      expect(canonicalizeRelationType(t)).toBe(t)
    }
  })
})

describe('SYSTEM_RELATION_TYPES', () => {
  it('is km-core bookkeeping, hidden by default beside provenance', () => {
    expect([...SYSTEM_RELATION_TYPES]).toEqual(['SUPERSEDED_BY'])
    expect([...DEFAULT_HIDDEN_RELATION_TYPES].sort()).toEqual(['SUPERSEDED_BY', 'derived_from', 'mentions'])
  })

  it('survives canonicalization, or hiding it would hide nothing', () => {
    for (const t of SYSTEM_RELATION_TYPES) expect(canonicalizeRelationType(t)).toBe(t)
  })
})

describe('parentEdgeOf', () => {
  it('contains names the parent in from', () => {
    expect(parentEdgeOf({ from: 'p', to: 'c', type: 'contains' })).toEqual({ parent: 'p', child: 'c', type: 'contains' })
  })

  it('about names the parent in to — child -> home', () => {
    expect(parentEdgeOf({ from: 'insight', to: 'project', type: 'about' })).toEqual({ parent: 'project', child: 'insight', type: 'about' })
  })

  it('every other edge places nothing', () => {
    for (const type of ['mentions', 'derived_from', 'serves', 'supersedes', 'related_to', 'SUPERSEDED_BY', undefined, null]) {
      expect(parentEdgeOf({ from: 'a', to: 'b', type })).toBeNull()
    }
  })
})
