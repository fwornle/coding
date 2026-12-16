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
  return [...coding, ...b].filter(inScope);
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

test('the scan covers coding and semantic-analysis', (t) => {
  assert.ok(files.some((f) => f.startsWith('scripts/')), 'no coding scripts found');
  const hasSubmodule = files.some((f) => f.startsWith(`${B}/src/`));
  // CI checks out with `submodules: false` — the integrations/* submodules are
  // private (.github/workflows/tests.yml). Locally a missing submodule is a
  // real gap in the scan, so it still fails there.
  if (!hasSubmodule && process.env.CI) return t.skip(`${B} is a private submodule, not checked out in CI`);
  assert.ok(hasSubmodule, `no ${B}/src files found — is the submodule checked out?`);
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
