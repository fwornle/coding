import { describe, expect, test } from 'vitest'
import { correctionStatus, openCorrectionOf, pageChangeDates } from './openCorrections'
import { isOkbEntityVisible } from './visibility'
import type { Entity } from '../types'

const ent = (id: string, over: Partial<Entity> = {}): Entity => ({
  id, name: id, ontologyClass: 'ActionItem', layer: 'evidence', metadata: { domain: 'raas' }, ...over,
})
const page = ent('ds', { ontologyClass: 'DocumentSource', metadata: { confluencePageId: '1761176449', changedAt: '2026-12-20T10:00:00Z', docKind: 'documentation' } })
const cr = ent('cr', { metadata: { openCorrection: { since: '2026-12-11', kind: 'change-request', pages: ['1761176449'] } } })
const finding = ent('cf', { metadata: { openCorrection: { since: '2026-12-11', kind: 'code-finding' } } })
const decision = ent('d', { ontologyClass: 'Decision', layer: 'pattern' })
const NO_FILTERS = { selectedLayers: [], selectedDomains: [], selectedOntologyClasses: [], showMergedOnly: false, hideDocNodes: false }

describe('open corrections', () => {
  test('marker is read, malformed ones ignored', () => {
    expect(openCorrectionOf(cr)?.kind).toBe('change-request')
    expect(openCorrectionOf(decision)).toBeUndefined()
    expect(openCorrectionOf(ent('x', { metadata: { openCorrection: { kind: 'doc-drift' } } }))).toBeUndefined()
  })
  test('open until a page it concerns changes after the check, then recheck', () => {
    const changed = pageChangeDates([page, cr])
    expect(correctionStatus(cr, changed)).toBe('recheck')
    expect(correctionStatus(cr, new Map([['1761176449', '2026-12-11T08:00:00Z']]))).toBe('open')
    expect(correctionStatus(finding, changed)).toBe('open')
    expect(correctionStatus(decision, changed)).toBeUndefined()
  })
  test('Hide Documentation hides only source pages; Hide Open Corrections only the flagged', () => {
    expect([page, cr, finding, decision].filter((e) => isOkbEntityVisible(e, { ...NO_FILTERS, hideDocNodes: true })).map((e) => e.id))
      .toEqual(['cr', 'cf', 'd'])
    expect([page, cr, finding, decision].filter((e) => isOkbEntityVisible(e, { ...NO_FILTERS, hideOpenCorrections: true })).map((e) => e.id))
      .toEqual(['ds', 'd'])
  })
})
