// scripts/align/extract.mjs (A5): the standalone package — each verify failure on a
// fixture, and the real manifest (closed, deterministic). Stays in coding.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { diffTarget, diffTrees, extract, ExtractError, loadTarget, select, targetSkill, targetTree, verify, writeTarget } from '../../scripts/align/extract.mjs';

const tmpdir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'align-extract-'));

/** A fake coding repo: { 'rel/path': content }. */
function repo(files) {
  const dir = tmpdir();
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
  return dir;
}

const BASE = {
  'bin/align': "#!/usr/bin/env node\nconst { main } = await import(new URL('../lib/a.mjs', import.meta.url));\n",
  'lib/a.mjs': "import { b } from './b.mjs';\nimport fs from 'node:fs';\nexport const main = () => b;\n",
  'lib/b.mjs': 'export const b = 1;\n',
  'tests/a.test.mjs': "import { main } from '../lib/a.mjs';\n",
};
const manifest = (over = {}) => ({
  roots: ['bin/align'], files: ['bin/align', 'lib/a.mjs', 'lib/b.mjs'], tests: ['tests/a.test.mjs'], copy: [],
  computed: [{ file: 'bin/align', sites: 1, targets: ['lib/a.mjs'] }], overlay: null, ...over,
});

function run(files, m) {
  const src = repo(files);
  const out = path.join(tmpdir(), 'pkg');
  fs.mkdirSync(out);
  select(m, out, { repo: src });
  return () => verify(m, out);
}

describe('verify', () => {
  test('a closed tree passes', () => {
    assert.ok(run(BASE, manifest())().reached.includes('lib/b.mjs'));
  });
  test('an import outside the package, a package import, unreached code, an undeclared computed site', () => {
    const errs = (files, m) => { try { run(files, m)(); return []; } catch (e) { assert.ok(e instanceof ExtractError); return e.errors.join('\n'); } };
    assert.match(errs({ ...BASE, 'lib/b.mjs': "import x from '../../outside.mjs';\n" }, manifest()), /lib\/b\.mjs:1 imports \.\.\/\.\.\/outside\.mjs, which is not in the package/);
    assert.match(errs({ ...BASE, 'lib/b.mjs': "import yaml from 'js-yaml';\n" }, manifest()), /imports the package js-yaml: align has no dependencies/);
    assert.match(errs({ ...BASE, 'lib/c.mjs': '' }, manifest({ files: [...manifest().files, 'lib/c.mjs'] })), /lib\/c\.mjs is in the package but nothing imports it/);
    assert.match(errs(BASE, manifest({ computed: [] })), /bin\/align has 1 site\(s\) the manifest does not account for/);
  });
  test('a listed file missing in coding, and an overlay that would shadow a copied file', () => {
    const src = repo(BASE);
    const out = tmpdir();
    assert.throws(() => select(manifest({ files: ['lib/gone.mjs'] }), out, { repo: src }), /lib\/gone\.mjs: listed in the manifest but not in coding/);
    const overlay = repo({ 'lib/b.mjs': 'shadow' });
    assert.throws(() => select(manifest({ overlay }), tmpdir(), { repo: src }), /overlay lib\/b\.mjs would shadow lib\/b\.mjs/);
  });
});

describe('the real manifest', () => {
  test('extracts closed, with the skill and provenance; two extractions are identical', () => {
    const a = path.join(tmpdir(), 'a');
    const b = path.join(tmpdir(), 'b');
    const { provenance } = extract(a);
    extract(b);
    assert.deepEqual(diffTrees(a, b), []);
    assert.equal(provenance.name, 'align');
    for (const f of ['bin/align', 'skills/align/SKILL.md', 'package.json', 'README.md', 'lib/features/vendor/js-yaml.LICENSE']) assert.ok(provenance.files[f], f);
    assert.ok(!Object.keys(provenance.files).some((f) => f.includes('changesets.test')), 'KB-side tests stay in coding');
    assert.ok(fs.statSync(path.join(a, 'bin/align')).mode & 0o111, 'bin/align stays executable');
    fs.appendFileSync(path.join(b, 'lib/align/quotes.mjs'), '// edited\n');
    fs.writeFileSync(path.join(b, 'stray.txt'), '');
    assert.deepEqual(diffTrees(a, b), ['changed: lib/align/quotes.mjs', 'stray: stray.txt']);
  });
});

describe('targets (rapid-toolkit)', () => {
  test('the skill gets the target frontmatter and the package version; the body is kept', () => {
    const out = targetSkill('---\nname: align\ndescription: d\n---\n\n# /align\nbody\n', { frontmatter: { metadata: { tags: ['x'] } } }, '0.2.0');
    assert.match(out, /^---\nname: align\nversion: 0\.2\.0\ndescription: d\nmetadata:\n {2}tags:\n {4}- x\n---\n\n# \/align\nbody\n$/);
  });

  test('tree, drift (ignoring the wiki date and the coding commit) and seeding only what is absent', () => {
    const pkg = path.join(tmpdir(), 'align');
    extract(pkg);
    const t = loadTarget('rapid-toolkit');
    const tree = targetTree(t, pkg, { date: '2026-12-14' });
    assert.ok(tree.files['tools/align/bin/align'] && tree.files['.agents/skills/align/SKILL.md'] && tree.files['.wiki/tools/align.md']);
    assert.ok(!Object.keys(tree.files).some((f) => f.startsWith('tools/align/skills/')), 'the skill is not duplicated in the package');
    const co = tmpdir();
    fs.mkdirSync(path.join(co, 'plugins/source-alignment'), { recursive: true });
    fs.writeFileSync(path.join(co, 'plugins/source-alignment/plugin.json'), '{"version":"1.0.7"}');
    fs.mkdirSync(path.join(co, 'tools/align/old'), { recursive: true });
    fs.writeFileSync(path.join(co, 'tools/align/old/stale.mjs'), '');
    assert.ok(diffTarget(t, tree, co).includes('stray: tools/align/old/stale.mjs'));
    const seeded = writeTarget(t, tree, co);
    assert.deepEqual(seeded, ['plugins/source-alignment/skills/align', 'plugins/source-alignment/tools/align']);
    assert.equal(fs.readFileSync(path.join(co, 'plugins/source-alignment/plugin.json'), 'utf8'), '{"version":"1.0.7"}'); // owned there
    assert.ok(!fs.existsSync(path.join(co, 'tools/align/old/stale.mjs')));
    assert.deepEqual(diffTarget(t, targetTree(t, pkg, { date: '2027-01-01' }), co), []); // only the date differs
    fs.appendFileSync(path.join(co, '.agents/skills/align/SKILL.md'), 'edit\n');
    assert.deepEqual(diffTarget(t, tree, co), ['changed: .agents/skills/align/SKILL.md']);
  });
});
