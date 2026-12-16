// Shared helpers for the Dolt spike.
import fs from 'node:fs';
import path from 'node:path';
import mysql from 'mysql2/promise';

export const SPIKE = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
export const KMCORE = '/Users/Q284340/Agentic/coding/lib/km-core/dist';

export async function mergedGraph() {
  const { mergeGraphs } = await import(`${KMCORE}/store/merge.js`);
  const dir = `${SPIKE}/data/exports`;
  const files = [`${dir}/general.json`, ...fs.readdirSync(`${dir}/projects`)
    .filter(f => f.endsWith('.json')).map(f => `${dir}/projects/${f}`)];
  const sources = files.map(f => JSON.parse(fs.readFileSync(f, 'utf8')));
  return mergeGraphs(sources).graph;
}

export const conn = (port, database = 'kg') =>
  mysql.createConnection({ host: '127.0.0.1', port, user: 'root', database, multipleStatements: true });

export const SCHEMA = `
CREATE TABLE entities (
  id              VARCHAR(64)  PRIMARY KEY,
  name            VARCHAR(512) NOT NULL,
  entity_type     VARCHAR(128),
  ontology_class  VARCHAR(128),
  layer           VARCHAR(32),
  description     LONGTEXT,
  created_at      VARCHAR(40),
  updated_at      VARCHAR(40),
  valid_from      VARCHAR(40),
  valid_until     VARCHAR(40),
  created_by      JSON,
  role            VARCHAR(128),
  legacy_id       JSON,
  enriched_context JSON,
  metadata        JSON,
  embedding       JSON,
  extra           JSON,
  KEY ix_class (ontology_class),
  KEY ix_name (name(191))
);
CREATE TABLE relations (
  from_id    VARCHAR(64)  NOT NULL,
  type       VARCHAR(128) NOT NULL,
  to_id      VARCHAR(64)  NOT NULL,
  metadata   JSON,
  created_at VARCHAR(40),
  valid_from VARCHAR(40),
  PRIMARY KEY (from_id, type, to_id),
  KEY ix_to (to_id)
);`;

const KNOWN = new Set(['id','name','entityType','ontologyClass','layer','description','createdAt','updatedAt',
  'validFrom','validUntil','createdBy','role','legacyId','enrichedContext','metadata','embedding']);
const j = v => (v === undefined || v === null ? null : JSON.stringify(v));

export function entityRow(a) {
  const extra = Object.fromEntries(Object.entries(a).filter(([k]) => !KNOWN.has(k)));
  return [a.id, a.name, a.entityType ?? null, a.ontologyClass ?? null, a.layer ?? null, a.description ?? null,
    a.createdAt ?? null, a.updatedAt ?? null, a.validFrom ?? null, a.validUntil ?? null,
    j(a.createdBy), a.role ?? null, j(a.legacyId), j(a.enrichedContext), j(a.metadata),
    a.embedding?.length ? j(a.embedding) : null, Object.keys(extra).length ? j(extra) : null];
}
export const relationRow = a => [a.from, a.type, a.to, j(a.metadata), a.createdAt ?? null, a.validFrom ?? null];

// mysql2 already decodes JSON columns; a JSON string value arrives as a JS string.
const parse = v => (v == null ? undefined : v);
export function rowToEntity(r) {
  const e = { id: r.id, name: r.name, entityType: r.entity_type, ontologyClass: r.ontology_class, layer: r.layer,
    description: r.description, createdAt: r.created_at, updatedAt: r.updated_at, validFrom: r.valid_from,
    metadata: parse(r.metadata) };
  for (const [k, c] of [['validUntil','valid_until'],['role','role']]) if (r[c] != null) e[k] = r[c];
  for (const [k, c] of [['createdBy','created_by'],['legacyId','legacy_id'],['enrichedContext','enriched_context'],['embedding','embedding']]) if (r[c] != null) e[k] = parse(r[c]);
  if (r.extra != null) Object.assign(e, parse(r.extra));
  return e;
}

export function timer() { const t = process.hrtime.bigint(); return () => Number(process.hrtime.bigint() - t) / 1e6; }
export function du(p) {
  let s = 0; const walk = d => { for (const f of fs.readdirSync(d, { withFileTypes: true })) {
    const q = path.join(d, f.name); if (f.isDirectory()) walk(q); else s += fs.statSync(q).size; } };
  walk(p); return s;
}
export const log = (...a) =>
  process.stdout.write(a.map(x => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ') + '\n');
export const mb = b => (b / 1048576).toFixed(1) + ' MB';
