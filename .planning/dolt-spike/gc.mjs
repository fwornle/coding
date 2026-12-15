import { conn, du, mb, log, SPIKE } from './common.mjs';
const c = await conn(13306);
const id = '019e5559-69cf-75e2-9e01-2be0315b0d86';
const [d] = await c.query("SELECT to_commit, diff_type, from_role, to_role FROM dolt_diff_entities WHERE to_id = ? OR from_id = ?", [id, id]);
log('actual changes to the Coding entity (dolt_diff_entities):', d.map(r => ({ commit: String(r.to_commit).slice(0, 8), type: r.diff_type, from: r.from_role, to: r.to_role })));
const before = du(`${SPIKE}/a/kg/.dolt`);
await c.query("CALL DOLT_GC()").catch(e => log('gc:', e.message));
log('repo after 203 commits:', mb(before), '-> after dolt_gc:', mb(du(`${SPIKE}/a/kg/.dolt`)));
await c.end();
