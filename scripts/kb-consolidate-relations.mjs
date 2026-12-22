#!/usr/bin/env node
// Move the coding KB onto its relation vocabulary (lib/kb/relation-vocabulary.mjs).
//
//   node scripts/kb-consolidate-relations.mjs [--out report.md]   dry run: read Dolt, report, write nothing
//   node scripts/kb-consolidate-relations.mjs --apply             obs-api applies it (POST /api/kb/relation-vocabulary)
//
// The dry run reads Dolt (:3850) read-only and plans with the same function
// obs-api applies, so the report is what an apply does. The report also lists
// every source file that still names a retired type: renaming the data while a
// writer keeps the old name brings the old type straight back.

import mysql from '../lib/km-core/node_modules/mysql2/promise.js'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createLogger } from '../lib/logging/Logger.js'
import { loadKbTrees, planVocabularyMigration, RETIRED_RELATION_TYPES } from '../lib/kb/relation-vocabulary.mjs'

const logger = createLogger('kb-consolidate-relations', { timestamp: false, colors: false })
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const OBS_API = process.env.OBS_API_URL || 'http://127.0.0.1:12436'
const outArg = process.argv.indexOf('--out')
const OUT = outArg > 0 ? process.argv[outArg + 1] : null
const APPLY = process.argv.includes('--apply')

if (APPLY) {
  const res = await fetch(`${OBS_API}/api/kb/relation-vocabulary`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ apply: true }),
    signal: AbortSignal.timeout(30 * 60_000),
  })
  const body = await res.json().catch(() => ({}))
  if (!res.ok) { logger.error(`apply refused: HTTP ${res.status} ${JSON.stringify(body)}`); process.exit(1) }
  logger.info(`accepted: ${JSON.stringify(body.job.stats)}`)
  for (;;) {
    await new Promise((r) => setTimeout(r, 5000))
    const { job } = await (await fetch(`${OBS_API}/api/kb/relation-vocabulary/status`, { signal: AbortSignal.timeout(15_000) })).json()
    if (job?.state === 'running') { logger.info(`progress: ${JSON.stringify(job.progress)}`); continue }
    if (job?.state === 'done') { logger.info(`done: ${JSON.stringify(job.result)}`); process.exit(0) }
    logger.error(`failed: ${JSON.stringify(job)}`); process.exit(1)
  }
}

const conn = await mysql.createConnection({ host: '127.0.0.1', port: 3850, user: 'root', database: 'knowledge' })
const md = (v) => { try { return typeof v === 'string' ? JSON.parse(v) : (v || {}) } catch { return {} } }
const [entRows] = await conn.query('select id, name, ontology_class, entity_type, metadata from entities where valid_until is null')
const [relRows] = await conn.query('select from_id, type, to_id from relations where valid_until is null')
const [endedRows] = await conn.query('select id from entities where valid_until is not null')
await conn.end()

let n = 0
const result = planVocabularyMigration({
  entities: entRows.map((r) => ({ id: r.id, name: r.name, ontologyClass: r.ontology_class, entityType: r.entity_type, metadata: md(r.metadata) })),
  relations: relRows.map((r) => ({ from: r.from_id, type: r.type, to: r.to_id })),
  retiredIds: new Set(endedRows.map((r) => r.id)),
  trees: loadKbTrees({ repo: REPO }),
  mintId: () => `(new area ${++n})`,
})

// Source files that still write or read a retired type.
const codeRefs = {}
for (const t of RETIRED_RELATION_TYPES) {
  let out = ''
  try {
    out = execFileSync('rg', ['-l', '-a', '--fixed-strings', `'${t}'`, '-g', '*.{js,mjs,cjs,ts,tsx,py,yaml}', '-g', '!**/node_modules/**', '-g', '!**/dist/**',
      '-g', '!**/*.test.*', '-g', '!tests/**', '-g', '!.data/**', '-g', '!.planning/**', '-g', '!lib/kb/relation-vocabulary.mjs',
      'src', 'lib', 'scripts', 'integrations', 'config'], { cwd: REPO, encoding: 'utf8' })
  } catch { /* rg exits 1 when nothing matches */ }
  codeRefs[t] = out.split('\n').filter(Boolean)
}

const s = result.stats
const tally = (rows, key) => { const m = new Map(); for (const r of rows) m.set(key(r), (m.get(key(r)) ?? 0) + 1); return [...m].sort((a, b) => b[1] - a[1]) }
const live = [...result.plan.filter((p) => p.action !== 'delete').map((p) => p.new), ...result.add]
const lines = [
  '# KB relation vocabulary — dry run', '',
  `Read ${s.relations} live edges and ${s.entities} live entities from Dolt. Nothing was written.`, '',
  '## Totals', '',
  `- kept as is: ${s.keep}`,
  `- rewritten (type and/or direction): ${s.rewrite}`,
  `- deleted: ${s.delete}`,
  `- added: ${s.added}`,
  `- artifacts with several homes, deepest kept: ${s.multiHome}`,
  `- artifacts left without a home (no metadata.project or no such Project): ${s.homeless}`,
  `- areas: ${s.areas} (${s.newAreas} new Component entities)`,
  `- retired Components: ${s.legacyRetired}${s.legacyUnmapped.length ? `; NOT mapped: ${s.legacyUnmapped.join(', ')}` : ''}`,
  `- trees without a Project entity (no areas made): ${s.unplacedTrees.join(', ') || 'none'}`,
  `- entity class repairs: ${s.classRepairs}`, '',
  '## Types before → after', '',
  '| before | n |', '|---|---|', ...tally(relRows, (r) => r.type).map(([t, c]) => `| ${t} | ${c} |`), '',
  '| after | n |', '|---|---|', ...tally(live, (r) => r.type).map(([t, c]) => `| ${t} | ${c} |`), '',
  '## Every rule that fired', '',
  '| old → new — rule | edges |', '|---|---|',
  ...tally(result.plan, (p) => `${p.old.type} → ${p.action === 'delete' ? '(delete)' : p.new.type}${p.new?.reason ? ` [${p.new.reason}]` : ''} — ${p.rule}`).map(([k, c]) => `| ${k} | ${c} |`),
  ...tally(result.add, (r) => `(new) → ${r.type} — ${r.rule}`).map(([k, c]) => `| ${k} | ${c} |`), '',
  '## New area Components', '',
  ...result.putEntities.map((e) => `- ${e.metadata.project} / ${e.name}`), '',
  '## Entity class repairs', '',
  ...result.classRepairs.map((c) => `- ${c.from ?? '(none)'} → ${c.to}: ${c.name}`), '',
  '## Source files that still name a retired type', '',
  ...RETIRED_RELATION_TYPES.map((t) => `- \`${t}\` (${codeRefs[t].length})${codeRefs[t].length ? ': ' + codeRefs[t].join(', ') : ''}`), '',
]
const report = lines.join('\n')
if (OUT) { fs.writeFileSync(OUT, report); logger.info(`report written to ${OUT}`) } else logger.info(report)
