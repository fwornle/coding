// Relation-type canonicalization for the rendered graph + legend.
//
// 2026-06-19: the coding KG carries near-duplicate relation types that are the
// SAME relation written two ways — the LLM observation/insight generators emit
// free-text phrases ("implemented in", "contributes to", "originally developed
// in") alongside the canonical snake_case twins ("implemented_in",
// "contributes_to"). Rendered verbatim, the graph draws two distinct edge
// classes for one relation and the (rendered-derived) Legend RELATIONSHIPS
// section lists both — operator-visible duplication (#7).
//
// The fix folds ONLY space-containing free-text phrases into snake_case so they
// merge with their canonical twins. It deliberately leaves untouched:
//   - snake_case types:           `derived_from`, `related_to`
//   - single-word types:          `contains`, `about`, `mentions`, `serves`
//   - km-core's store bookkeeping `SUPERSEDED_BY`
// A blanket lowercase would mangle those, so the transform is intentionally
// narrow: spaces are the unambiguous signature of an un-normalized LLM phrase.
export function canonicalizeRelationType(type: string | null | undefined): string {
  if (typeof type !== 'string' || type.length === 0) return type ?? ''
  if (type.includes(' ')) {
    return type.trim().toLowerCase().replace(/\s+/g, '_')
  }
  return type
}

// ---------------------------------------------------------------------------
// The relation vocabulary (2026-12-22, lib/kb/relation-vocabulary.mjs)
// ---------------------------------------------------------------------------
//
// The coding KB's edges are seven types: contains, about, mentions,
// derived_from, serves, supersedes, related_to (plus km-core's SUPERSEDED_BY).
// Two of them place a node in the tree, and they point OPPOSITE ways:
//
//   contains  parent -> child   structure: System > Project > Component > …
//   about     child  -> parent  an artifact's ONE home: Observation | Digest |
//                               Insight -> the Project (or subsystem-area
//                               Component) it concerns
//
// Every reader that builds a child -> parent map goes through `parentEdgeOf`,
// so nothing has to remember which end of which type is the parent.

/** The edge types that place a node under a parent. */
export const PARENT_EDGE_TYPES: ReadonlySet<string> = new Set(['contains', 'about'])

/** The learning artifacts — the only classes an `about` edge may home. */
export const ARTIFACT_CLASSES: ReadonlySet<string> = new Set(['Observation', 'Digest', 'Insight'])

/** Insight -> Intent. */
export const SERVES_EDGE = 'serves'

/**
 * The (parent, child) pair a placing edge states, or null for any other edge.
 * `contains` names its parent in `from`; `about` names it in `to`.
 */
export function parentEdgeOf(
  r: { from: string; to: string; type?: string | null },
): { parent: string; child: string; type: string } | null {
  if (r.type === 'contains') return { parent: r.from, child: r.to, type: r.type }
  if (r.type === 'about') return { parent: r.to, child: r.from, type: r.type }
  return null
}

// ---------------------------------------------------------------------------
// Reference edges — hidden by default (2026-09-08, vocabulary 2026-12-22)
// ---------------------------------------------------------------------------
//
// Measured 2026-09-08, two edge types were 88% of the coding graph — the
// retired producer edge (13,090, 51%) and `mentions` (9,284, 36%) — and drawn
// all at once they were a grey wall with the structure somewhere underneath:
// 24,997 paths on the canvas with them, 3,189 without.
//
// Under the vocabulary the producer edge is gone (who captured an artifact is
// provenance, not placement). What remains that points ACROSS the tree rather
// than along it is `mentions` (artifact -> any structural node it names, any
// number of them) and `derived_from` (lineage: digest -> observations, insight
// -> digests, key insight -> evidence). Those are hidden by default. The tree
// itself — `contains`, `about` (one home per artifact), `serves`,
// `supersedes`, `related_to` — is what a knowledge-graph viewer is for.
//
// This is a DEFAULT, not a filter: the edges are loaded, counted in the stats
// bar, and listed in the Legend as hidden rows. Nothing is silently dropped —
// ApiClient.listRelations's OKB cap is the one place edges actually go away,
// and that one reports its own pre-cap total for exactly this reason.
export const PROVENANCE_RELATION_TYPES: readonly string[] = ['derived_from', 'mentions']

// km-core's own bookkeeping, not part of the relation vocabulary: entity
// merges and re-ingests close the old node and point it at its survivor with
// SUPERSEDED_BY (lib/km-core/src/maintenance/mergeEntities.ts). Upper-case by
// km-core's convention for store-internal edges (lib/kb/relation-vocabulary.mjs
// SYSTEM_RELATION_TYPES). Hidden by default like provenance, and listed after
// the content types in the Legend, marked as system.
export const SYSTEM_RELATION_TYPES: readonly string[] = ['SUPERSEDED_BY']

/** Relation types the viewer hides until a viewer turns them on. */
export const DEFAULT_HIDDEN_RELATION_TYPES: readonly string[] = [...PROVENANCE_RELATION_TYPES, ...SYSTEM_RELATION_TYPES]
