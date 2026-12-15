/**
 * scripts/migrate-kb-to-dolt.mjs against a real, throwaway dolt sql-server
 * (.planning/dolt-persistence-plan.md, Step 7).
 */

import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { ClassicLevel } from 'classic-level';

import { HAS_DOLT, ensureDoltForTests, testDatabaseName } from '../helpers/dolt-test-server.mjs';
import { kbLayout } from '../../lib/kb/layout.mjs';
import { migrateStore } from '../../scripts/migrate-kb-to-dolt.mjs';

const REPO = path.resolve(import.meta.dirname, '..', '..');
const SCRIPT = path.join(REPO, 'scripts', 'migrate-kb-to-dolt.mjs');
const mysql = createRequire(path.join(REPO, 'lib', 'km-core', 'package.json'))('mysql2/promise');

const ID = {
  a: '01936f00-0000-7000-8000-00000000000a',
  b: '01936f00-0000-7000-8000-00000000000b',
  c: '01936f00-0000-7000-8000-00000000000c',
  d: '01936f00-0000-7000-8000-00000000000d',
};
const RECENT = new Date(Date.now() - 2 * 86_400_000).toISOString();
const GRAPH_OPTIONS = { type: 'directed', multi: true, allowSelfLoops: true };

function entity(id, name, extra = {}) {
  return {
    key: id,
    attributes: {
      id, name, entityType: 'Component', ontologyClass: 'Component', layer: 'evidence', description: `${name} text`,
      createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
      metadata: { project: 'coding', score: 0.91 },
      ...extra,
    },
  };
}

function relation(from, type, to, extra = {}) {
  return { key: `${from}-${type}-${to}`, source: from, target: to, attributes: { from, to, type, ...extra } };
}

/** A data home with one export file and a LevelDB with a graph and records. */
async function fixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-kb-dolt-')));
  const dataHome = path.join(root, 'data');
  const exportsDir = path.join(dataHome, 'kb', 'knowledge-graph', 'exports');
  fs.mkdirSync(exportsDir, { recursive: true });
  const leveldb = path.join(root, 'leveldb');

  const state = {
    attributes: { kmTombstones: { entities: { [ID.d]: { at: RECENT, meta: { project: 'coding' } } }, relations: {} } },
    options: GRAPH_OPTIONS,
    nodes: [
      entity(ID.a, 'alpha', {
        createdBy: { agent: 'claude', model: 'x', at: '2026-12-01T00:00:00.000Z' },
        legacyId: { system: 'A', id: 7 },
        embedding: [],
        validUntil: null,
        someUnknownAttribute: { nested: [1, 'two'] },
      }),
      entity(ID.b, 'beta (old)'),
    ],
    edges: [relation(ID.a, 'uses', ID.b, { validUntil: '2027-01-01T00:00:00.000Z', weightUnknown: 3, metadata: { w: 0.5 } })],
  };
  const exportGraph = {
    attributes: {
      kmTombstones: {
        entities: { expired: { at: '2020-01-01T00:00:00.000Z', meta: {} } },
        relations: { [`${ID.a}\u0000old\u0000${ID.b}`]: { at: RECENT, meta: {} } },
      },
    },
    options: GRAPH_OPTIONS,
    nodes: [
      entity(ID.b, 'beta', { updatedAt: '2026-12-10T00:00:00.000Z' }),
      entity(ID.c, 'gamma'),
      entity(ID.d, 'deleted elsewhere'),
    ],
    edges: [relation(ID.b, 'contains', ID.c)],
  };
  fs.writeFileSync(path.join(exportsDir, 'general.json'), JSON.stringify(exportGraph, null, 2));

  const db = new ClassicLevel(leveldb, { valueEncoding: 'utf8' });
  await db.open();
  await db.put('graph:state', JSON.stringify(state));
  await db.put('changeset:cs-1', JSON.stringify({ id: 'cs-1', ops: [{ op: 'put', score: 0.25 }] }));
  await db.put('changeset:cs-2', JSON.stringify({ id: 'cs-2', ops: [] }));
  await db.put('producer:claude', JSON.stringify({ trust: 'review' }));
  await db.close();

  return { root, dataHome, exportsDir, leveldb, done: () => fs.rmSync(root, { recursive: true, force: true }) };
}

function snapshotDir(dir) {
  const out = {};
  for (const f of fs.readdirSync(dir, { recursive: true })) {
    const p = path.join(dir, f);
    if (fs.statSync(p).isFile()) out[f] = fs.readFileSync(p, 'base64');
  }
  return out;
}

function run(args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (code) => {
      let report = null;
      try { report = JSON.parse(stdout); } catch { /* not JSON */ }
      resolve({ code, stdout, stderr, report });
    });
  });
}

describe('migrate-kb-to-dolt', { skip: !HAS_DOLT && 'dolt is not installed' }, () => {
  let server;
  let fx;
  let env;
  const database = testDatabaseName('mig');
  const sql = async (db, query, params = []) => {
    const c = await mysql.createConnection({ host: server.host, port: server.port, user: 'root', database: db });
    try { return (await c.query(query, params))[0]; } finally { await c.end(); }
  };
  const args = (db, ...more) => ['--store=knowledge', '--layout=domain', `--leveldb=${fx.leveldb}`, `--database=${db}`, ...more];

  before(async () => {
    server = await ensureDoltForTests();
    fx = await fixture();
    env = { CODING_DATA_HOME: fx.dataHome, KM_DOLT_URL: server.url };
  });
  after(() => fx?.done());

  test('migrates LevelDB + JSON exports with records, in one commit, leaving the exports untouched', async () => {
    const exportsBefore = snapshotDir(fx.exportsDir);
    const r = await run(args(database), env);
    assert.equal(r.code, 0, r.stderr);
    const s = r.report.stores[0];
    assert.equal(s.status, 'migrated');
    assert.match(s.commit, /^[0-9a-v]{32}$/);
    assert.deepEqual(s.mismatches, []);
    assert.equal(s.counts.entities, 3, 'alpha, beta, gamma — the tombstoned one is not resurrected');
    assert.equal(s.counts.relations, 2);
    assert.deepEqual(s.counts.recordsByPrefix, { changeset: 2, producer: 1 });
    assert.deepEqual(r.report.keptLevelDb, [fx.leveldb]);
    assert.ok(fs.existsSync(fx.leveldb), 'the LevelDB is kept');

    const rows = await sql(database, 'SELECT id, name, metadata FROM entities ORDER BY name');
    assert.deepEqual(rows.map((x) => x.name), ['alpha', 'beta', 'gamma'], 'the newer export copy of beta won');
    assert.equal(typeof rows[0].metadata.score, 'number');
    const stones = await sql(database, 'SELECT kind, `key` FROM tombstones ORDER BY kind');
    assert.deepEqual(stones.map((x) => x.kind), ['entity', 'relation'], 'the expired tombstone was pruned');
    const log = await sql(database, 'SELECT message, committer FROM dolt_log ORDER BY date DESC LIMIT 1');
    assert.match(log[0].message, /^migration: LevelDB \+ JSON exports → Dolt \(knowledge\)/);
    assert.equal(log[0].committer, 'migrate-kb-to-dolt');

    assert.deepEqual(snapshotDir(fx.exportsDir), exportsBefore, 'export files byte-identical, none added');
  });

  test('a rerun reports already-migrated and adds no commit', async () => {
    const before = (await sql(database, 'SELECT COUNT(*) AS n FROM dolt_log'))[0].n;
    const r = await run(args(database), env);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.report.stores[0].status, 'already-migrated');
    assert.equal(r.report.stores[0].commit, null);
    assert.equal((await sql(database, 'SELECT COUNT(*) AS n FROM dolt_log'))[0].n, before);
  });

  test('--verify passes on the migrated database', async () => {
    const r = await run(args(database, '--verify'), env);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.report.stores[0].status, 'verified');
  });

  test('a tampered row makes --verify exit 1 and names it', async () => {
    const db = testDatabaseName('mig');
    assert.equal((await run(args(db), env)).code, 0);
    await sql(db, 'UPDATE entities SET description = ? WHERE id = ?', ['tampered', ID.c]);
    const r = await run(args(db, '--verify'), env);
    assert.equal(r.code, 1, r.stderr);
    assert.equal(r.report.stores[0].status, 'mismatch');
    assert.deepEqual(r.report.stores[0].mismatches, [`entity ${ID.c}: content differs`]);
  });

  test('a database holding different data is refused, not overwritten (exit 2)', async () => {
    const db = testDatabaseName('mig');
    assert.equal((await run(args(db), env)).code, 0);
    await sql(db, 'UPDATE entities SET name = ? WHERE id = ?', ['changed', ID.a]);
    const r = await run(args(db), env);
    assert.equal(r.code, 2);
    assert.match(r.stderr, /refusing to write over them/);
    assert.equal((await sql(db, 'SELECT name FROM entities WHERE id = ?', [ID.a]))[0].name, 'changed');
  });

  test('a locked LevelDB exits 2 and points at --exports-only', async () => {
    const holder = new ClassicLevel(fx.leveldb, { valueEncoding: 'utf8' });
    await holder.open();
    try {
      const r = await run(args(testDatabaseName('mig')), env);
      assert.equal(r.code, 2);
      assert.match(r.stderr, /locked or unreadable .*--exports-only/);
    } finally {
      await holder.close();
    }
  });

  test('--exports-only migrates the JSON exports alone', async () => {
    const db = testDatabaseName('mig');
    const r = await run(['--store=knowledge', '--layout=domain', '--exports-only', `--database=${db}`], env);
    assert.equal(r.code, 0, r.stderr);
    const s = r.report.stores[0];
    assert.equal(s.status, 'migrated');
    assert.equal(s.sources.leveldb, null);
    assert.equal(s.counts.records, 0);
    // Without LevelDB there is no tombstone for D and no alpha.
    assert.deepEqual((await sql(db, 'SELECT name FROM entities ORDER BY name')).map((x) => x.name), ['beta', 'deleted elsewhere', 'gamma']);
  });

  test('the owner layout merges every project file', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-kb-owner-')));
    try {
      const repo = path.join(root, 'proj');
      fs.mkdirSync(path.join(repo, '.git', 'info'), { recursive: true });
      fs.writeFileSync(path.join(repo, '.git', 'info', 'exclude'), '.coding/\n');
      fs.mkdirSync(path.join(repo, '.coding', 'kb', 'knowledge-graph'), { recursive: true });
      fs.writeFileSync(path.join(repo, '.coding', 'kb', 'knowledge-graph', 'proj.json'),
        JSON.stringify({ attributes: {}, options: GRAPH_OPTIONS, nodes: [entity(ID.a, 'in-repo')], edges: [] }));
      const exportsDir = path.join(root, 'data', 'kb', 'knowledge-graph', 'exports');
      fs.mkdirSync(path.join(exportsDir, 'projects'), { recursive: true });
      fs.writeFileSync(path.join(exportsDir, 'projects', 'other.json'),
        JSON.stringify({ attributes: {}, options: GRAPH_OPTIONS, nodes: [entity(ID.b, 'local')], edges: [relation(ID.a, 'uses', ID.b)] }));
      const layout = kbLayout({
        mode: 'owner', env: {}, dataHome: path.join(root, 'data'), teamsDoc: { teams: {}, active: [] },
        sharedRoot: path.join(root, 'shared'), repos: [{ path: repo }], codingRoot: path.join(root, 'tools'),
      });
      const spec = {
        store: 'knowledge', database: testDatabaseName('mig'), leveldb: null, exportDir: exportsDir, layout,
        ontologyDir: path.join(REPO, 'lib', 'km-core', 'ontology'),
      };
      const s = await migrateStore(spec, 'migrate', { KM_DOLT_URL: server.url });
      assert.equal(s.status, 'migrated');
      assert.equal(s.sources.jsonFiles, 2);
      assert.equal(s.counts.entities, 2);
      assert.equal(s.counts.relations, 1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('the script never deletes anything', () => {
    const src = fs.readFileSync(SCRIPT, 'utf8');
    assert.doesNotMatch(src, /rmSync|unlink|rm -rf|\.rm\(|rmdir/);
  });
});
