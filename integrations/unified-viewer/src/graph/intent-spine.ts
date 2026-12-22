// The intent spine — the second tree, and the one people actually navigate.
//
// WHY THIS IS A SEPARATE MODULE
//
// `hierarchy-parents.ts` derives ONE parent per node for the code tree
// (System → Project → Component → SubComponent → Detail). That tree answers
// "where does this live". It is the only half that can be falsified — a
// SubComponent either has files behind it or it does not — which is why it
// stays.
//
// This builds the other half, which answers "why is it like this": Intent →
// Insight, where an Intent aggregates the lessons that served one goal. The two
// are joined at the Insight and nowhere else. Folding this into
// `deriveParents` would put both in one ranking and reintroduce exactly the
// conflation the spine exists to remove — an Insight would acquire a single
// "parent" that is sometimes a goal and sometimes a module, decided by edge
// precedence rather than by meaning.
//
// WHAT THE DATA LOOKS LIKE
//
// An Insight `serves` an Intent: the edge points insight -> intent (from = the
// Insight, to = the Intent). Before the 2026-12-22 relation vocabulary it was
// `aggregates`, pointing the other way. That edge, and the Insight at its
// `from` end, is everything this module reads.
//
// WHERE THE CODE JOIN WENT
//
// An Intent also carries `metadata.codeEvidence`, naming the Components its
// Insights sit under. This module deliberately does NOT read it. The field was
// written by the spine derivation, whose `componentOf` walks `metadata.parentId`
// then the containment parent with no ranking, while the viewer's
// `deriveParents` ranks by level-distance, then edge type, then depth. The two
// disagree — on the largest intent, four of seven components differ — and the
// stored version omits the 19 Insights that reach no Component at all, so its
// counts do not sum to the row's own. Rendering it beside a tree built the
// other way would put two contradicting numbers on one row. `intent-code-reach`
// derives the join instead, from the same parent map the canvas draws with.
//
// WHY `serves` AND NOT `contains`
//
// One edge type per tree, deliberately. `contains` is the code tree's; dropping
// every `serves` edge reverts the intent spine whole and leaves the code
// tree untouched. That property is what made the spine safe to write at all,
// and reading it back through a different edge type would give it up.

import { SERVES_EDGE } from './relation-types'

/** Structurally minimal entity — see the same note in hierarchy-parents.ts. */
export interface IntentSpineEntity {
  id: string
  name: string
  ontologyClass?: unknown
  entityType?: unknown
  metadata?: Record<string, unknown>
}

export interface IntentSpineEdge {
  from: string
  to: string
  type?: string
}

export interface IntentSpineNode {
  id: string
  name: string
  ontologyClass: string
  level: number
  children: IntentSpineNode[]
  descendantCount: number
  /** Intent rows only: what the category excludes. The excludability test. */
  test?: string
}

/** The edge type that carries the intent spine, and only it: Insight -> Intent. */
export const INTENT_EDGE = SERVES_EDGE

function classOf(e: IntentSpineEntity): string {
  if (typeof e.ontologyClass === 'string' && e.ontologyClass) return e.ontologyClass
  if (typeof e.entityType === 'string' && e.entityType) return e.entityType
  return ''
}

/**
 * Build the intent spine.
 *
 * Returns Intent roots ordered by how much of the corpus each carries, each
 * holding its Insights by name. Empty when the store has no Intent entities —
 * which is the honest state for a project whose spine has never been derived,
 * and the caller renders that as "not derived" rather than as an empty tree.
 */
export function buildIntentSpine(
  entities: readonly IntentSpineEntity[],
  relations: readonly IntentSpineEdge[],
): IntentSpineNode[] {
  const intents = new Map<string, IntentSpineNode>()
  const insightById = new Map<string, IntentSpineEntity>()

  for (const e of entities) {
    const cls = classOf(e)
    if (cls === 'Intent') {
      const meta = e.metadata as Record<string, unknown> | undefined
      intents.set(e.id, {
        id: e.id,
        name: e.name,
        ontologyClass: 'Intent',
        level: 0,
        children: [],
        descendantCount: 0,
        test: typeof meta?.test === 'string' ? (meta.test as string) : undefined,
      })
    } else if (cls === 'Insight') {
      insightById.set(e.id, e)
    }
  }
  if (intents.size === 0) return []

  // An Insight serves an Intent once. A second edge to the same pair is a
  // writer that failed to probe — km-core's addRelation is not idempotent on
  // (from,to,type) — so dedupe on read rather than rendering the same lesson
  // twice under one goal.
  const seen = new Set<string>()
  for (const r of relations) {
    if ((r.type ?? '') !== INTENT_EDGE) continue
    // insight -[serves]-> intent: the Intent is the TARGET.
    const parent = intents.get(r.to)
    if (!parent) continue
    const child = insightById.get(r.from)
    if (!child) continue
    // NUL joins the pair because no entity id can contain one, so the key is
    // collision-free without escaping. Written as an ESCAPE, not the literal
    // byte it was until now: a raw NUL makes git classify this whole file as
    // binary, and every change to it then shows as "Bin 5819 -> 5661 bytes"
    // with no reviewable diff.
    const key = `${r.to}\u0000${r.from}`
    if (seen.has(key)) continue
    seen.add(key)
    parent.children.push({
      id: child.id,
      name: child.name,
      ontologyClass: 'Insight',
      level: 1,
      children: [],
      descendantCount: 0,
    })
  }

  const roots = [...intents.values()]
  for (const node of roots) {
    node.descendantCount = node.children.length
    node.children.sort((a, b) => a.name.localeCompare(b.name))
  }
  // Heaviest goal first: the top of this list is what the project actually
  // spent itself on, which is the first thing a reader descending from coarse
  // to fine wants to see. Name breaks ties so the order is stable across loads.
  roots.sort((a, b) => b.descendantCount - a.descendantCount || a.name.localeCompare(b.name))
  return roots
}
