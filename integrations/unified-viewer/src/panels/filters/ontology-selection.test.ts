import { describe, expect, test } from 'vitest'
import { deselectClasses, isClassSelected, NONE_SENTINEL, selectClasses, toggleClass } from './ontology-selection'

const ALL = ['A', 'B', 'C', 'D']

describe('ontology selection sentinels', () => {
  test('[] means all, the sentinel means none', () => {
    expect(ALL.every((c) => isClassSelected([], c))).toBe(true)
    expect(ALL.some((c) => isClassSelected([NONE_SENTINEL], c))).toBe(false)
  })

  test('group "none" from the all-selected start removes only that group', () => {
    expect(deselectClasses([], ALL, ['A', 'B'])).toEqual(['C', 'D'])
  })

  test('removing the last classes gives "none", not [] ("all")', () => {
    expect(deselectClasses(['A'], ALL, ['A'])).toEqual([NONE_SENTINEL])
    expect(deselectClasses([], ALL, ALL)).toEqual([NONE_SENTINEL])
  })

  test('group "all" adds to the selection and keeps the others', () => {
    expect(selectClasses(['C'], ALL, ['A', 'B']).sort()).toEqual(['A', 'B', 'C'])
    expect(selectClasses([NONE_SENTINEL], ALL, ['A'])).toEqual(['A'])
  })

  test('one checkbox from the all-selected start unticks only that class', () => {
    expect(toggleClass([], ALL, 'B')).toEqual(['A', 'C', 'D'])
    expect(toggleClass(['B'], ALL, 'B')).toEqual([NONE_SENTINEL])
    expect(toggleClass([NONE_SENTINEL], ALL, 'B')).toEqual(['B'])
    expect(toggleClass(['A'], ALL, 'B')).toEqual(['A', 'B'])
  })
})
