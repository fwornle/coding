// The coding KB's relation vocabulary, and the plan that moves a graph onto it.
//
// SEVEN types, each with fixed endpoint classes. Anything a writer adds must be
// one of these (tests/kb/relation-vocabulary.test.mjs keeps the old names out
// of the writers):
//
//   contains      structure only: System > Project > Component > SubComponent > Detail
//   about         an artifact's ONE home: Observation | Digest | Insight -> the Project (or
//                 subsystem area) it concerns. Who PRODUCED it is provenance, not an edge:
//                 the old `capturedBy` (every observation -> the writer, every insight ->
//                 the consolidator) is dropped, not renamed.
//   mentions      an artifact -> a structural node it references (any number)
//   derived_from  lineage: Digest -> Observation, Insight -> Digest, key -> evidence Insight
//   serves        Insight -> Intent
//   supersedes    new -> old, same class
//   related_to    anything else; metadata.reason says what
//
// km-core's own `SUPERSEDED_BY` (old -> new version chain, written by its
// merges and walked forward by its history reads, shared with OKM) is store
// bookkeeping, not knowledge vocabulary, and is left as it is.
//
// The Component level is the subsystem tree's AREAS (config/kb-tree,
// ~/.coding/kb-tree): one Component per area under its Project, and a key
// insight's home is its area. A tree with a single area (every small project)
// gets none: its key insights are homed in the Project. Coding's eight older Components are retired
// into the areas named in LEGACY_COMPONENT_AREA.
//
// `planVocabularyMigration` is pure: it takes the graph as arrays and returns
// what to change. obs-api applies it through the store (so deletions become
// tombstones and the merge on load does not bring old edges back);
// scripts/kb-consolidate-relations.mjs prints it.

import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import yaml from 'js-yaml'
import { projectEntityName } from './graph-anchors.mjs'

export const RELATION_TYPES = Object.freeze(['contains', 'about', 'mentions', 'derived_from', 'serves', 'supersedes', 'related_to'])
/** Store bookkeeping that the vocabulary leaves alone. */
export const SYSTEM_RELATION_TYPES = Object.freeze(['SUPERSEDED_BY'])
/** Every type the vocabulary replaced. */
export const RETIRED_RELATION_TYPES = Object.freeze([
  'includes', 'parent-child', 'has_insight', 'capturedBy', 'derivedFrom', 'synthesizedFrom', 'aggregates',
  'implemented in', 'implemented_in', 'contributes to', 'contributes_to', 'originally developed in',
])

export const STRUCTURE_CLASSES = Object.freeze(['System', 'Project', 'Component', 'SubComponent', 'Detail'])
const LEVEL = { System: 0, Project: 1, Component: 2, SubComponent: 3, Detail: 4 }
const ARTIFACT = new Set(['Observation', 'Digest', 'Insight'])
const STRUCT = new Set(STRUCTURE_CLASSES)
export const CLASS_FOLD = Object.freeze({ OnlineObservation: 'Observation', OnlineDigest: 'Digest', OnlineInsight: 'Insight' })

/** Coding's pre-tree Components and the area each folds into. */
export const LEGACY_COMPONENT_AREA = Object.freeze({
  Trajectory: 'Session capture',
  LiveLoggingSystem: 'Session capture',
  KnowledgeManagement: 'Knowledge pipeline',
  SemanticAnalysis: 'Semantic analysis (UKB)',
  ConstraintSystem: 'Guardrails',
  LLMAbstraction: 'LLM proxy and cost',
  DockerizedServices: 'Runtime',
  CodingPatterns: 'Docs and ways of working',
})

/**
 * An area's entity name: PascalCase, acronyms kept — `LLM proxy and cost` ->
 * `LLMProxyAndCost`, `Semantic analysis (UKB)` -> `SemanticAnalysisUKB`. UKB's
 * entity gate admits PascalCase names only, and the area Components are the
 * same nodes its component manifest names. The readable label stays in
 * `metadata.area`.
 */
export function areaEntityName(label) {
  return String(label).split(/[^A-Za-z0-9]+/).filter(Boolean).map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join('')
}

/** Subsystem trees: committed ones first, then this machine's; one per project. */
export function loadKbTrees({ repo, home = os.homedir() } = {}) {
  const dirs = [path.join(repo, 'config/kb-tree'), path.join(home, '.coding/kb-tree')].filter((d) => fs.existsSync(d))
  const trees = new Map()
  for (const d of dirs) {
    for (const f of fs.readdirSync(d)) {
      if (!/^[^_].*\.yaml$/.test(f) || f.endsWith('.cross.yaml')) continue
      const t = yaml.load(fs.readFileSync(path.join(d, f), 'utf8'))
      if (t?.project && Array.isArray(t.areas) && !trees.has(t.project)) trees.set(t.project, t)
    }
  }
  return trees
}

const metaOf = (e) => (e?.metadata && typeof e.metadata === 'object' ? e.metadata : {})

/**
 * @param {object} g
 * @param {Array<{id,name,ontologyClass?,entityType?,metadata?}>} g.entities   live entities
 * @param {Array<{from,type,to,metadata?}>} g.relations                        live relations
 * @param {Set<string>} [g.retiredIds]   ids of retired entities (valid_until set)
 * @param {Map<string,object>} g.trees   project id -> subsystem tree
 * @param {() => string} g.mintId        new entity id
 * @param {string} [g.now]
 */
export function planVocabularyMigration({ entities, relations, retiredIds = new Set(), trees, mintId, now = new Date().toISOString() }) {
  // ---- entities ------------------------------------------------------------
  const ent = new Map()
  const classRepairs = []
  for (const e of entities) {
    const m = metaOf(e)
    let cls = e.ontologyClass ?? null
    if (!cls && e.entityType) { classRepairs.push({ id: e.id, name: e.name, from: null, to: e.entityType }); cls = e.entityType }
    if (CLASS_FOLD[cls]) { classRepairs.push({ id: e.id, name: e.name, from: cls, to: CLASS_FOLD[cls] }); cls = CLASS_FOLD[cls] }
    const kind = m.keyInsight === true ? 'key' : m.evidenceFor ? 'evidence' : m.archivedAt ? 'archived' : 'live'
    ent.set(e.id, { id: e.id, name: e.name, cls, kind, meta: m })
  }

  // ---- areas ---------------------------------------------------------------
  // A project's entity: the one its key insights hang off (has_insight from
  // the key-insight build), else the Project whose metadata.project names it.
  const projectEntity = new Map()
  const projectByName = new Map()
  for (const e of ent.values()) if (e.cls === 'Project') projectByName.set(e.name, e.id)
  const projectIdFor = (project) => projectEntity.get(project) ?? projectByName.get(projectEntityName(project))
  // Before the migration that is has_insight Project -> key insight; after it,
  // about key insight -> Project (one-area trees) or Project contains area.
  for (const r of relations) {
    const a = ent.get(r.from), b = ent.get(r.to)
    if (r.type === 'has_insight' && b?.kind === 'key' && a?.cls === 'Project' && b.meta.project) projectEntity.set(b.meta.project, r.from)
    else if (r.type === 'about' && a?.kind === 'key' && b?.cls === 'Project' && a.meta.project) projectEntity.set(a.meta.project, r.to)
    else if (r.type === 'contains' && a?.cls === 'Project' && b?.meta?.kbTreeArea === true && b.meta.project) projectEntity.set(b.meta.project, r.from)
  }
  for (const e of ent.values()) {
    if (e.cls === 'Project' && typeof e.meta.project === 'string' && !projectEntity.has(e.meta.project)) projectEntity.set(e.meta.project, e.id)
  }
  const existingArea = new Map()
  for (const e of ent.values()) {
    if (e.cls === 'Component' && e.meta.kbTreeArea === true) existingArea.set(`${e.meta.project}\u0000${e.meta.area}`, e.id)
  }
  // A Component UKB already wrote under the area's name is the same node.
  const componentByName = new Map()
  for (const e of ent.values()) if (e.cls === 'Component' && e.meta.kbTreeArea !== true) componentByName.set(e.name, e.id)
  const putEntities = []
  const areaId = new Map() // `${project}\0${area}` -> id
  const areaAdds = []
  const unplacedTrees = []
  for (const [project, tree] of trees) {
    // A one-area tree's area IS the project (named after it): a node between
    // the project and its key insights would carry nothing. Those key insights
    // stay homed in the Project.
    if (tree.areas.length < 2) continue
    const pid = projectIdFor(project)
    if (!pid) { unplacedTrees.push(project); continue }
    for (const a of tree.areas) {
      const k = `${project}\u0000${a.name}`
      let id = existingArea.get(k)
      if (!id) {
        id = componentByName.get(areaEntityName(a.name)) ?? mintId()
        putEntities.push({
          id, name: areaEntityName(a.name), entityType: 'Component', ontologyClass: 'Component', layer: 'pattern',
          description: `${a.name} — an area of ${project}: ${a.nodes.map((n) => n.name).join('; ')}.`,
          metadata: { kbTreeArea: true, project, area: a.name, nodes: a.nodes.map((n) => n.id), source: 'kb-tree', createdAt: now },
        })
        ent.set(id, { id, name: areaEntityName(a.name), cls: 'Component', kind: 'live', meta: { kbTreeArea: true, project, area: a.name } })
      }
      areaId.set(k, id)
      areaAdds.push({ from: pid, type: 'contains', to: id })
    }
  }

  // Coding's older Components: their edges move to the mapped area.
  const legacy = new Map() // legacy id -> area id
  const legacyUnmapped = []
  for (const e of ent.values()) {
    if (e.cls !== 'Component' || e.meta.kbTreeArea === true) continue
    const area = LEGACY_COMPONENT_AREA[e.name]
    const target = area && areaId.get(`coding\u0000${area}`)
    if (target) legacy.set(e.id, target)
    else legacyUnmapped.push(e.name)
  }
  const swap = (id) => legacy.get(id) ?? id

  const liveInsight = (id, seen = new Set()) => {
    const e = ent.get(id)
    if (!e || seen.has(id)) return null
    seen.add(id)
    if (e.kind === 'key' || e.kind === 'live') return id
    if (e.kind === 'evidence') return ent.has(e.meta.evidenceFor) ? e.meta.evidenceFor : null
    if (e.meta.rolledUpInto) return liveInsight(e.meta.rolledUpInto, seen)
    return null
  }

  // ---- edges ---------------------------------------------------------------
  const plan = []
  for (const r of relations) {
    const o = { from: r.from, type: r.type, to: r.to }
    if (SYSTEM_RELATION_TYPES.includes(r.type)) {
      // Kept as is, unless an end is a legacy Component about to be deleted:
      // deleting it would take the edge with it and cut the supersession chain
      // (retired copy -> component), so the edge follows the component to its area.
      // Two copies of one component land on the same area: "area superseded by
      // itself" says nothing and the store refuses a self-loop, so it goes.
      const moved = { from: swap(r.from), type: r.type, to: swap(r.to) }
      if (moved.from === moved.to && r.from !== r.to) plan.push({ old: o, action: 'delete', rule: 'store bookkeeping between two copies of one component' })
      else if (moved.from !== r.from || moved.to !== r.to) plan.push({ old: o, action: 'rewrite', rule: 'store bookkeeping follows its component to the area', new: moved })
      else plan.push({ old: o, action: 'keep', rule: 'store bookkeeping', new: o })
      continue
    }
    const a0 = ent.get(r.from), b0 = ent.get(r.to)
    if (!a0 || !b0) {
      const why = [a0 ? null : (retiredIds.has(r.from) ? 'from retired' : 'from missing'), b0 ? null : (retiredIds.has(r.to) ? 'to retired' : 'to missing')].filter(Boolean).join(', ')
      plan.push({ old: o, action: 'delete', rule: `edge onto a node that is gone (${why})` })
      continue
    }
    const from = swap(r.from), to = swap(r.to)
    const A = ent.get(from).cls, B = ent.get(to).cls
    const moved = from !== r.from || to !== r.to ? ' (re-pointed from a retired Component)' : ''
    const rw = (type, f, t, rule, reason) => {
      const n = { from: f, type, to: t, ...(reason ? { reason } : {}) }
      const same = n.from === o.from && n.to === o.to && n.type === o.type
      plan.push({ old: o, action: same ? 'keep' : 'rewrite', rule: rule + moved, new: n })
    }
    if (from === to) { plan.push({ old: o, action: 'delete', rule: 'self-edge after re-pointing' }); continue }
    switch (r.type) {
      case 'contains': case 'includes': case 'parent-child':
        if (STRUCT.has(A) && STRUCT.has(B)) rw('contains', from, to, 'structure')
        else if (STRUCT.has(A) && ARTIFACT.has(B)) rw('about', to, from, 'ownership is not containment')
        else rw('related_to', from, to, 'contains outside the structure', r.type)
        break
      case 'has_insight': {
        const k = ent.get(to)
        if (k.kind === 'key' && areaId.has(`${k.meta.project}\u0000${k.meta.area}`)) {
          rw('about', to, areaId.get(`${k.meta.project}\u0000${k.meta.area}`), 'key insight homed in its area')
        } else if (ARTIFACT.has(B)) rw('about', to, from, 'artifact home (inverted)')
        else if (STRUCT.has(B)) rw('contains', from, to, 'has_insight onto a structural node')
        else rw('related_to', from, to, `has_insight onto ${B}`, r.type)
        break
      }
      case 'capturedBy':
        plan.push({ old: o, action: 'delete', rule: 'producer is provenance, not a home (metadata.provenance keeps it)' })
        break
      case 'mentions':
        rw('mentions', from, to, 'unchanged')
        break
      case 'derivedFrom': case 'synthesizedFrom':
        rw('derived_from', from, to, 'lineage')
        break
      case 'aggregates':
        if (A === 'Intent') {
          const live = liveInsight(to)
          if (!live) plan.push({ old: o, action: 'delete', rule: 'intent -> insight with no live stand-in' })
          else rw('serves', live, from, live === to ? 'intent link (inverted)' : 'intent link re-pointed at the live/key insight')
        } else rw('derived_from', from, to, 'key insight built from evidence')
        break
      case 'related_to':
        rw('related_to', from, to, 'unchanged')
        break
      default:
        if (RELATION_TYPES.includes(r.type)) rw(r.type, from, to, 'already in the vocabulary')
        else rw('related_to', from, to, 'one-off type folded into related_to', r.type)
    }
  }

  // Every artifact gets a home: the Project its metadata.project names.
  const homed = new Set(plan.filter((p) => p.action !== 'delete' && p.new?.type === 'about').map((p) => p.new.from))
  const homeAdds = []
  let homeless = 0
  for (const e of ent.values()) {
    if (!ARTIFACT.has(e.cls) || homed.has(e.id)) continue
    const pid = e.meta.project ? projectIdFor(e.meta.project) : undefined
    if (pid) homeAdds.push({ from: e.id, type: 'about', to: pid, rule: 'artifact homed in its project' })
    else homeless++
  }

  // One home per artifact: the deepest structural node stays the home, the
  // others become mentions.
  const aboutBy = new Map()
  for (const p of plan) if (p.action !== 'delete' && p.new?.type === 'about') {
    const l = aboutBy.get(p.new.from) ?? []; l.push(p); aboutBy.set(p.new.from, l)
  }
  let multiHome = 0
  for (const l of aboutBy.values()) {
    if (l.length < 2) continue
    multiHome++
    l.sort((x, y) => (LEVEL[ent.get(y.new.to)?.cls] ?? -1) - (LEVEL[ent.get(x.new.to)?.cls] ?? -1))
    for (const p of l.slice(1)) { p.action = 'rewrite'; p.rule = 'second home demoted to mentions'; p.new = { ...p.new, type: 'mentions' } }
  }

  // Duplicates after rewriting collapse into one edge.
  const kept = new Set()
  for (const p of plan) {
    if (p.action === 'delete') continue
    const k = `${p.new.from}|${p.new.type}|${p.new.to}`
    if (kept.has(k)) { p.action = 'delete'; p.rule = 'duplicate after rewrite' } else kept.add(k)
  }

  // Additions: Project contains each area; a key insight mentions what its evidence mentions.
  const add = []
  for (const r of homeAdds) {
    const k = `${r.from}|about|${r.to}`
    if (!kept.has(k)) { kept.add(k); add.push(r) }
  }
  for (const r of areaAdds) {
    const k = `${r.from}|contains|${r.to}`
    if (!kept.has(k)) { kept.add(k); add.push({ ...r, rule: 'project contains its area' }) }
  }
  // From the planned edges, not the original ones: a demoted second home is a
  // mention too.
  const plannedMentions = plan.filter((p) => p.action !== 'delete' && p.new.type === 'mentions').map((p) => p.new)
  for (const r of plannedMentions) {
    const a = ent.get(r.from)
    if (a?.kind !== 'evidence' || !ent.has(a.meta.evidenceFor) || !ent.has(r.to)) continue
    const k = `${a.meta.evidenceFor}|mentions|${r.to}`
    if (!kept.has(k)) { kept.add(k); add.push({ from: a.meta.evidenceFor, type: 'mentions', to: r.to, rule: 'key insight mentions what its evidence mentions' }) }
  }

  const removeRelations = plan.filter((p) => p.action !== 'keep').map((p) => p.old)
  const addRelations = [
    ...plan.filter((p) => p.action === 'rewrite').map((p) => p.new),
    ...add.map(({ rule: _rule, ...r }) => r),
  ]
  return {
    plan, add, putEntities, classRepairs,
    deleteEntities: [...legacy.keys()],
    removeRelations, addRelations,
    stats: {
      relations: relations.length, entities: entities.length,
      keep: plan.filter((p) => p.action === 'keep').length,
      rewrite: plan.filter((p) => p.action === 'rewrite').length,
      delete: plan.filter((p) => p.action === 'delete').length,
      added: add.length, multiHome, homeless,
      areas: areaId.size, newAreas: putEntities.length,
      legacyRetired: legacy.size, legacyUnmapped, unplacedTrees,
      classRepairs: classRepairs.length,
    },
  }
}

/**
 * Apply a plan through the store, in batches (one Dolt transaction each).
 * Removals go through the store so they become tombstones — the merge on load
 * would otherwise bring an old edge back from any export still holding it.
 * A rewritten edge keeps its attributes and metadata, plus
 * `metadata.migratedFrom` (and `reason` for related_to). Idempotent: a re-run
 * plans only what is still on a retired type.
 */
export async function applyVocabularyMigration(store, result, { chunk = 2000, onProgress = () => {}, message } = {}) {
  const g = await store.toSerialized()
  const attrsOf = new Map()
  for (const e of g.edges) {
    const a = e.attributes ?? {}
    attrsOf.set(`${e.source}|${a.type}|${e.target}`, a)
  }
  const done = { areas: 0, classRepairs: 0, removed: 0, added: 0, entitiesDeleted: 0, batches: 0 }

  if (result.putEntities.length > 0) {
    await store.batch(result.putEntities.map((entity) => ({ type: 'putEntity', entity, skipOntologyCheck: true })))
    done.areas = result.putEntities.length
    done.batches++
  }
  if (result.classRepairs.length > 0) {
    await store.batch(result.classRepairs.map((c) => ({ type: 'mergeAttributes', id: c.id, attributes: { ontologyClass: c.to, entityType: c.to } })))
    done.classRepairs = result.classRepairs.length
    done.batches++
  }

  // Each removal travels with its replacement, so a batch never leaves an
  // edge removed and its rewrite pending.
  const units = []
  for (const p of result.plan) {
    if (p.action === 'keep') continue
    const ops = [{ type: 'removeRelation', relation: { from: p.old.from, type: p.old.type, to: p.old.to }, trusted: true }]
    if (p.action === 'rewrite') {
      const old = attrsOf.get(`${p.old.from}|${p.old.type}|${p.old.to}`) ?? {}
      const metadata = { ...(old.metadata ?? {}), migratedFrom: p.old.type, ...(p.new.reason ? { reason: p.new.reason } : {}) }
      ops.push({ type: 'addRelation', relation: { ...old, from: p.new.from, type: p.new.type, to: p.new.to, metadata }, trusted: true })
    }
    units.push(ops)
  }
  for (const r of result.add) {
    units.push([{ type: 'addRelation', relation: { from: r.from, type: r.type, to: r.to, metadata: { source: 'relation-vocabulary', rule: r.rule } }, trusted: true }])
  }
  let ops = []
  const flush = async () => {
    if (ops.length === 0) return
    await store.batch(ops)
    for (const o of ops) o.type === 'removeRelation' ? done.removed++ : done.added++
    done.batches++
    ops = []
    onProgress({ ...done })
  }
  for (const u of units) {
    ops.push(...u)
    if (ops.length >= chunk) await flush()
  }
  await flush()

  if (result.deleteEntities.length > 0) {
    await store.batch(result.deleteEntities.map((id) => ({ type: 'deleteEntity', id, trusted: true })))
    done.entitiesDeleted = result.deleteEntities.length
    done.batches++
  }
  if (message && typeof store.commitVersion === 'function') await store.commitVersion(message, 'relation-vocabulary')
  return done
}
