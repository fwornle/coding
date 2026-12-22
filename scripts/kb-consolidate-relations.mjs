#!/usr/bin/env node
// Consolidate the coding KB's relation vocabulary — DRY RUN (report only).
//
//   node scripts/kb-consolidate-relations.mjs [--out <report.md>]
//
// The store holds 16 free-string edge types; the ontology defines 12 relations
// none of which are used. This plans the move to 7 checked types, each with
// fixed endpoint classes:
//
//   contains      structure only      System > Project > Component > SubComponent > Detail
//   about         an artifact's home  Observation | Digest | Insight -> structural node
//   mentions      artifact -> structural node it references
//   derived_from  lineage             Digest->Observation, Insight->Digest, key->evidence
//   serves        Insight -> Intent
//   supersedes    new -> old (same class)
//   related_to    anything else, with metadata.reason
//
// plus the data repairs that go with it (intents re-pointed at key insights,
// key insights given the mentions their evidence carries, unclassed insights
// classed, Online* folded). Reads Dolt (:3850) directly and writes nothing; the
// report also lists every source line that writes or reads an old type, since
// renaming the data without the writers would bring the old types straight back.

import mysql from '../lib/km-core/node_modules/mysql2/promise.js'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createLogger } from '../lib/logging/Logger.js'

const logger = createLogger('kb-consolidate-relations', { timestamp: false, colors: false })
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const outArg = process.argv.indexOf('--out')
const OUT = outArg > 0 ? process.argv[outArg + 1] : null

const STRUCT = new Set(['System', 'Project', 'Component', 'SubComponent', 'Detail'])
const LEVEL = { System: 0, Project: 1, Component: 2, SubComponent: 3, Detail: 4 }
const ARTIFACT = new Set(['Observation', 'Digest', 'Insight'])
const CLASS_FOLD = { OnlineObservation: 'Observation', OnlineDigest: 'Digest', OnlineInsight: 'Insight' }

const conn = await mysql.createConnection({ host: '127.0.0.1', port: 3850, user: 'root', database: 'knowledge' })
const md = (v) => { try { return typeof v === 'string' ? JSON.parse(v) : (v || {}) } catch { return {} } }
const [entRows] = await conn.query(
  'select id, name, ontology_class, entity_type, metadata from entities where valid_until is null')
const [relRows] = await conn.query('select from_id, type, to_id, metadata from relations where valid_until is null')
// Retired entities (valid_until set) — a merge's loser, a superseded version.
const [endedRows] = await conn.query('select id, ontology_class from entities where valid_until is not null')
const ended = new Map(endedRows.map((r) => [r.id, r.ontology_class]))
await conn.end()

// ---- entities -------------------------------------------------------------
const ent = new Map()
const classRepairs = []
for (const r of entRows) {
  const m = md(r.metadata)
  let cls = r.ontology_class
  if (!cls && r.entity_type) { classRepairs.push({ id: r.id, name: r.name, from: null, to: r.entity_type }); cls = r.entity_type }
  if (CLASS_FOLD[cls]) { classRepairs.push({ id: r.id, name: r.name, from: cls, to: CLASS_FOLD[cls] }); cls = CLASS_FOLD[cls] }
  const kind = m.keyInsight === true ? 'key' : m.evidenceFor ? 'evidence' : m.archivedAt ? 'archived' : 'live'
  ent.set(r.id, { id: r.id, name: r.name, cls, kind, evidenceFor: m.evidenceFor ?? null, rolledUpInto: m.rolledUpInto ?? null })
}

// Live stand-in for an insight: evidence -> its key insight; rolled up -> follow
// the chain to a live row, then its key insight if it became evidence.
function liveInsight(id, seen = new Set()) {
  const e = ent.get(id)
  if (!e || seen.has(id)) return null
  seen.add(id)
  if (e.kind === 'key' || e.kind === 'live') return id
  if (e.kind === 'evidence') return ent.has(e.evidenceFor) ? e.evidenceFor : null
  if (e.rolledUpInto) return liveInsight(e.rolledUpInto, seen)
  return null
}

// ---- edges ----------------------------------------------------------------
const plan = [] // { old:{from,type,to}, action:'keep'|'rewrite'|'delete', new?:{from,type,to,reason?}, rule }
const add = (o, action, rule, n) => plan.push({ old: o, action, rule, new: n })

for (const r of relRows) {
  const o = { from: r.from_id, type: r.type, to: r.to_id }
  const a = ent.get(r.from_id), b = ent.get(r.to_id)
  if (!a || !b) {
    const why = [a ? null : (ended.has(r.from_id) ? 'from retired' : 'from missing'), b ? null : (ended.has(r.to_id) ? 'to retired' : 'to missing')].filter(Boolean).join(', ')
    // A supersedes edge onto a retired entity is the merge record itself — history, kept.
    if (r.type === 'SUPERSEDED_BY' && (a || ended.has(r.from_id)) && (b || ended.has(r.to_id))) {
      add(o, 'rewrite', `supersedes (inverted, new -> old; ${why})`, { from: o.to, type: 'supersedes', to: o.from })
    } else add(o, 'delete', `edge onto a node that is gone (${why})`)
    continue
  }
  const A = a.cls, B = b.cls
  const rw = (type, from, to, rule, reason) => {
    const n = { from, type, to, ...(reason ? { reason } : {}) }
    add(o, n.from === o.from && n.to === o.to && n.type === o.type ? 'keep' : 'rewrite', rule, n)
  }
  switch (r.type) {
    case 'contains': case 'includes': case 'parent-child':
      if (STRUCT.has(A) && STRUCT.has(B)) rw('contains', o.from, o.to, 'structure')
      else if (A === 'Project' && ARTIFACT.has(B)) rw('about', o.to, o.from, 'ownership is not containment')
      else rw('related_to', o.from, o.to, 'contains outside the structure', r.type)
      break
    case 'has_insight':
      if (ARTIFACT.has(B)) rw('about', o.to, o.from, 'artifact home (inverted)')
      else if (STRUCT.has(B)) rw('contains', o.from, o.to, 'has_insight onto a structural node')
      else rw('related_to', o.from, o.to, 'has_insight onto ' + B, r.type)
      break
    case 'capturedBy':
      rw('about', o.from, o.to, 'artifact home')
      break
    case 'mentions':
      rw('mentions', o.from, o.to, 'unchanged')
      break
    case 'derivedFrom': case 'synthesizedFrom':
      rw('derived_from', o.from, o.to, 'lineage')
      break
    case 'aggregates':
      if (A === 'Intent') {
        const live = liveInsight(o.to)
        if (!live) add(o, 'delete', 'intent -> insight with no live stand-in')
        else rw('serves', live, o.from, live === o.to ? 'intent link (inverted)' : 'intent link re-pointed at the live/key insight')
      } else rw('derived_from', o.from, o.to, 'key insight built from evidence')
      break
    case 'SUPERSEDED_BY':
      rw('supersedes', o.to, o.from, 'supersedes (inverted, new -> old)')
      break
    case 'related_to':
      rw('related_to', o.from, o.to, 'unchanged')
      break
    default:
      rw('related_to', o.from, o.to, 'one-off type folded into related_to', r.type)
  }
}

// One home per artifact: an artifact may now carry several `about` edges
// (Project from has_insight, SubComponent from capturedBy). Keep the deepest.
const aboutBy = new Map()
for (const p of plan) if (p.action !== 'delete' && p.new?.type === 'about') {
  const list = aboutBy.get(p.new.from) ?? []; list.push(p); aboutBy.set(p.new.from, list)
}
let multiHome = 0
for (const list of aboutBy.values()) {
  if (list.length < 2) continue
  multiHome++
  list.sort((x, y) => (LEVEL[ent.get(y.new.to)?.cls] ?? -1) - (LEVEL[ent.get(x.new.to)?.cls] ?? -1))
  for (const p of list.slice(1)) {
    p.action = 'rewrite'
    p.rule = 'second home demoted to mentions (deepest node stays the home)'
    p.new = { ...p.new, type: 'mentions' }
  }
}

// Duplicates after rewriting collapse into one edge.
const seen = new Set()
let collapsed = 0
for (const p of plan) {
  if (p.action === 'delete') continue
  const k = `${p.new.from}|${p.new.type}|${p.new.to}`
  if (seen.has(k)) { p.action = 'delete'; p.rule = 'duplicate after rewrite'; collapsed++ } else seen.add(k)
}

// Repair: a key insight mentions what its evidence mentions.
const keyMentions = new Map()
for (const r of relRows) {
  if (r.type !== 'mentions') continue
  const a = ent.get(r.from_id)
  if (a?.kind === 'evidence' && ent.has(a.evidenceFor) && ent.has(r.to_id)) {
    const k = `${a.evidenceFor}|mentions|${r.to_id}`
    if (!seen.has(k)) keyMentions.set(k, { from: a.evidenceFor, type: 'mentions', to: r.to_id })
  }
}

// Archived insights' edges: kept in Dolt, no longer loaded by the viewer.
const archivedIds = new Set([...ent.values()].filter((e) => e.cls === 'Insight' && e.kind === 'archived').map((e) => e.id))
const archivedEdges = plan.filter((p) => p.action !== 'delete' && (archivedIds.has(p.new.from) || archivedIds.has(p.new.to))).length

// ---- code that writes or reads an old type --------------------------------
const OLD = ['includes', 'parent-child', 'has_insight', 'capturedBy', 'derivedFrom', 'synthesizedFrom', 'aggregates', 'SUPERSEDED_BY', 'implemented in', 'implemented_in', 'contributes to', 'contributes_to', 'originally developed in']
const codeRefs = {}
for (const t of OLD) {
  let out = ''
  try {
    out = execFileSync('rg', ['-l', '--fixed-strings', `'${t}'`, '-g', '*.{js,mjs,cjs,ts,tsx,py,json,yaml}', '-g', '!**/node_modules/**', '-g', '!**/dist/**', '-g', '!**/*.test.*', '-g', '!tests/**', '-g', '!.data/**', '-g', '!.planning/**', '-g', '!scripts/kb-consolidate-relations.mjs', 'src', 'lib', 'scripts', 'integrations', 'config'], { cwd: REPO, encoding: 'utf8' })
  } catch { /* rg exits 1 on no match */ }
  codeRefs[t] = out.split('\n').filter(Boolean)
}

// ---- report ---------------------------------------------------------------
const count = (f) => plan.filter(f).length
const byRule = new Map()
for (const p of plan) {
  const k = `${p.old.type} → ${p.action === 'delete' ? '(delete)' : p.new.type}${p.new?.reason ? ` [${p.new.reason}]` : ''} — ${p.rule}`
  byRule.set(k, (byRule.get(k) ?? 0) + 1)
}
const after = new Map()
for (const p of plan) if (p.action !== 'delete') after.set(p.new.type, (after.get(p.new.type) ?? 0) + 1)
for (const _e of keyMentions.values()) after.set('mentions', (after.get('mentions') ?? 0) + 1)
const before = new Map()
for (const r of relRows) before.set(r.type, (before.get(r.type) ?? 0) + 1)
const sortDesc = (m) => [...m].sort((x, y) => y[1] - x[1])

const lines = [
  '# KB relation consolidation — dry run',
  '',
  `Read ${relRows.length} live edges and ${entRows.length} live entities from Dolt. Nothing was written.`,
  '',
  '## Totals',
  '',
  `- kept as is: ${count((p) => p.action === 'keep')}`,
  `- rewritten (type and/or direction): ${count((p) => p.action === 'rewrite')}`,
  `- deleted: ${count((p) => p.action === 'delete')} (of which ${collapsed} duplicates after rewrite)`,
  `- added: ${keyMentions.size} mentions edges on key insights (union of their evidence's)`,
  `- artifacts with several homes, deepest kept: ${multiHome}`,
  `- edges touching archived insights (stay in Dolt, stop being loaded): ${archivedEdges}`,
  `- entity class repairs: ${classRepairs.length}`,
  '',
  '## Types before → after',
  '',
  '| before | n |', '|---|---|',
  ...sortDesc(before).map(([t, n]) => `| ${t} | ${n} |`),
  '',
  '| after | n |', '|---|---|',
  ...sortDesc(after).map(([t, n]) => `| ${t} | ${n} |`),
  '',
  '## Every rule that fired',
  '',
  '| old → new — rule | edges |', '|---|---|',
  ...sortDesc(byRule).map(([k, n]) => `| ${k} | ${n} |`),
  '',
  '## Entity class repairs',
  '',
  ...classRepairs.map((c) => `- ${c.from ?? '(none)'} → ${c.to}: ${c.name}`),
  '',
  '## Source files that write or read an old type',
  '',
  ...OLD.flatMap((t) => [`- \`${t}\` (${codeRefs[t].length})${codeRefs[t].length ? ': ' + codeRefs[t].join(', ') : ''}`]),
  '',
]
const report = lines.join('\n')
if (OUT) { fs.writeFileSync(OUT, report); logger.info(`report written to ${OUT}`) } else logger.info(report)
