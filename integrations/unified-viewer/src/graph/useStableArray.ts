// Keep an array's previous reference while its contents are unchanged.
//
// The live refresh (useRefreshOnStatsChange) refetches the whole graph whenever
// the store is written, and during a consolidation that is every few seconds.
// Each refetch yields a NEW entities array even when nothing on screen changed
// (react-query's structural sharing keeps the unchanged items, not the array),
// so every derived array was new too and the canvas — whose main effect keys
// on `visibleEntities` / `visibleRelations` — tore down and re-laid out the
// graph for observations nobody could see. With this, a refetch only redraws
// when what is drawn actually changed.

import { useRef } from 'react'

/** Same length and pairwise `same` → the arrays draw the same thing. */
export function sameItems<T>(a: readonly T[], b: readonly T[], same: (x: T, y: T) => boolean): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (!same(a[i], b[i])) return false
  return true
}

/** Returns the previous array when `next` holds the same items, else `next`. */
export function useStableArray<T>(next: T[], same: (x: T, y: T) => boolean = Object.is): T[] {
  const prev = useRef<T[]>(next)
  if (prev.current !== next && !sameItems(prev.current, next, same)) prev.current = next
  return prev.current
}

/** Relations draw by endpoints and type; re-homed edges are rebuilt each pass. */
export function sameRelation(x: { from: string; to: string; type?: string | null }, y: { from: string; to: string; type?: string | null }): boolean {
  return x === y || (x.from === y.from && x.to === y.to && (x.type ?? '') === (y.type ?? ''))
}
