// Dolt cut-over guard (plan .planning/dolt-persistence-plan.md, step 10).
//
// Coding opens its knowledge stores on Dolt only. km-core keeps a LevelDB
// backend because OKM still uses it, so nothing in km-core stops a coding file
// from passing `dbPath` again. This test does: every `new GraphKMStore(` in
// coding and semantic-analysis passes a Dolt connection, and the LevelDB path
// helper `graphDbDir(` is called only by the code that migrates away from it.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const B = 'integrations/semantic-analysis';

// Files (or directory prefixes ending in '/') that may call graphDbDir(), and why.
const GRAPH_DB_DIR_ALLOWED = new Map([
  ['scripts/migrate-kb-to-dolt.mjs', 'reads the old LevelDB as the migration source'],
  ['scripts/migrate-data-home.mjs', 'moves the old LevelDB directory into the data home'],
  ['lib/paths/', 'defines the helper'],
]);

// Files that may import a LevelDB package (level, classic-level, levelgraph, leveldown, levelup).
const LEVELDB_IMPORT_ALLOWED = new Map([
  ['scripts/migrate-kb-to-dolt.mjs', 'reads the old LevelDB as the migration source'],
]);

// Files that may spell a `leveldb` path segment in a string ('leveldb', '.data/x/leveldb', …).
// A path built by hand reaches the retired store without graphDbDir(), which is how a
// capture step kept copying it after the cut-over.
const LEVELDB_PATH_ALLOWED = new Map([
  ['scripts/migrate-kb-to-dolt.mjs', 'the experiments LevelDB is a migration source'],
  ['scripts/migrate-data-home.mjs', 'moves the old LevelDB directories into the data home'],
  ['lib/paths/', 'defines where the retired directories are'],
  ['src/ontology/heuristics/coding-heuristics.ts', 'a classifier keyword: older text about the graph store names LevelDB'],
]);

function listed(cwd, prefixes) {
  const out = execFileSync('git', ['ls-files', '-z', '--', ...prefixes], { cwd, encoding: 'utf8' });
  return out.split('\0').filter(Boolean);
}

function inScope(f) {
  return /\.(c|m)?(j|t)s$/.test(f) &&
    !f.endsWith('.d.ts') &&
    !/\.test\.[cm]?[jt]s$/.test(f) &&
    !/(^|\/)(tests?|__tests__|fixtures|dist|node_modules)\//.test(f);
}

function sourceFiles() {
  const coding = listed(REPO, ['scripts', 'src', 'lib', 'bin'])
    .filter((f) => !f.startsWith('lib/km-core/'));
  const b = listed(path.join(REPO, B), ['src', 'scripts']).map((f) => `${B}/${f}`);
  const dashboard = listed(REPO, ['integrations/system-health-dashboard/server.js']);
  return [...coding, ...b, ...dashboard].filter(inScope);
}

// Remove comments, keep strings, so a comment that mentions `dbPath` or
// `new GraphKMStore(` neither trips nor satisfies the checks.
function stripComments(src) {
  let out = '';
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    const n = src[i + 1];
    if (c === '/' && n === '/') {
      while (i < src.length && src[i] !== '\n') i++;
    } else if (c === '/' && n === '*') {
      const end = src.indexOf('*/', i + 2);
      i = end === -1 ? src.length : end + 2;
    } else if (c === '"' || c === "'" || c === '`') {
      let j = i + 1;
      while (j < src.length && src[j] !== c) j += src[j] === '\\' ? 2 : 1;
      out += src.slice(i, j + 1);
      i = j + 1;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

// The argument list of the call that opens at `open` (the index of its '(').
function argumentList(code, open) {
  let depth = 0;
  for (let i = open; i < code.length; i++) {
    const c = code[i];
    if (c === '"' || c === "'" || c === '`') {
      let j = i + 1;
      while (j < code.length && code[j] !== c) j += code[j] === '\\' ? 2 : 1;
      i = j;
    } else if (c === '(') depth++;
    else if (c === ')' && --depth === 0) return code.slice(open + 1, i);
  }
  return code.slice(open + 1);
}

const files = sourceFiles();
const code = new Map(files.map((f) => [f, stripComments(fs.readFileSync(path.join(REPO, f), 'utf8'))]));

test('the scan covers coding and semantic-analysis', () => {
  // CI checks this submodule out explicitly (.github/workflows/tests.yml) so the scan runs there too.
  assert.ok(files.some((f) => f.startsWith('scripts/')), 'no coding scripts found');
  assert.ok(files.some((f) => f.startsWith(`${B}/src/`)), `no ${B}/src files found — is the submodule checked out?`);
});

test('every new GraphKMStore( passes a Dolt connection and no dbPath', () => {
  const offenders = [];
  let calls = 0;
  for (const [f, text] of code) {
    for (const m of text.matchAll(/new\s+(?:[\w$]+\.)?GraphKMStore\s*\(/g)) {
      calls++;
      const args = argumentList(text, m.index + m[0].length - 1);
      const line = text.slice(0, m.index).split('\n').length;
      if (!/\bdolt\b/.test(args)) offenders.push(`${f}:${line} has no dolt`);
      if (/\bdbPath\b/.test(args)) offenders.push(`${f}:${line} passes dbPath`);
    }
  }
  assert.ok(calls > 10, `expected the KB store openers, found ${calls} constructions`);
  assert.deepEqual(offenders, [], `these stores are not opened on Dolt:\n  ${offenders.join('\n  ')}`);
});

const allowed = (f) => [...GRAPH_DB_DIR_ALLOWED.keys()].some((a) => (a.endsWith('/') ? f.startsWith(a) : f === a));

test('graphDbDir( is called only by the migration code and lib/paths', () => {
  const offenders = [...code].filter(([f, text]) => /\bgraphDbDir\s*\(/.test(text) && !allowed(f)).map(([f]) => f);
  assert.deepEqual(offenders, [], `these files still resolve the LevelDB directory:\n  ${offenders.join('\n  ')}`);
});

test('every graphDbDir( allow-list entry is still in use', () => {
  const stale = [...GRAPH_DB_DIR_ALLOWED.keys()].filter((a) =>
    ![...code].some(([f, text]) => (a.endsWith('/') ? f.startsWith(a) : f === a) && /\bgraphDbDir\s*\(/.test(text)));
  assert.deepEqual(stale, [], `allow-list entries that no longer call graphDbDir( — remove them:\n  ${stale.join('\n  ')}`);
});

test('the guard catches a LevelDB store and ignores one in a comment', () => {
  const bad = stripComments('const s = new GraphKMStore({ dbPath: p, exportDir });');
  const args = argumentList(bad, bad.indexOf('('));
  assert.ok(/\bdbPath\b/.test(args) && !/\bdolt\b/.test(args));
  const commented = stripComments('// new GraphKMStore({ dbPath })\nconst s = new GraphKMStore({ dolt /* not dbPath */ });');
  assert.equal([...commented.matchAll(/new\s+GraphKMStore\s*\(/g)].length, 1);
  assert.ok(!/\bdbPath\b/.test(argumentList(commented, commented.indexOf('('))));
});

const LEVELDB_IMPORT = /(?:\bfrom\s*|\brequire\s*\(\s*|\bimport\s*\(\s*)(['"`])(?:level|classic-level|levelgraph|leveldown|levelup)(?:\/[^'"`]*)?\1/;
const LEVELDB_PATH = /(['"`])(?:[^'"`\s]*[/\\])?leveldb(?:[/\\][^'"`\s]*)?\1/;
const listedIn = (map) => (f) => [...map.keys()].some((a) => (a.endsWith('/') ? f.startsWith(a) : f === a));

test('no LevelDB package is imported outside the migration script', () => {
  const ok = listedIn(LEVELDB_IMPORT_ALLOWED);
  const offenders = [...code].filter(([f, text]) => LEVELDB_IMPORT.test(text) && !ok(f)).map(([f]) => f);
  assert.deepEqual(offenders, [], `these files import a LevelDB package:\n  ${offenders.join('\n  ')}`);
});

test('no leveldb path segment is spelled outside the allow-list', () => {
  const ok = listedIn(LEVELDB_PATH_ALLOWED);
  const offenders = [];
  for (const [f, text] of code) {
    if (ok(f)) continue;
    const m = text.match(LEVELDB_PATH);
    if (m) offenders.push(`${f}:${text.slice(0, m.index).split('\n').length} ${m[0]}`);
  }
  assert.deepEqual(offenders, [], `these files build a path into a LevelDB directory:\n  ${offenders.join('\n  ')}`);
});

test('every LevelDB import and path allow-list entry is still in use', () => {
  const stale = [];
  for (const [map, re] of [[LEVELDB_IMPORT_ALLOWED, LEVELDB_IMPORT], [LEVELDB_PATH_ALLOWED, LEVELDB_PATH]]) {
    for (const a of map.keys()) {
      if (![...code].some(([f, text]) => (a.endsWith('/') ? f.startsWith(a) : f === a) && re.test(text))) stale.push(a);
    }
  }
  assert.deepEqual(stale, [], `allow-list entries that no longer match — remove them:\n  ${stale.join('\n  ')}`);
});

test('the LevelDB import and path patterns match what they should and nothing else', () => {
  for (const hit of ["import { Level } from 'level';", "const { ClassicLevel } = require('classic-level')",
    "await import(\"classic-level\")", "path.join(dir, 'leveldb')", "'.data/knowledge-graph/leveldb'"]) {
    assert.ok(LEVELDB_IMPORT.test(hit) || LEVELDB_PATH.test(hit), `should match: ${hit}`);
  }
  for (const miss of ["import x from 'levels'", "log('leveldb copy skipped')", "'leveldb_lock_check'",
    "from './level.mjs'", "'kb-ab-leveldb-amplification'", "`${n} ${/leveldb/i.test(a)}`"]) {
    assert.ok(!LEVELDB_IMPORT.test(miss) && !LEVELDB_PATH.test(miss), `should not match: ${miss}`);
  }
});
