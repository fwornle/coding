#!/usr/bin/env node
// scripts/kb-squash-history.mjs — reclaim disk by squashing old Dolt history.
//
// Deleting rows never frees disk in Dolt: every earlier commit still references
// them. The only way to give the space back is to drop the old commits. This
// command replaces every commit up to a cut with ONE commit holding the state at
// the cut, and replays every later commit on top of it, unchanged: same data
// (an exact copy of each commit's tables), same author, same date, same message.
//
//   node scripts/kb-squash-history.mjs                       dry run: what would happen
//   node scripts/kb-squash-history.mjs --apply               do it (writers must be stopped)
//
//   --database=knowledge        which database (default knowledge)
//   --older-than-days=7         cut = newest commit older than this (default 7)
//   --before=<ISO date>         cut = newest commit before this date instead
//   --drop-old-tags             delete tags (snapshots) at or before the cut; without it a
//                               run that would orphan a tag refuses, since a kept tag keeps
//                               all the old history alive and nothing would be reclaimed
//   --data-dir=<dir>            work on a Dolt directory directly (a copy, for a rehearsal)
//                               instead of the live sql-server
//   --allow-connections         skip the "no other client is connected" check
//   --json                      machine-readable report
//
// What is lost, by design: time travel and entity history before the cut, and
// DOLT_REVERT of changesets committed before it (their revert falls back to the
// recorded undo ops). Tags after the cut are moved to their replayed commits;
// changeset records get their `commit` remapped the same way, or removed when
// it points at or before the cut.
//
// LIVE PROCEDURE (the command checks the first step and stops otherwise):
//   launchctl bootout gui/$(id -u)/com.coding.obs-api
//   docker exec coding-services supervisorctl stop backend-services:semantic-analysis
//   node scripts/kb-squash-history.mjs --apply [--drop-old-tags]
//   docker exec coding-services supervisorctl start backend-services:semantic-analysis
//   launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.coding.obs-api.plist
//
// Exit codes: 0 done / nothing to do / dry run, 1 refused (precondition), 2 failed.
import { spawnSync } from 'node:child_process';
import process from 'node:process';

import { doltConnection } from '../lib/paths/index.mjs';
import { runIfMain } from '../lib/utils/esm-cli.js';

const TMP_NEW = 'kb-squash-new';
const TMP_WORK = 'kb-squash-work';
const SQUASH_AUTHOR = 'km-core <km-core@km-core>';

export class Refused extends Error {}

export function parseArgs(argv) {
  const a = { database: 'knowledge', olderThanDays: 7, before: null, apply: false, dropOldTags: false, dataDir: null, allowConnections: false, json: false };
  for (const arg of argv) {
    const [k, v] = arg.split(/=(.*)/s);
    switch (k) {
      case '--database': a.database = v; break;
      case '--older-than-days': a.olderThanDays = Number(v); break;
      case '--before': a.before = v; break;
      case '--apply': a.apply = true; break;
      case '--drop-old-tags': a.dropOldTags = true; break;
      case '--data-dir': a.dataDir = v; break;
      case '--allow-connections': a.allowConnections = true; break;
      case '--json': a.json = true; break;
      default: throw new Refused(`unknown argument ${arg}`);
    }
  }
  if (!/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(a.database)) throw new Refused(`invalid database ${a.database}`);
  if (!a.before && !(a.olderThanDays >= 0)) throw new Refused('--older-than-days must be a number ≥ 0');
  if (a.before && Number.isNaN(Date.parse(a.before))) throw new Refused(`--before is not a date: ${a.before}`);
  return a;
}

/** A SQL string literal: Dolt follows MySQL quoting. */
export function sqlString(s) {
  return `'${String(s).replace(/\\/g, '\\\\').replace(/'/g, "''")}'`;
}

/** Runs SQL through the dolt CLI, on the live server or embedded in a data dir. */
export function doltRunner({ database, dataDir, env = process.env }) {
  let args;
  let cwd;
  const childEnv = { ...env };
  if (dataDir) {
    args = ['sql'];
    cwd = dataDir;
  } else {
    const c = doltConnection(database, env);
    args = ['--host', c.host, '--port', String(c.port), '--user', c.user, '--no-tls', '--use-db', database, 'sql'];
    childEnv.DOLT_CLI_PASSWORD = c.password || '';
  }
  const run = (sql, { json = true } = {}) => {
    const r = spawnSync('dolt', json ? [...args, '-r', 'json', '-q', sql] : args, {
      cwd, env: childEnv, encoding: 'utf8', input: json ? '' : sql, maxBuffer: 256 * 1024 * 1024, timeout: 30 * 60_000,
    });
    if (r.error) throw new Error(`dolt: ${r.error.message}`);
    const err = `${r.stderr || ''}`.trim();
    if (r.status !== 0 || /^error/im.test(r.stdout || '')) {
      throw new Error(`dolt sql failed (exit ${r.status}): ${(err || r.stdout || '').split('\n').filter(Boolean).slice(-3).join(' | ')}`);
    }
    if (!json) return null;
    const out = (r.stdout || '').trim();
    if (!out) return [];
    // One JSON document per statement; we only ever send one.
    return JSON.parse(out).rows ?? [];
  };
  return run;
}

/** Everything a squash needs to know, read without changing anything. */
export function plan(q, { cutoff, dropOldTags }) {
  const log = q('SELECT commit_hash AS hash, committer AS author, email, date, message FROM dolt_log ORDER BY date ASC');
  const merges = q('SELECT commit_hash FROM dolt_commit_ancestors GROUP BY commit_hash HAVING COUNT(*) > 1 LIMIT 1');
  if (merges.length) throw new Refused(`history has merge commits (${merges[0].commit_hash}); only a linear history can be squashed`);
  // dolt_log's date order matches the (linear) graph order except for equal
  // timestamps; walk parents from the tip to get the true order.
  const parents = new Map(q('SELECT commit_hash, parent_hash FROM dolt_commit_ancestors').map((r) => [r.commit_hash, r.parent_hash]));
  const byHash = new Map(log.map((c) => [c.hash, c]));
  const tip = q("SELECT HASHOF('HEAD') AS h")[0].h;
  const chain = [];
  for (let h = tip; h && byHash.has(h); h = parents.get(h)) chain.push(byHash.get(h));
  chain.reverse();
  if (chain.length !== log.length) throw new Refused(`HEAD reaches ${chain.length} of ${log.length} commits — other branches hold history; squash refuses`);
  const root = chain[0];
  const cutIdx = chain.findLastIndex((c, i) => i > 0 && Date.parse(`${c.date}Z`.replace(' ', 'T')) < cutoff.getTime());
  const branches = q('SELECT name FROM dolt_branches').map((r) => r.name);
  const tags = q('SELECT tag_name AS name, tag_hash AS hash, message FROM dolt_tags');
  const pos = new Map(chain.map((c, i) => [c.hash, i]));
  const keptTags = tags.filter((t) => pos.get(t.hash) > cutIdx);
  const oldTags = tags.filter((t) => !(pos.get(t.hash) > cutIdx));
  const p = {
    tip, root: root.hash, commits: chain.length,
    cut: cutIdx > 0 ? { hash: chain[cutIdx].hash, date: chain[cutIdx].date, index: cutIdx } : null,
    squashed: Math.max(0, cutIdx), replayed: cutIdx > 0 ? chain.length - cutIdx - 1 : 0,
    otherBranches: branches.filter((b) => b !== 'main'),
    keptTags: keptTags.map((t) => t.name), oldTags: oldTags.map((t) => t.name),
    chain, tags,
  };
  if (p.otherBranches.length) throw new Refused(`other branches exist (${p.otherBranches.join(', ')}); they keep old history alive — merge or delete them first`);
  if (p.cut && oldTags.length && !dropOldTags) {
    throw new Refused(`tags at or before the cut would keep the old history alive: ${p.oldTags.join(', ')} — pass --drop-old-tags to delete them`);
  }
  return p;
}

function commitArgs(c) {
  const author = `${c.author} <${c.email}>`;
  const date = `${String(c.date).replace(' ', 'T')}Z`;
  return `'--allow-empty', '-m', ${sqlString(c.message)}, '--author', ${sqlString(author)}, '--date', ${sqlString(date)}`;
}

/** The replay script: one session, stops at the first error. main is not touched. */
export function replayScript(p) {
  const cut = p.chain[p.cut.index];
  const lines = [
    `CALL DOLT_BRANCH(${sqlString(TMP_NEW)}, ${sqlString(cut.hash)});`,
    `CALL DOLT_CHECKOUT(${sqlString(TMP_NEW)});`,
    `CALL DOLT_RESET('--soft', ${sqlString(p.root)});`,
    `CALL DOLT_COMMIT(${commitArgs({ ...cut, author: 'km-core', email: 'km-core@km-core', message: `squash: history up to ${cut.date} (${p.squashed} commits)` })});`,
    `CALL DOLT_BRANCH(${sqlString(TMP_WORK)}, ${sqlString(TMP_NEW)});`,
    `CALL DOLT_CHECKOUT(${sqlString(TMP_WORK)});`,
  ];
  for (const c of p.chain.slice(p.cut.index + 1)) {
    lines.push(
      `CALL DOLT_RESET('--hard', ${sqlString(c.hash)});`,
      `CALL DOLT_RESET('--soft', ${sqlString(TMP_NEW)});`,
      `CALL DOLT_COMMIT(${commitArgs(c)});`,
      `CALL DOLT_BRANCH('-f', ${sqlString(TMP_NEW)}, ${sqlString(TMP_WORK)});`,
    );
  }
  lines.push(`CALL DOLT_CHECKOUT('main');`, `CALL DOLT_BRANCH('-D', ${sqlString(TMP_WORK)});`);
  return lines.join('\n');
}

function cleanupTemp(q) {
  for (const b of [TMP_WORK, TMP_NEW]) {
    try { q(`CALL DOLT_BRANCH('-D', ${sqlString(b)})`); } catch { /* not there */ }
  }
}

export function squash(q, p, { dropOldTags, log = () => {} }) {
  const cut = p.chain[p.cut.index];
  cleanupTemp(q);
  log(`replaying ${p.replayed} commits onto a squash of ${p.squashed} …`);
  q(replayScript(p), { json: false });

  // Old → new, by position: the replay is 1:1 and in order.
  const fresh = q(`SELECT commit_hash AS hash FROM dolt_log(${sqlString(TMP_NEW)})`).map((r) => r.hash).reverse();
  const replayedOld = p.chain.slice(p.cut.index + 1).map((c) => c.hash);
  if (fresh.length !== replayedOld.length + 2) {
    throw new Error(`replay produced ${fresh.length - 2} commits for ${replayedOld.length}; main untouched`);
  }
  const map = new Map(replayedOld.map((h, i) => [h, fresh[i + 2]]));
  map.set(cut.hash, fresh[1]);

  // Nothing may have changed main meanwhile, and the replay must hold exactly its data.
  const nowTip = q("SELECT HASHOF('main') AS h")[0].h;
  if (nowTip !== p.tip) throw new Error(`main moved during the replay (${p.tip} → ${nowTip}) — a writer is running; main untouched`);
  const diff = q(`SELECT COUNT(*) AS n FROM dolt_diff_summary('main', ${sqlString(TMP_NEW)})`)[0].n;
  if (Number(diff) !== 0) throw new Error(`replayed tip differs from main in ${diff} table(s); main untouched`);

  log('moving main to the replayed history …');
  q(`CALL DOLT_RESET('--hard', ${sqlString(TMP_NEW)})`);
  q(`CALL DOLT_BRANCH('-D', ${sqlString(TMP_NEW)})`);

  // Tags: replayed ones follow their commit; old ones go (planned and allowed).
  for (const t of p.tags) {
    q(`CALL DOLT_TAG('-d', ${sqlString(t.name)})`);
    const to = map.get(t.hash) && p.keptTags.includes(t.name) ? map.get(t.hash) : null;
    if (to) q(`CALL DOLT_TAG(${sqlString(t.name)}, ${sqlString(to)}, '-m', ${sqlString(t.message || t.name)})`);
    else if (!dropOldTags) throw new Error(`tag ${t.name} has no replayed commit`);
  }

  // Changeset records: remap `commit`, or remove it when it points into the squash.
  const rows = q("SELECT id, JSON_UNQUOTE(JSON_EXTRACT(value, '$.commit')) AS c FROM records WHERE prefix = 'changeset' AND JSON_EXTRACT(value, '$.commit') IS NOT NULL");
  let remapped = 0;
  let cleared = 0;
  const stmts = [];
  for (const r of rows) {
    const to = map.get(r.c);
    if (to && to !== fresh[1]) {
      stmts.push(`UPDATE records SET value = JSON_SET(value, '$.commit', ${sqlString(to)}) WHERE prefix = 'changeset' AND id = ${sqlString(r.id)};`);
      remapped++;
    } else {
      stmts.push(`UPDATE records SET value = JSON_REMOVE(value, '$.commit') WHERE prefix = 'changeset' AND id = ${sqlString(r.id)};`);
      cleared++;
    }
  }
  if (stmts.length) {
    stmts.push(`CALL DOLT_COMMIT('-Am', ${sqlString(`squash: remap changeset commits (${remapped} remapped, ${cleared} cleared)`)}, '--author', ${sqlString(SQUASH_AUTHOR)});`);
    q(stmts.join('\n'), { json: false });
  }

  log('garbage-collecting …');
  q('CALL DOLT_GC()');
  return { remapped, cleared, newTip: q("SELECT HASHOF('main') AS h")[0].h };
}

function otherConnections(q) {
  try {
    const rows = q('SHOW PROCESSLIST');
    return rows.filter((r) => String(r.Info ?? r.INFO ?? '').toUpperCase().indexOf('SHOW PROCESSLIST') === -1);
  } catch {
    return [];
  }
}

export function main(argv = process.argv.slice(2), { env = process.env, out = (s) => process.stdout.write(`${s}\n`) } = {}) {
  let a;
  try {
    a = parseArgs(argv);
  } catch (err) {
    process.stderr.write(`${err.message}\n`);
    return 1;
  }
  const q = doltRunner({ database: a.database, dataDir: a.dataDir, env });
  const cutoff = a.before ? new Date(a.before) : new Date(Date.now() - a.olderThanDays * 86_400_000);
  const say = (s) => { if (!a.json) out(s); };
  try {
    const p = plan(q, { cutoff, dropOldTags: a.dropOldTags });
    const report = {
      database: a.database, cutoff: cutoff.toISOString(), commits: p.commits, cut: p.cut,
      squashed: p.squashed, replayed: p.replayed, keptTags: p.keptTags, droppedTags: p.cut ? p.oldTags : [],
      applied: false,
    };
    say(`${a.database}: ${p.commits} commits; cut ${cutoff.toISOString()}`);
    if (!p.cut) {
      say('nothing older than the cut — nothing to squash');
      if (a.json) out(JSON.stringify(report, null, 2));
      return 0;
    }
    say(`  squash ${p.squashed} commits up to ${p.cut.date} into one, replay ${p.replayed} after it`);
    say(`  tags kept (moved): ${p.keptTags.join(', ') || 'none'}; dropped: ${p.oldTags.join(', ') || 'none'}`);
    if (!a.apply) {
      say('dry run — pass --apply to do it (stop obs-api and semantic-analysis first; see the header of this script)');
      if (a.json) out(JSON.stringify(report, null, 2));
      return 0;
    }
    if (!a.dataDir && !a.allowConnections) {
      const others = otherConnections(q);
      if (others.length) {
        throw new Refused(`${others.length} other client(s) connected to the Dolt server (${others.slice(0, 3).map((r) => r.User ?? r.USER ?? '?').join(', ')}) — stop obs-api and semantic-analysis first`);
      }
    }
    const r = squash(q, p, { dropOldTags: a.dropOldTags, log: say });
    Object.assign(report, { applied: true, ...r });
    say(`done: main at ${r.newTip}; changeset commits remapped ${r.remapped}, cleared ${r.cleared}`);
    if (a.json) out(JSON.stringify(report, null, 2));
    return 0;
  } catch (err) {
    process.stderr.write(`kb-squash-history: ${err.message}\n`);
    return err instanceof Refused ? 1 : 2;
  }
}

runIfMain(import.meta.url, () => {
  process.exitCode = main();
});
