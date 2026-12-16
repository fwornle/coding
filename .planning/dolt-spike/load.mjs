// Step 1: merged km-core graph -> Dolt tables, then one Dolt commit.
import fs from 'node:fs';
import { mergedGraph, conn, SCHEMA, entityRow, relationRow, timer, du, mb, log, SPIKE } from './common.mjs';

const port = Number(process.argv[2] ?? 13306);
const g = await mergedGraph();
fs.writeFileSync(`${SPIKE}/data/merged.json`, JSON.stringify(g));
const triples = new Set(g.edges.map(e => `${e.attributes.from}|${e.attributes.type}|${e.attributes.to}`));
log(`merged graph: ${g.nodes.length} nodes, ${g.edges.length} edges, ${triples.size} distinct (from,type,to)`);

const c = await conn(port);
await c.query(SCHEMA);
const t = timer();
const ents = g.nodes.map(n => entityRow(n.attributes));
for (let i = 0; i < ents.length; i += 200)
  await c.query('INSERT INTO entities VALUES ?', [ents.slice(i, i + 200)]);
const rels = g.edges.map(e => relationRow(e.attributes));
for (let i = 0; i < rels.length; i += 1000)
  await c.query('INSERT IGNORE INTO relations VALUES ?', [rels.slice(i, i + 1000)]);
const tIns = t();
await c.query("CALL DOLT_ADD('-A')");
await c.query("CALL DOLT_COMMIT('-m', 'initial load from km-core export', '--author', 'spike <spike@local>')");
log(`insert ${tIns.toFixed(0)} ms, total incl. commit ${t().toFixed(0)} ms`);
const [[cnt]] = await c.query('SELECT (SELECT COUNT(*) FROM entities) e, (SELECT COUNT(*) FROM relations) r');
log('rows in dolt:', cnt);
await c.end();
log('repo size on disk:', mb(du(`${SPIKE}/a/kg/.dolt`)), '| JSON exports:', mb(du(`${SPIKE}/data/exports`)));
