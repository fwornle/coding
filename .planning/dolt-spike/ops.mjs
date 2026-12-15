// Step 5+6: snapshot/restore on a live server, AS OF, diff/history, traversal.
import fs from 'node:fs';
import Graph from 'graphology';
import { conn, timer, log, SPIKE } from './common.mjs';

const port = Number(process.argv[2] ?? 13306);
const c = await conn(port);
const one = async (sql, p) => (await c.query(sql, p))[0][0];
const count = async (suffix = '') => (await one(`SELECT COUNT(*) n FROM entities ${suffix}`)).n;

// ---- snapshot -> damage -> query the past -> restore, all on one connection, no restart
await c.query("CALL DOLT_TAG('snapshot/spike-pre-cleanup')");
const before = await count();
await c.query("DELETE FROM relations WHERE from_id IN (SELECT id FROM entities WHERE ontology_class='Observation')" +
              " OR to_id IN (SELECT id FROM entities WHERE ontology_class='Observation')");
await c.query("DELETE FROM entities WHERE ontology_class='Observation'");
await c.query("CALL DOLT_COMMIT('-a','-m','bulk delete observations (the mistake)')");
const after = await count();
let t = timer();
const past = await count("AS OF 'snapshot/spike-pre-cleanup'");
const tAsOf = t();
const stat = (await c.query("SELECT table_name, rows_added, rows_deleted, rows_modified FROM dolt_diff_stat('snapshot/spike-pre-cleanup','HEAD')"))[0];
t = timer();
await c.query("CALL DOLT_RESET('--hard','snapshot/spike-pre-cleanup')");
const tRestore = t();
log('snapshot/restore:', { before, afterMistake: after, asOfTag: past, asOfMs: +tAsOf.toFixed(0),
  restoreMs: +tRestore.toFixed(0), afterRestore: await count(), diffStat: stat });

// ---- per-entity history (the 200 single-commit edits from perf.mjs)
const firstId = JSON.parse(fs.readFileSync(`${SPIKE}/data/merged.json`, 'utf8')).nodes[0].key;
const hist = (await c.query('SELECT commit_hash, committer, commit_date, role FROM dolt_history_entities WHERE id = ? ORDER BY commit_date', [firstId]))[0];
log(`history of ${firstId}: ${hist.length} versions`, hist.map(h => ({ commit: h.commit_hash.slice(0, 8), role: h.role })));

// ---- traversal: 3-hop outgoing neighbourhood of the Coding project
const root = '019e5559-69cf-75e2-9e01-2be0315b0d86';
const cte = `WITH RECURSIVE reach (id, depth) AS (
    SELECT ?, 0
    UNION
    SELECT r.to_id, reach.depth + 1 FROM reach JOIN relations r ON r.from_id = reach.id WHERE reach.depth < 3)
  SELECT COUNT(DISTINCT id) n FROM reach`;
const cteTimes = []; let cteN;
for (let i = 0; i < 5; i++) { t = timer(); cteN = (await one(cte, [root])).n; cteTimes.push(t()); }

const g = new Graph({ type: 'directed', multi: true, allowSelfLoops: true });
g.import(JSON.parse(fs.readFileSync(`${SPIKE}/data/merged.json`, 'utf8')));
const bfs = () => { const seen = new Set([root]); let frontier = [root];
  for (let d = 0; d < 3; d++) { const next = [];
    for (const v of frontier) g.forEachOutNeighbor(v, u => { if (!seen.has(u)) { seen.add(u); next.push(u); } });
    frontier = next; } return seen.size; };
const bfsTimes = []; let bfsN;
for (let i = 0; i < 5; i++) { t = timer(); bfsN = bfs(); bfsTimes.push(t()); }
const med = a => [...a].sort((x, y) => x - y)[2].toFixed(1);
log(`3-hop reach from Coding: recursive CTE ${cteN} nodes in ${med(cteTimes)} ms | graphology BFS ${bfsN} nodes in ${med(bfsTimes)} ms`);
await c.end();
