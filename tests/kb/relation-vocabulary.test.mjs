// The relation vocabulary (lib/kb/relation-vocabulary.mjs): the migration plan,
// and the guard that keeps retired edge types out of the code that writes or
// reads the graph — renaming the data while a writer keeps an old name brings
// the old type straight back.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { planVocabularyMigration, RELATION_TYPES, RETIRED_RELATION_TYPES } from '../../lib/kb/relation-vocabulary.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

const E = (id, cls, metadata = {}, name = id) => ({ id, name, ontologyClass: cls, entityType: cls, metadata })
const R = (from, type, to) => ({ from, type, to })
const tree = { project: 'coding', areas: [{ name: 'Session capture', nodes: [{ id: 'etm', name: 'ETM' }] }, { name: 'Runtime', nodes: [{ id: 'svc', name: 'Services' }] }] }

function fixture() {
  const entities = [
    E('sys', 'System'), E('proj', 'Project', {}, 'Coding'),
    E('lls', 'Component', {}, 'LiveLoggingSystem'),
    E('lls-dup', 'Component', {}, 'LiveLoggingSystem'),
    E('sub', 'SubComponent'), E('det', 'Detail'),
    E('obs', 'Observation', { project: 'coding' }), E('dig', 'Digest', { project: 'coding' }),
    E('key', 'Insight', { keyInsight: true, project: 'coding', area: 'Session capture' }),
    E('ev', 'Insight', { evidenceFor: 'key', project: 'coding' }),
    E('arch', 'Insight', { archivedAt: '2026-09-21', rolledUpInto: 'ev', project: 'coding' }),
    E('intent', 'Intent'),
    { id: 'noclass', name: 'unclassed', entityType: 'Insight', metadata: { project: 'coding' } },
  ]
  const relations = [
    R('sys', 'includes', 'proj'),
    R('proj', 'parent-child', 'lls'),
    R('lls', 'contains', 'sub'),
    R('sub', 'contains', 'det'),
    R('obs', 'capturedBy', 'sub'),
    R('dig', 'derivedFrom', 'obs'),
    R('ev', 'synthesizedFrom', 'dig'),
    R('proj', 'contains', 'dig'),
    R('proj', 'has_insight', 'key'),
    R('key', 'aggregates', 'ev'),
    R('proj', 'has_insight', 'ev'),
    R('ev', 'capturedBy', 'sub'),
    R('ev', 'mentions', 'det'),
    R('ev', 'mentions', 'lls'),
    R('intent', 'aggregates', 'arch'),
    R('det', 'implemented in', 'proj'),
    R('sub', 'SUPERSEDED_BY', 'sub2-gone'),
    R('lls-old-copy', 'SUPERSEDED_BY', 'lls'),
    R('lls-dup', 'SUPERSEDED_BY', 'lls'),
  ]
  let n = 0
  return planVocabularyMigration({ entities, relations, trees: new Map([['coding', tree]]), mintId: () => `area-${++n}` })
}
const after = (r) => [...r.plan.filter((p) => p.action !== 'delete').map((p) => p.new), ...r.add]
const has = (r, from, type, to) => after(r).some((e) => e.from === from && e.type === type && e.to === to)

test('every edge left is in the vocabulary or store bookkeeping', () => {
  const r = fixture()
  for (const e of after(r)) assert.ok([...RELATION_TYPES, 'SUPERSEDED_BY'].includes(e.type), `${e.type} is not in the vocabulary`)
})

test('structure: includes and parent-child become contains', () => {
  const r = fixture()
  assert.ok(has(r, 'sys', 'contains', 'proj'))
  assert.ok(has(r, 'sub', 'contains', 'det'))
})

test('lineage: derivedFrom, synthesizedFrom and key->evidence aggregates become derived_from', () => {
  const r = fixture()
  assert.ok(has(r, 'dig', 'derived_from', 'obs'))
  assert.ok(has(r, 'ev', 'derived_from', 'dig'))
  assert.ok(has(r, 'key', 'derived_from', 'ev'))
})

test('homes: the producer edge is dropped; every artifact is homed once, in its project', () => {
  const r = fixture()
  assert.ok(!after(r).some((e) => e.type === 'capturedBy'))
  assert.ok(!has(r, 'obs', 'about', 'sub'), 'the writer that captured it is not what it is about')
  assert.ok(has(r, 'obs', 'about', 'proj'), 'homed by metadata.project')
  assert.ok(has(r, 'dig', 'about', 'proj'), 'Project contains Digest is ownership, not structure')
  for (const id of ['obs', 'dig', 'ev', 'arch', 'noclass', 'key']) {
    assert.equal(after(r).filter((e) => e.from === id && e.type === 'about').length, 1, `${id} has exactly one home`)
  }
})

test('areas: a multi-area tree becomes Components under the Project; the key insight is homed in its area', () => {
  const r = fixture()
  assert.equal(r.putEntities.length, 2)
  const session = r.putEntities.find((e) => e.name === 'SessionCapture')
  assert.equal(session.ontologyClass, 'Component')
  assert.equal(session.metadata.kbTreeArea, true)
  assert.ok(has(r, 'proj', 'contains', session.id))
  assert.ok(has(r, 'key', 'about', session.id))
  assert.ok(!has(r, 'key', 'about', 'proj'))
})

test('a one-area tree makes no area', () => {
  let n = 0
  const r = planVocabularyMigration({
    entities: [E('p', 'Project'), E('k', 'Insight', { keyInsight: true, project: 'small', area: 'small' })],
    relations: [R('p', 'has_insight', 'k')],
    trees: new Map([['small', { project: 'small', areas: [{ name: 'small', nodes: [] }] }]]),
    mintId: () => `a${++n}`,
  })
  assert.equal(r.putEntities.length, 0)
  assert.ok(has(r, 'k', 'about', 'p'))
})

test('a retired Component: its edges move to the mapped area, and it is deleted', () => {
  const r = fixture()
  const session = r.putEntities.find((e) => e.name === 'SessionCapture').id
  assert.deepEqual(r.deleteEntities, ['lls', 'lls-dup'])
  assert.ok(has(r, session, 'contains', 'sub'))
  assert.ok(has(r, 'proj', 'contains', session))
  assert.ok(has(r, 'ev', 'mentions', session))
  assert.ok(!after(r).some((e) => e.from === 'lls' || e.to === 'lls'))
})

test('intents serve the live stand-in of an archived insight', () => {
  const r = fixture()
  assert.ok(has(r, 'key', 'serves', 'intent'), 'archived -> rolled into ev -> ev is evidence for key')
})

test('key insights mention what their evidence mentions', () => {
  const r = fixture()
  assert.ok(has(r, 'key', 'mentions', 'det'))
})

test('one-off types fold into related_to with the old name as reason; bookkeeping is kept', () => {
  const r = fixture()
  const e = after(r).find((x) => x.from === 'det' && x.to === 'proj')
  assert.equal(e.type, 'related_to')
  assert.equal(e.reason, 'implemented in')
  assert.ok(r.plan.some((p) => p.old.type === 'SUPERSEDED_BY' && p.action === 'keep'))
})

test('bookkeeping onto a retired legacy component follows it to the area instead of vanishing', () => {
  const r = fixture()
  assert.ok(r.deleteEntities.includes('lls'), 'fixture: LiveLoggingSystem is a legacy component')
  const p = r.plan.find((x) => x.old.from === 'lls-old-copy')
  assert.equal(p.action, 'rewrite')
  assert.equal(p.new.type, 'SUPERSEDED_BY')
  assert.notEqual(p.new.to, 'lls')
  assert.ok(!after(r).some((e) => r.deleteEntities.includes(e.from) || r.deleteEntities.includes(e.to)), 'no planned edge touches a deleted node')
})

test('bookkeeping between two copies of one legacy component is dropped, never a self-loop', () => {
  const r = fixture()
  assert.ok(r.deleteEntities.includes('lls-dup'), 'fixture: the second LiveLoggingSystem copy is legacy too')
  assert.equal(r.plan.find((x) => x.old.from === 'lls-dup').action, 'delete')
  assert.ok(!after(r).some((e) => e.from === e.to), 'no planned self-loop')
})

test('class repairs: an unclassed entity takes its entityType', () => {
  const r = fixture()
  assert.deepEqual(r.classRepairs.map((c) => [c.id, c.to]), [['noclass', 'Insight']])
})

test('re-planning an applied plan changes nothing', () => {
  const r = fixture()
  const live = after(r)
  const entities = [
    E('sys', 'System'), E('proj', 'Project', {}, 'Coding'), E('sub', 'SubComponent'), E('det', 'Detail'),
    E('obs', 'Observation', { project: 'coding' }), E('dig', 'Digest', { project: 'coding' }),
    E('key', 'Insight', { keyInsight: true, project: 'coding', area: 'Session capture' }),
    E('ev', 'Insight', { evidenceFor: 'key', project: 'coding' }), E('arch', 'Insight', { archivedAt: 'x', rolledUpInto: 'ev', project: 'coding' }),
    E('intent', 'Intent'), E('noclass', 'Insight', { project: 'coding' }),
    ...r.putEntities.map((e) => ({ ...e })),
  ]
  const again = planVocabularyMigration({
    entities, relations: live.filter((e) => e.type !== 'SUPERSEDED_BY'),
    trees: new Map([['coding', tree]]), mintId: () => 'never',
  })
  assert.equal(again.stats.rewrite, 0)
  assert.equal(again.stats.delete, 0)
  assert.equal(again.putEntities.length, 0)
  assert.equal(again.add.length, 0)
})

// ---- the guard ----------------------------------------------------------------
// Code that writes or reads graph edges. One-off repair/migration scripts that
// already ran are history and keep their names; this list is what runs now.
const LIVE_CODE = [
  'src/live-logging', 'lib/knowledge', 'lib/kb', 'scripts/observations-api-server.mjs', 'scripts/derive-intent-spine.mjs',
  'scripts/enrich-entity-sources.mjs', // obs-api runs its planner in-process
  'integrations/unified-viewer/src', 'integrations/semantic-analysis/src',
]
test('live code names no retired edge type', () => {
  const hits = []
  for (const t of RETIRED_RELATION_TYPES) {
    let out = ''
    try {
      out = execFileSync('rg', ['-n', '-a', '--fixed-strings', `'${t}'`, '-g', '!**/*.test.*', '-g', '!**/__tests__/**', '-g', '!lib/kb/relation-vocabulary.mjs', ...LIVE_CODE], { cwd: ROOT, encoding: 'utf8' })
    } catch { /* no match */ }
    for (const l of out.split('\n').filter(Boolean)) hits.push(`${t}: ${l.slice(0, 160)}`)
  }
  assert.deepEqual(hits, [], `retired edge types still named in live code:\n${hits.join('\n')}`)
})

test('area entity names are PascalCase with acronyms kept (UKB admits no other)', async () => {
  const { areaEntityName } = await import('../../lib/kb/relation-vocabulary.mjs')
  assert.equal(areaEntityName('LLM proxy and cost'), 'LLMProxyAndCost')
  assert.equal(areaEntityName('Semantic analysis (UKB)'), 'SemanticAnalysisUKB')
  assert.equal(areaEntityName('Session capture'), 'SessionCapture')
})
