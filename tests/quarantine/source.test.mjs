/**
 * No source names a quarantined path. A decoy notices a read; it cannot notice a
 * program that only checks whether the path exists and then takes another branch.
 *
 * Runner: node --test tests/quarantine/source.test.mjs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { CATALOGUE } from '../../lib/quarantine/index.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

// file → why it may name one
const ALLOWED = new Map([
  ['lib/quarantine/index.mjs', 'the catalogue'],
  ['lib/experiments/experiment-restore.mjs', 'removes these folders from an experiment\'s own copy of the repo'],
  ['scripts/migrate-data-home.mjs', 'moved the old data out of the repo; reads it where it still exists'],
  ['integrations/semantic-analysis/src/agents/content-validation-agent.ts', 'a phrase it filters out of generated text'],
  ['lib/install/update.mjs', 'does not carry that folder into the next release'],
  ['scripts/migrate-cold-store-to-dolt.mjs', 'reads that path out of git history, not from disk'],
  ['scripts/hooks/pre-commit-okb-guard.sh', 'refuses commits of these paths'],
  ['scripts/verify-insight-claims.mjs', 'the consolidator takes its project root from this path and opens nothing'],
  ['scripts/consolidate-observations.js', 'same'],
  ['lib/kb-gaps/verify.mjs', 'same'],
  ['src/live-logging/ObservationConsolidator.js', 'same: the default of that argument'],
  ['src/live-logging/ObservationWriter.js', 'same: the default of that argument'],
  ['lib/lsl/adapters/opencode-sqlite.mjs', 'same: passed on to ObservationWriter'],
]);

const esc = (s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
/** `.data/exports` as a literal, or as the arguments of path.join. */
const patternOf = (e) => new RegExp(`${e.path.split('/').map((s) => s.split('*').map(esc).join('[^\'"`/]*')).join('(?:/|[\'"`]\\s*,\\s*[\'"`])')}(?![\\w.-])`);

const noComments = (src, file) => (/\.(sh|ya?ml)$|^bin\//.test(file)
  ? src.replace(/^\s*#.*$/gm, '')
  : src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, ''));

function sources() {
  const ls = (dir, prefix) => {
    if (!fs.existsSync(path.join(REPO, dir, '.git')) && dir) return [];
    return execFileSync('git', ['ls-files', '-z'], { cwd: path.join(REPO, dir), encoding: 'utf8', maxBuffer: 1 << 26 }).split('\0').filter(Boolean).map((f) => prefix + f);
  };
  return [...ls('', ''), ...ls('integrations/semantic-analysis', 'integrations/semantic-analysis/'), ...ls('integrations/constraint-monitor', 'integrations/constraint-monitor/')]
    .filter((f) => /\.([cm]?[jt]sx?|sh|py)$|^bin\/|^docker\/.*\.ya?ml$/.test(f))
    .filter((f) => !/(^|\/)(tests?|__tests__|fixtures|dist|node_modules|docs|\.planning|\.spec-workflow|glass)\/|\.test\.|^lib\/km-core\//.test(f));
}

test('no source names a quarantined path', () => {
  const pats = CATALOGUE.filter((e) => e.base === 'repo').map((e) => [e, patternOf(e)]);
  const hits = [];
  for (const f of sources()) {
    if (ALLOWED.has(f)) continue;
    let src; try { src = noComments(fs.readFileSync(path.join(REPO, f), 'utf8'), f); } catch { continue; }
    for (const [e, re] of pats) if (re.test(src)) hits.push(`${f}: ${e.path}`);
  }
  assert.deepEqual(hits, []);
});

test('the pattern sees both spellings, and not a longer name', () => {
  const re = patternOf({ path: '.data/exports' });
  for (const s of ["'.data/exports/coding.json'", "path.join(r, '.data', 'exports')"]) assert.match(s, re);
  assert.doesNotMatch("'.data/exports-of-today'", re);
});
