// KM roadmap P1, step 6: no writer touches the coding KB outside the curation
// gate. A regex over `putEntity(` cannot tell a gated store from a raw one —
// gated writers call the same methods — so the rule is enforced where a store
// comes into being: every file that OPENS a GraphKMStore and writes to it
// must label its store through lib/kb/curation.mjs (labelledStore /
// migrationStore / createCurationGate).
//
// Exceptions are named here with the reason, not discovered by accident.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const EXEMPT = new Map([
  // The experiment KB (runs, scores, reports) is a separate store with its
  // own writers; curation governs the knowledge graphs, not run records.
  ['lib/experiments/store.mjs', 'experiment KB, not a knowledge graph'],
]);

const WRITE = /\.(putEntity|batch|deleteEntity|addRelation|mergeAttributes|removeRelationByKey)\(/;
const GATED = /lib\/kb\/curation\.mjs/;

function sourceFiles() {
  const out = execFileSync('git', ['ls-files', '-z', '--', '*.js', '*.mjs', '*.cjs', '*.ts'], { cwd: REPO, encoding: 'utf8' });
  return out.split('\0').filter((f) =>
    f &&
    !f.startsWith('lib/km-core/') &&
    !f.startsWith('tests/') &&
    !f.includes('/node_modules/') &&
    !f.includes('/dist/') &&
    !f.includes('__tests__') &&
    !/\.test\.[cm]?[jt]s$/.test(f) &&
    !f.endsWith('.d.ts'));
}

test('every file that opens the KB store and writes to it goes through the curation gate', () => {
  const offenders = [];
  let openers = 0;
  for (const f of sourceFiles()) {
    const text = fs.readFileSync(path.join(REPO, f), 'utf8');
    if (!text.includes('new GraphKMStore(')) continue;
    openers++;
    if (!WRITE.test(text) || EXEMPT.has(f)) continue;
    if (!GATED.test(text)) offenders.push(f);
  }
  assert.ok(openers > 3, `expected to find the KB store openers, found ${openers}`);
  assert.deepEqual(offenders, [], `these files open a GraphKMStore and write to it without lib/kb/curation.mjs:\n  ${offenders.join('\n  ')}`);
});

test('every exemption still exists (a stale entry would hide a new writer of the same name)', () => {
  for (const f of EXEMPT.keys()) assert.ok(fs.existsSync(path.join(REPO, f)), `${f} is exempt but gone`);
});
