// What a changeset actually changes, in terms a reviewer can judge.
//
// An op on the wire says little ("~ update 01a269df… description"). The
// gate's undo record holds every touched entity as it was before the apply,
// so an applied changeset can show the entity's name and class and each
// field before → after. A held changeset has no undo yet: its "before" is the
// entity as it is now, fetched by the panel. Without either (applied before
// undo existed) only the new values are known.

import type { ChangeSet, ChangeSetOp, Entity } from '@/api/ApiClient'

export interface FieldChange {
  field: string
  /** `undefined` = not known (no before-state recorded or fetched). */
  before?: unknown
  after?: unknown
  /** The field did not exist before (as opposed to: before not known). */
  added?: boolean
  removed?: boolean
}

export interface OpView {
  kind: 'add' | 'update' | 'delete' | 'link' | 'unlink'
  /** Entity id (entity ops) — the relation's ends for link/unlink. */
  id?: string
  name: string
  cls?: string
  fields: FieldChange[]
  /** Entity ops: description of the entity that is added or deleted. */
  description?: string
  rel?: { type: string; from: Ref; to: Ref }
  /** Whether "before" comes from the undo record, the live graph, or is unknown. */
  baseline: 'recorded' | 'live' | 'unknown'
}

export interface Ref {
  id: string
  name: string
  cls?: string
}

/** Fields every write stamps; they say nothing about what changed. */
const NOISE = new Set(['updatedAt', 'createdAt', 'lastConfirmedAt', 'lastConfirmedBy', 'confirmationCount'])
const NOISE_META = new Set(['changeset', 'provenance', 'trust', 'decayBreakdown'])

type UndoRecord = { entities?: Record<string, Entity | null> }

const undoOf = (cs: ChangeSet): UndoRecord | null =>
  cs.undo && typeof cs.undo === 'object' ? (cs.undo as UndoRecord) : null

/** Ids whose entity the panel should fetch to name or compare them. */
export function idsToFetch(cs: ChangeSet): string[] {
  const recorded = undoOf(cs)?.entities ?? {}
  const own = new Set(cs.ops.flatMap((op) => (op.type === 'putEntity' && op.entity.id ? [String(op.entity.id)] : [])))
  const ids = new Set<string>()
  const want = (id: string) => {
    if (!(id in recorded) || recorded[id] === null) ids.add(id)
  }
  if (cs.decision?.similarTo) ids.add(cs.decision.similarTo)
  for (const op of cs.ops) {
    if (op.type === 'mergeAttributes' || op.type === 'deleteEntity') want(String(op.id))
    else if (op.type === 'putEntity' && op.entity.id) want(String(op.entity.id))
    else if (op.type === 'addRelation' || op.type === 'removeRelation') {
      for (const end of [op.relation.from, op.relation.to]) if (!own.has(String(end))) want(String(end))
    }
  }
  return [...ids]
}

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null)

/** Field-by-field difference of `after` (the written attributes) against `before`. */
function fieldChanges(before: Entity | null | undefined, after: Record<string, unknown>, known: boolean): FieldChange[] {
  const out: FieldChange[] = []
  const prev = (before ?? {}) as Record<string, unknown>
  for (const [k, v] of Object.entries(after)) {
    if (k === 'id' || NOISE.has(k)) continue
    if (k === 'metadata' && v && typeof v === 'object') {
      const pm = (prev.metadata ?? {}) as Record<string, unknown>
      const nm = v as Record<string, unknown>
      for (const mk of new Set([...Object.keys(nm), ...(known ? Object.keys(pm) : [])])) {
        if (NOISE_META.has(mk)) continue
        if (known && same(pm[mk], nm[mk])) continue
        out.push({
          field: `metadata.${mk}`,
          ...(known ? { before: pm[mk] } : {}),
          after: nm[mk],
          ...(known && !(mk in pm) ? { added: true } : {}),
          ...(known && !(mk in nm) ? { removed: true } : {}),
        })
      }
      continue
    }
    if (known && same(prev[k], v)) continue
    out.push({ field: k, ...(known ? { before: prev[k] } : {}), after: v, ...(known && !(k in prev) ? { added: true } : {}) })
  }
  return out
}

/**
 * One view per op. `live` holds entities fetched by id: names for relation
 * ends, and the "before" of a held changeset.
 */
export function describeOps(cs: ChangeSet, live: Map<string, Entity> = new Map()): OpView[] {
  const recorded = undoOf(cs)?.entities
  const held = cs.status === 'held'
  const puts = new Map<string, { name: string; cls?: string }>()
  for (const op of cs.ops) {
    if (op.type === 'putEntity' && op.entity.id) {
      puts.set(String(op.entity.id), { name: op.entity.name, cls: op.entity.ontologyClass ?? op.entity.entityType })
    }
  }

  const before = (id: string): { e: Entity | null | undefined; baseline: OpView['baseline'] } => {
    if (recorded && id in recorded) return { e: recorded[id], baseline: 'recorded' }
    if (held) return { e: live.get(id) ?? null, baseline: 'live' }
    return { e: undefined, baseline: 'unknown' }
  }
  const ref = (id: string): Ref => {
    const e = recorded?.[id] ?? live.get(id)
    const p = puts.get(id)
    return { id, name: p?.name ?? e?.name ?? shortId(id), cls: p?.cls ?? e?.ontologyClass ?? e?.entityType }
  }

  return cs.ops.map((op: ChangeSetOp): OpView => {
    switch (op.type) {
      case 'putEntity': {
        const id = op.entity.id ? String(op.entity.id) : undefined
        const b = id ? before(id) : { e: null, baseline: 'recorded' as const }
        const cls = op.entity.ontologyClass ?? op.entity.entityType
        if (b.e) {
          return {
            kind: 'update', id, name: op.entity.name, cls, baseline: b.baseline,
            fields: fieldChanges(b.e, op.entity as Record<string, unknown>, true),
          }
        }
        return {
          kind: 'add', id, name: op.entity.name, cls, baseline: b.baseline,
          description: op.entity.description ? String(op.entity.description) : undefined,
          fields: [],
        }
      }
      case 'mergeAttributes': {
        const id = String(op.id)
        const b = before(id)
        const r = ref(id)
        return {
          kind: 'update', id, name: r.name, cls: r.cls, baseline: b.baseline,
          fields: fieldChanges(b.e, op.attributes, b.baseline !== 'unknown'),
        }
      }
      case 'deleteEntity': {
        const id = String(op.id)
        const b = before(id)
        const r = ref(id)
        return {
          kind: 'delete', id, name: r.name, cls: r.cls, baseline: b.baseline,
          description: b.e?.description ? String(b.e.description) : undefined,
          fields: [],
        }
      }
      case 'addRelation':
      case 'removeRelation': {
        const from = ref(String(op.relation.from))
        const to = ref(String(op.relation.to))
        return {
          kind: op.type === 'addRelation' ? 'link' : 'unlink',
          name: `${from.name} → ${to.name}`,
          rel: { type: String(op.relation.type ?? 'related_to'), from, to },
          fields: [], baseline: 'recorded',
        }
      }
      default:
        return { kind: 'update', name: 'unknown op', fields: [], baseline: 'unknown' }
    }
  })
}

/** One line over the whole changeset: "23 updated (DocumentSource): description". */
export function summarize(views: OpView[]): string[] {
  const groups = new Map<string, { n: number; fields: Set<string> }>()
  const verb: Record<OpView['kind'], string> = { add: 'added', update: 'updated', delete: 'deleted', link: 'links added', unlink: 'links removed' }
  for (const v of views) {
    const key = v.rel ? `${v.kind}|${v.rel.type}` : `${v.kind}|${v.cls ?? ''}`
    const g = groups.get(key) ?? { n: 0, fields: new Set<string>() }
    g.n += 1
    for (const f of v.fields) g.fields.add(f.field)
    groups.set(key, g)
  }
  return [...groups.entries()].map(([key, g]) => {
    const [kind, what] = key.split('|') as [OpView['kind'], string]
    const fields = g.fields.size ? `: ${[...g.fields].slice(0, 6).join(', ')}${g.fields.size > 6 ? ', …' : ''}` : ''
    return `${g.n} ${verb[kind]}${what ? ` (${what})` : ''}${fields}`
  })
}

/**
 * The existing entity a similarity rule compared the changeset with
 * (`decision.similarTo`), and the proposed entity to set beside it (the
 * changeset's first put).
 */
export function closestMatch(cs: ChangeSet, live: Map<string, Entity>):
  | { existing: Entity | null; id: string; proposed?: { name: string; description: string } }
  | null {
  const id = cs.decision?.similarTo
  if (!id) return null
  const put = cs.ops.find((op) => op.type === 'putEntity')
  return {
    id,
    existing: live.get(id) ?? null,
    ...(put && put.type === 'putEntity'
      ? { proposed: { name: put.entity.name, description: String(put.entity.description ?? '') } }
      : {}),
  }
}

export const shortId = (id: string) => (id.length > 12 ? `${id.slice(0, 8)}…` : id)

export function show(v: unknown): string {
  if (v === undefined) return ''
  if (v === null) return 'null'
  if (typeof v === 'string') return v
  return JSON.stringify(v)
}

export type DiffPart = { kind: 'same' | 'del' | 'add'; text: string }

/**
 * Word-level diff (LCS). Long texts that would need a large table fall back
 * to "all removed, all added", which is still readable side by side.
 */
export function diffWords(a: string, b: string): DiffPart[] {
  const x = a.split(/(\s+)/).filter((t) => t !== '')
  const y = b.split(/(\s+)/).filter((t) => t !== '')
  if (x.length * y.length > 400_000) {
    return [...(a ? [{ kind: 'del' as const, text: a }] : []), ...(b ? [{ kind: 'add' as const, text: b }] : [])]
  }
  const n = x.length
  const m = y.length
  const t: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1))
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      t[i][j] = x[i] === y[j] ? t[i + 1][j + 1] + 1 : Math.max(t[i + 1][j], t[i][j + 1])
    }
  }
  const out: DiffPart[] = []
  const push = (kind: DiffPart['kind'], text: string) => {
    const last = out[out.length - 1]
    if (last && last.kind === kind) last.text += text
    else out.push({ kind, text })
  }
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (x[i] === y[j]) {
      push('same', x[i])
      i++
      j++
    } else if (t[i + 1][j] >= t[i][j + 1]) push('del', x[i++])
    else push('add', y[j++])
  }
  while (i < n) push('del', x[i++])
  while (j < m) push('add', y[j++])
  return out
}
