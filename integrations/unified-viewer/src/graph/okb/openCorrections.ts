// Open corrections: entities an OKB ingest flagged as "not yet fixed" — a
// Confluence page that contradicts the code, a page that needs an edit, a point
// in the code that needs a fix or an owner decision, two pages that contradict
// each other. The ingest stores `metadata.openCorrection = { since, kind, pages? }`
// (OKM src/ingestion/learn-parser.ts OpenCorrection) on the to-do entities an
// item creates. Same rules as OKM viewer/src/utils/openCorrections.ts.
//
// A correction is
//   'open'    while none of the pages it concerns has changed since `since`;
//   'recheck' once one has (its DocumentSource carries `changedAt`, set when a
//             re-ingest finds the page content changed): someone has to look.

import type { Entity } from '../types'

export type CorrectionKind = 'doc-drift' | 'change-request' | 'code-finding' | 'contradiction'
export type CorrectionStatus = 'open' | 'recheck'

export interface OpenCorrection {
  since: string
  kind: CorrectionKind
  pages?: string[]
}

export const CORRECTION_KIND_LABEL: Record<CorrectionKind, string> = {
  'doc-drift': 'documentation contradicts the code',
  'change-request': 'Confluence page needs an edit',
  'code-finding': 'code needs a fix or an owner decision',
  contradiction: 'two pages contradict each other',
}

/** The entity's open-correction marker, or undefined. */
export function openCorrectionOf(e: Pick<Entity, 'metadata'>): OpenCorrection | undefined {
  const c = (e.metadata as { openCorrection?: Partial<OpenCorrection> } | undefined)?.openCorrection
  if (!c || typeof c.since !== 'string' || typeof c.kind !== 'string') return undefined
  return c as OpenCorrection
}

/** Confluence page id → when its content last changed, from the DocumentSource nodes. */
export function pageChangeDates(entities: readonly { ontologyClass?: string; metadata?: Record<string, unknown> }[]): Map<string, string> {
  const out = new Map<string, string>()
  for (const e of entities) {
    if (e.ontologyClass !== 'DocumentSource') continue
    const m = (e.metadata ?? {}) as { confluencePageId?: unknown; changedAt?: unknown }
    if (typeof m.confluencePageId === 'string' && typeof m.changedAt === 'string') out.set(m.confluencePageId, m.changedAt)
  }
  return out
}

/** 'open', 'recheck', or undefined for an entity without a correction. */
export function correctionStatus(
  e: Pick<Entity, 'metadata'>,
  changedAt: ReadonlyMap<string, string>,
): CorrectionStatus | undefined {
  const c = openCorrectionOf(e)
  if (!c) return undefined
  const changed = (c.pages ?? []).some((p) => {
    const d = changedAt.get(p)
    return d !== undefined && d.slice(0, 10) > c.since
  })
  return changed ? 'recheck' : 'open'
}
