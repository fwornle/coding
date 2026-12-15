// Step 2+3: fidelity, hydrate time, single-entity write cost — Dolt vs the
// current LevelDB 'graph:state' blob path (persistence.ts:109).
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { ClassicLevel } from 'classic-level';
import Graph from 'graphology';
import { conn, rowToEntity, timer, du, mb, log, SPIKE } from './common.mjs';

const port = Number(process.argv[2] ?? 13306);
const N = 200;
const merged = JSON.parse(fs.readFileSync(`${SPIKE}/data/merged.json`, 'utf8'));
const median = a => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];
const runs = (n, f) => (async () => { const r = []; for (let i = 0; i < n; i++) r.push(await f()); return median(r); })();

// ---- fidelity: every entity/relation read back from Dolt equals the source
const c = await conn(port);
const [erows] = await c.query('SELECT * FROM entities');
const byId = new Map(erows.map(r => [r.id, rowToEntity(r)]));
const norm = o => JSON.parse(JSON.stringify(o, (k, v) => (v === null ? undefined : v)));
let diffs = 0; const fieldDiffs = {};
for (const n of merged.nodes) {
  const a = norm(n.attributes), b = norm(byId.get(n.key)); let bad = false;
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
    try { assert.deepStrictEqual(b[k], a[k]); }               // key order does not count
    catch { bad = true; fieldDiffs[k] = (fieldDiffs[k] ?? 0) + 1;
      if (fieldDiffs[k] === 1) log(`  first diff in ${k} (${n.key}): src=${JSON.stringify(a[k])?.slice(0, 160)} dolt=${JSON.stringify(b[k])?.slice(0, 160)}`); }
  }
  if (bad) diffs++;
}
log(`fidelity: ${merged.nodes.length - diffs}/${merged.nodes.length} entities round-trip identical (order-insensitive)`, fieldDiffs);

// ---- hydrate
const buildFromRows = (ents, rels) => {
  const g = new Graph({ type: 'directed', multi: true, allowSelfLoops: true });
  for (const e of ents) g.addNode(e.id, e);
  for (const r of rels) if (g.hasNode(r.from_id) && g.hasNode(r.to_id))
    g.addEdge(r.from_id, r.to_id, { from: r.from_id, type: r.type, to: r.to_id, metadata: r.metadata });
  return g;
};
const doltHydrate = await runs(5, async () => {
  const t = timer();
  const [e] = await c.query('SELECT * FROM entities');
  const [r] = await c.query('SELECT * FROM relations');
  buildFromRows(e.map(rowToEntity), r);
  return t();
});

const ldbDir = `${SPIKE}/leveldb`;
fs.rmSync(ldbDir, { recursive: true, force: true });
const db = new ClassicLevel(ldbDir);
await db.put('graph:state', JSON.stringify(merged));
const ldbHydrate = await runs(5, async () => {
  const t = timer();
  const g = new Graph({ type: 'directed', multi: true, allowSelfLoops: true });
  g.import(JSON.parse(await db.get('graph:state')));
  return t();
});
log(`hydrate (median of 5): dolt ${doltHydrate.toFixed(0)} ms | leveldb blob ${ldbHydrate.toFixed(0)} ms`);

// ---- write cost: N single-entity edits
const ids = merged.nodes.slice(0, N).map(n => n.key);
const g = new Graph({ type: 'directed', multi: true, allowSelfLoops: true });
g.import(merged);
const ldbBefore = du(ldbDir);
let t = timer();
for (const id of ids) {
  g.mergeNodeAttributes(id, { updatedAt: new Date().toISOString(), role: 'spike-edit' });
  await db.put('graph:state', JSON.stringify(g.export()));   // what persistGraph does today
}
const ldbWrite = t();
await db.close();
const ldbAfter = du(ldbDir);

const doltDir = `${SPIKE}/a/kg/.dolt`;
const doltBefore = du(doltDir);
t = timer();
for (const id of ids) {
  await c.query('UPDATE entities SET updated_at = ?, role = ? WHERE id = ?', [new Date().toISOString(), 'spike-edit', id]);
  await c.query("CALL DOLT_COMMIT('-a', '-m', ?)", [`edit ${id}`]);        // worst case: one commit per write
}
const doltWrite = t();
const doltAfter = du(doltDir);
log(`${N} single-entity writes: dolt (commit each) ${doltWrite.toFixed(0)} ms, +${mb(doltAfter - doltBefore)} | ` +
    `leveldb blob ${ldbWrite.toFixed(0)} ms, +${mb(ldbAfter - ldbBefore)} (before compaction)`);
log(`per write: dolt ${(doltWrite / N).toFixed(1)} ms | leveldb ${(ldbWrite / N).toFixed(1)} ms`);
await c.end();
