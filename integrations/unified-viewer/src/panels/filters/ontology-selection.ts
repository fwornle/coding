// Ontology class selection with the store's two sentinels:
//   []            "all visible"
//   ['__none__']  "none visible"
// Every edit materialises the effective selection first, so a group's "none"
// or a single unticked class never collapses back to [] (which would read as
// "all") and a single click never turns [] into just that class. Shared by
// the VKB OntologyFilter and the VOKB rail.

export const NONE_SENTINEL = '__none__'

export function isClassSelected(selected: readonly string[], cls: string): boolean {
  return selected.length === 0 || selected.includes(cls)
}

function materialise(selected: readonly string[], available: readonly string[]): string[] {
  if (selected.includes(NONE_SENTINEL)) return []
  if (selected.length === 0) return available.slice()
  return selected.slice()
}

const orNone = (next: string[]) => (next.length === 0 ? [NONE_SENTINEL] : next)

/** "all" on a group: add its classes, keep every other class as it is. */
export function selectClasses(selected: readonly string[], available: readonly string[], classes: readonly string[]): string[] {
  const next = new Set(materialise(selected, available))
  for (const c of classes) next.add(c)
  return Array.from(next)
}

/** "none" on a group: remove its classes, keep every other class as it is. */
export function deselectClasses(selected: readonly string[], available: readonly string[], classes: readonly string[]): string[] {
  const drop = new Set(classes)
  return orNone(materialise(selected, available).filter((c) => !drop.has(c)))
}

/** One class's checkbox. */
export function toggleClass(selected: readonly string[], available: readonly string[], cls: string): string[] {
  const base = materialise(selected, available)
  return base.includes(cls) ? orNone(base.filter((c) => c !== cls)) : [...base, cls]
}
