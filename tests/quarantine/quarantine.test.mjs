/**
 * Quarantine (lib/quarantine/index.mjs): data moves, a decoy stays, and any read
 * or write through the old path is noticed.
 *
 * Runner: node --test tests/quarantine/quarantine.test.mjs
 */
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { absorbScans, CATALOGUE, MARKER, plan, quarantine, readsVisible, rearm, records, restore, status } from '../../lib/quarantine/index.mjs';

const root = process.getuid?.() === 0;
let base, opts;
const at = (...p) => path.join(base, 'repo', ...p);
const STORE = { id: 'store', base: 'repo', path: '.data/store', bait: ['exports/general.json'], why: 'test' };
const LOGS = { id: 'logs', base: 'repo', path: '.data/old-*.log', why: 'test' };

function write(p, text = 'data') { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); }
const move = (entry) => plan(opts).filter((p) => p.id === entry.id).map((p) => quarantine(entry, p.original, opts));
const state = () => status(opts).items.map((i) => i.state);

beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'quarantine-'));
  opts = { repoRoot: at(), dataHome: path.join(base, 'data'), quarantineRoot: path.join(base, 'q'), catalogue: [STORE, LOGS], emptied: [] };
  write(at('.data/store/exports/general.json'), '{"nodes":[]}');
  write(at('.data/store/level.db/LOCK'), '');
  write(at('.data/old-a.log')); write(at('.data/old-b.log')); write(at('.data/live.log'));
});
afterEach(() => {
  const open = (d) => { fs.chmodSync(d, 0o755); for (const e of fs.readdirSync(d, { withFileTypes: true })) if (e.isDirectory()) open(path.join(d, e.name)); };
  open(base);
  fs.rmSync(base, { recursive: true, force: true });
});

describe('moving', () => {
  test('the data is stored whole, a decoy stays, and restore undoes it exactly', () => {
    const [rec] = move(STORE);
    assert.equal(fs.readFileSync(path.join(rec.stored, 'exports/general.json'), 'utf8'), '{"nodes":[]}');
    assert.equal(rec.files, 2);
    assert.deepEqual(fs.readdirSync(at('.data/store')).sort(), [MARKER, 'exports']);
    assert.deepEqual(state(), ['quiet']);
    assert.equal(plan(opts).some((p) => p.id === 'store'), false, 'a decoy is not planned again');

    restore('store', opts);
    assert.deepEqual(fs.readdirSync(at('.data/store')).sort(), ['exports', 'level.db']);
    assert.equal(fs.readFileSync(at('.data/store/exports/general.json'), 'utf8'), '{"nodes":[]}');
    assert.deepEqual(records(opts), []);
  });

  test('a glob takes the files it names and no other', () => {
    assert.deepEqual(move(LOGS).map((r) => r.key), ['logs--old-a.log', 'logs--old-b.log']);
    assert.equal(fs.readFileSync(at('.data/live.log'), 'utf8'), 'data');
    assert.equal(fs.statSync(at('.data/old-a.log')).mode & 0o777, 0o444);
  });
});

describe('watching', () => {
  test('a read of a known file, or of the marker, is noticed; stat and listing are not', (t) => {
    move(STORE);
    if (!readsVisible(base)) return t.skip('this file system hides reads');
    fs.readdirSync(at('.data/store')); fs.existsSync(at('.data/store/exports/general.json')); status(opts);
    assert.deepEqual(state(), ['quiet']);
    fs.readFileSync(at('.data/store/exports/general.json'));
    const s = status(opts);
    assert.equal(s.status, 'failed');
    assert.equal(s.items[0].state, 'opened');
    assert.match(s.message, /exports\/general\.json was opened/);

    const rec = rearm('store', opts);
    assert.equal(rec.hits.length, 1, 'the hit stays on record');
    assert.deepEqual(state(), ['quiet']);
  });

  test('a pass over the whole folder is noted and watched again; an item read alone twice is reported', (t) => {
    const ids = ['a', 'b', 'c'];
    opts.catalogue = ids.map((id) => ({ id, base: 'repo', path: `.data/${id}.txt`, why: 'test' }));
    for (const id of ids) write(at(`.data/${id}.txt`));
    for (const e of opts.catalogue) move(e);
    if (!readsVisible(base)) return t.skip('this file system hides reads');
    const read = (id) => fs.readFileSync(at(`.data/${id}.txt`));
    // As if armed long ago: a read right after arming is the machine's own scan.
    const age = () => { for (const r of records(opts)) fs.writeFileSync(path.join(opts.quarantineRoot, r.key, 'record.json'), JSON.stringify({ ...r, armedAt: '2026-01-01T00:00:00.000Z' })); };

    age();
    for (const id of ids) read(id);
    assert.deepEqual(absorbScans(opts).sort(), ids);
    const s = status(opts);
    assert.equal(s.status, 'passed');
    assert.match(s.message, /3 quarantined, none used \(last pass over the whole folder: /);
    assert.deepEqual(records(opts).map((r) => r.hits.map((h) => h.state)), [['scan'], ['scan'], ['scan']]);

    read('b');
    assert.deepEqual(absorbScans(opts), ['b'], 'just armed: the scanner');
    assert.equal(records(opts).find((r) => r.key === 'b').hits.length, 1, 'and nothing to note');
    age();
    read('b');
    assert.deepEqual(absorbScans(opts), ['b'], 'the pass was still running');
    assert.deepEqual(records(opts).find((r) => r.key === 'b').hits.map((h) => h.state), ['scan', 'scan']);

    // Long after that pass: one read is noted, the next one is reported.
    for (const r of records(opts)) fs.writeFileSync(path.join(opts.quarantineRoot, r.key, 'record.json'), JSON.stringify({ ...r, hits: [], armedAt: '2026-01-01T00:00:00.000Z' }));
    read('b');
    assert.deepEqual(absorbScans(opts), ['b']);
    assert.match(status(opts).message, /none used; read once, watching: b$/);
    age();
    read('b');
    assert.deepEqual(absorbScans(opts), []);
    assert.deepEqual(status(opts).items.filter((i) => i.state !== 'quiet').map((i) => i.key), ['b']);
  });

  test('a new entry in an emptied folder is reported', () => {
    opts.emptied = ['.data'];
    fs.rmSync(at('.data/live.log')); move(STORE); move(LOGS);
    assert.equal(status(opts).items.some((i) => i.state === 'written'), false);
    write(at('.data/stray.json'));
    const s = status(opts);
    assert.equal(s.status, 'failed');
    assert.match(s.message, /stray\.json is new: something still writes to \.data\//);
  });

  test('in a folder in daily use a read does not count, a write does', () => {
    opts.catalogue = [{ ...STORE, searched: true }];
    move(opts.catalogue[0]);
    fs.readFileSync(at('.data/store/exports/general.json'));
    assert.deepEqual(state(), ['quiet']);
    fs.chmodSync(at('.data/store'), 0o755); fs.writeFileSync(at('.data/store/new'), 'x');
    assert.deepEqual(state(), ['written']);
  });

  test('writing fails at once', { skip: root }, () => {
    move(STORE); move(LOGS);
    assert.throws(() => fs.writeFileSync(at('.data/store/new'), 'x'), /EACCES/);
    assert.throws(() => fs.appendFileSync(at('.data/old-a.log'), 'x'), /EACCES/);
    assert.ok(state().every((s) => s === 'quiet' || s === 'opened'), 'refused, so never "written"');
  });

  test('a decoy that was replaced or got company is reported, and restore will not bury it', () => {
    move(STORE); move(LOGS);
    fs.rmSync(at('.data/old-a.log'), { force: true }); fs.writeFileSync(at('.data/old-a.log'), 'new');
    fs.chmodSync(at('.data/store'), 0o755); fs.writeFileSync(at('.data/store/new'), 'x');
    const s = Object.fromEntries(status(opts).items.map((i) => [i.key, i.state]));
    assert.deepEqual(s, { 'logs--old-a.log': 'written', 'logs--old-b.log': 'quiet', store: 'written' });
    assert.throws(() => rearm('store', opts), /restore/);
    assert.throws(() => restore('store', opts));
    assert.equal(fs.readFileSync(at('.data/store/new'), 'utf8'), 'x');
  });
});

test('the catalogue names each path once, inside its base', () => {
  assert.equal(new Set(CATALOGUE.map((e) => e.id)).size, CATALOGUE.length);
  assert.equal(new Set(CATALOGUE.map((e) => `${e.base}:${e.path}`)).size, CATALOGUE.length);
  for (const e of CATALOGUE) assert.ok(!path.isAbsolute(e.path) && !e.path.includes('..') && e.why, e.id);
});
