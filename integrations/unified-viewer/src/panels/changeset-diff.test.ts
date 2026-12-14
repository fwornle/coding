// changeset-diff: what a changeset changes, for the Changes view.

import { describe, test, expect } from 'vitest'
import type { ChangeSet } from '@/api/ApiClient'
import { describeOps, diffWords, idsToFetch, summarize } from './changeset-diff'

const base: ChangeSet = {
  id: 'c1', source: 'migration', kind: 'update', ops: [],
  provenance: { provider: 'p', model: 'none', runId: 'r', timestamp: 't' },
  rationale: 'r', evidence: [], createdAt: 't', status: 'applied',
}

describe('diffWords', () => {
  test('keeps shared words and marks what went and came', () => {
    expect(diffWords('the old text here', 'the new text here')).toEqual([
      { kind: 'same', text: 'the ' },
      { kind: 'del', text: 'old' },
      { kind: 'add', text: 'new' },
      { kind: 'same', text: ' text here' },
    ])
  })
  test('very long texts fall back to removed + added', () => {
    const a = 'a '.repeat(1000)
    const b = 'b '.repeat(1000)
    expect(diffWords(a, b).map((p) => p.kind)).toEqual(['del', 'add'])
  })
})

describe('describeOps', () => {
  test('metadata is compared key by key; stamps are ignored', () => {
    const cs: ChangeSet = {
      ...base,
      ops: [{ type: 'mergeAttributes', id: 'e1', attributes: { metadata: { url: 'u', domain: 'raas', changeset: 'x', reviewedAt: '2026-12-13' } } }],
      undo: { entities: { e1: { id: 'e1', name: 'E', ontologyClass: 'C', metadata: { url: 'u', domain: 'kpifw' } } } },
    }
    const [v] = describeOps(cs)
    expect(v.fields).toEqual([
      { field: 'metadata.domain', before: 'kpifw', after: 'raas' },
      { field: 'metadata.reviewedAt', before: undefined, after: '2026-12-13', added: true },
    ])
  })

  test('a put over an entity that existed before is an update, otherwise an add', () => {
    const cs: ChangeSet = {
      ...base,
      ops: [
        { type: 'putEntity', entity: { id: 'e1', name: 'E', entityType: 'Insight', description: 'new' } },
        { type: 'putEntity', entity: { id: 'e2', name: 'F', entityType: 'Insight', description: 'fresh' } },
      ],
      undo: { entities: { e1: { id: 'e1', name: 'E', ontologyClass: 'Insight', entityType: 'Insight', description: 'old' }, e2: null } },
    }
    const [a, b] = describeOps(cs)
    expect(a).toMatchObject({ kind: 'update', fields: [{ field: 'description', before: 'old', after: 'new' }] })
    expect(b).toMatchObject({ kind: 'add', name: 'F', description: 'fresh' })
    expect(summarize([a, b])).toEqual(['1 updated (Insight): description', '1 added (Insight)'])
  })

  test('an applied changeset without undo shows new values only', () => {
    const cs: ChangeSet = { ...base, ops: [{ type: 'mergeAttributes', id: 'e1', attributes: { description: 'd' } }] }
    const [v] = describeOps(cs)
    expect(v.baseline).toBe('unknown')
    expect(v.fields).toEqual([{ field: 'description', after: 'd' }])
    expect(idsToFetch(cs)).toEqual(['e1'])
  })

  test('ids the undo record names are not fetched; relation ends put by the changeset neither', () => {
    const cs: ChangeSet = {
      ...base,
      ops: [
        { type: 'putEntity', entity: { id: 'n1', name: 'N', entityType: 'Insight' } },
        { type: 'addRelation', relation: { from: 'p1', to: 'n1', type: 'has_insight' } },
        { type: 'mergeAttributes', id: 'e1', attributes: { description: 'd' } },
      ],
      undo: { entities: { n1: null, e1: { id: 'e1', name: 'E', ontologyClass: 'C' } } },
    }
    expect(idsToFetch(cs)).toEqual(['n1', 'p1'])
  })
})
