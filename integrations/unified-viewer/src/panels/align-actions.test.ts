import { describe, expect, test } from 'vitest'
import type { ChangeSet } from '@/api/ApiClient'
import { actionNow, actionsFor, outcomeOf, withDefaults } from './align-actions'

const cs = (over: Partial<ChangeSet> = {}) => ({
  id: 'x', source: 'source-alignment', kind: 'source-edit', ops: [], status: 'accepted',
  sourceEdits: [{ target: { kind: 'confluence', source: 'c', itemId: 'c:1' }, current: 'a', proposed: 'b', action: 'comment' }],
  finding: { id: 'f', kind: 'contradiction' },
  ...over,
}) as unknown as ChangeSet

describe('align actions', () => {
  test('without KB settings the submitted action stands; with them, kind over default', () => {
    expect(actionNow(cs(), 0, null)).toBe('comment')
    expect(actionNow(cs(), 0, withDefaults({ confluence: { contradiction: 'edit' } }))).toBe('edit')
    expect(actionNow(cs({ finding: { kind: 'outdated' } as never }), 0, withDefaults({ confluence: { contradiction: 'edit' } }))).toBe('comment')
    expect(actionNow(cs(), 3, null)).toBe('none')
  })
  test('the last outcome per edit; actions per source kind', () => {
    const c = cs({ outcomes: [
      { edit: 0, action: 'comment', status: 'failed', by: 'a', at: '1' },
      { edit: 0, action: 'comment', status: 'done', by: 'a', at: '2' },
    ] })
    expect(outcomeOf(c, 0)?.status).toBe('done')
    expect(outcomeOf(c, -1)).toBeNull()
    expect(actionsFor('confluence')).not.toContain('pull-request')
    expect(actionsFor('code')).toContain('issue')
  })
})
