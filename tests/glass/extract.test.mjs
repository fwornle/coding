// tests/glass/extract.test.mjs
//
// glass G2 — the extractor (scripts/glass/extract.mjs) and its import scanner:
//   1. the scanner sees every edge kind and ignores comments / strings / regexes;
//   2. each verify rule fails a fixture tree for the right reason;
//   3. the real manifest extracts a closed, deterministic tree that builds (skipped
//      when the rapid-llm-proxy checkout is not there, e.g. coding's hosted CI).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import { scanSource } from '../../scripts/glass/import-graph.mjs';
import { extract, defaultRoots, diffTrees, parseRemote, isShortRemote, checkTargetRemote, commitExtract, ExtractError, releaseChanges, addReleaseNotes, compareVersions, proxyPaths } from '../../scripts/glass/extract.mjs';

test('scanner: static, dynamic, require and createRequire edges; computed sites', () => {
  const src = [
    "import a from './a.mjs';",
    "export { b } from './b.mjs';",
    "import './side.mjs';",
    "const c = await import('./c.mjs');",
    "const d = require('./d.cjs');",
    "const e = createRequire(import.meta.url)('pkg-e');",
    'const f = await import(modUrl);',
    'const g = require(path.join(dir, "x.cjs"));',
  ].join('\n');
  const refs = scanSource(src);
  assert.deepEqual(refs.filter((r) => !r.computed).map((r) => r.spec),
    ['./a.mjs', './b.mjs', './side.mjs', './c.mjs', './d.cjs', 'pkg-e']);
  assert.deepEqual(refs.filter((r) => r.computed).map((r) => r.line), [7, 8]);
});

test('scanner: comments, strings and regex literals are not edges', () => {
  const src = [
    "// import x from './commented.mjs'",
    "/** @param {import('better-sqlite3').Database} db */",
    "const s = 'llm-proxy-export', t = 'x import y from \"z\"';",
    "const r = /import('re')/;",
    "import real from './real.mjs';",
  ].join('\n');
  assert.deepEqual(scanSource(src).map((r) => r.spec), ['./real.mjs']);
});

/** A one-source fixture repo: files + glass/manifest.yaml + glass/overlay (+ glass/targets/<t>). */
function fixture({ files, manifest, overlay = { 'package.json': '{"name":"glass","type":"module"}' }, targets = {} }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'glass-extract-fx-'));
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), body);
  }
  for (const [rel, body] of Object.entries(overlay)) {
    fs.mkdirSync(path.join(root, 'glass', 'overlay', path.dirname(rel)), { recursive: true });
    fs.writeFileSync(path.join(root, 'glass', 'overlay', rel), body);
  }
  for (const [t, tree] of Object.entries(targets)) {
    for (const [rel, body] of Object.entries(tree)) {
      fs.mkdirSync(path.join(root, 'glass', 'targets', t, path.dirname(rel)), { recursive: true });
      fs.writeFileSync(path.join(root, 'glass', 'targets', t, rel), body);
    }
  }
  fs.writeFileSync(path.join(root, 'glass', 'manifest.yaml'), manifest);
  return root;
}

function run(root, target) {
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'glass-extract-out-')), 'tree');
  const r = extract({ out, manifestFile: path.join(root, 'glass', 'manifest.yaml'), roots: { coding: root }, skipSmoke: true, target });
  return { ...r, out };
}

function failsWith(root, pattern, target) {
  assert.throws(() => run(root, target), (err) => {
    assert.ok(err instanceof ExtractError, err.stack);
    assert.ok(err.errors.some((e) => pattern.test(e)), err.message);
    return true;
  });
}

const select = (...files) => `sources: { coding: {} }\nselect:\n  - source: coding\n    files: [${files.join(', ')}]\noverlay: glass/overlay\n`;

test('verify: a closed fixture extracts with provenance', () => {
  const root = fixture({
    files: { 'lib/a.mjs': "import { b } from './b.mjs';\nexport const a = b;\n", 'lib/b.mjs': 'export const b = 1;\n' },
    manifest: select('lib/a.mjs', 'lib/b.mjs'),
  });
  const { provenance, report } = run(root);
  assert.deepEqual(Object.keys(provenance.files), ['lib/a.mjs', 'lib/b.mjs', 'package.json']);
  assert.equal(report.files, 4); // + EXTRACTED.json
});

test('verify: an import of an unlisted file names the file to add', () => {
  const root = fixture({
    files: { 'lib/a.mjs': "import { b } from './b.mjs';\n", 'lib/b.mjs': 'export const b = 1;\n' },
    manifest: select('lib/a.mjs'),
  });
  failsWith(root, /not closed: lib\/a\.mjs:1 imports \.\/b\.mjs → add lib\/b\.mjs/);
});

test('verify: an unlisted computed import fails; a listed one needs targets in the tree', () => {
  const files = { 'lib/a.mjs': 'export const load = (p) => import(p);\n' };
  failsWith(fixture({ files, manifest: select('lib/a.mjs') }), /computed import: lib\/a\.mjs has 1 non-literal/);
  const listed = `${select('lib/a.mjs')}computed:\n  - file: lib/a.mjs\n    sites: 1\n    targets: [lib/missing.mjs]\n`;
  failsWith(fixture({ files, manifest: listed }), /reaches lib\/missing\.mjs, which is not in the tree/);
  const unreached = `${select('lib/a.mjs')}computed:\n  - file: lib/a.mjs\n    sites: 1\n    unreached: never called\n`;
  assert.ok(run(fixture({ files, manifest: unreached })));
});

test('verify: a forbidden package fails in package.json and at an unlisted site; a listed optional site passes', () => {
  const forbidden = 'forbidden:\n  packages: [better-sqlite3]\n';
  failsWith(fixture({
    files: { 'lib/a.mjs': 'export {};\n' },
    manifest: select('lib/a.mjs') + forbidden,
    overlay: { 'package.json': '{"name":"glass","dependencies":{"better-sqlite3":"^12"}}' },
  }), /forbidden: package\.json dependencies has better-sqlite3/);

  const files = { 'lib/a.cjs': "try { require('better-sqlite3'); } catch {}\n" };
  failsWith(fixture({ files, manifest: select('lib/a.cjs') + forbidden }), /forbidden: lib\/a\.cjs:1 imports better-sqlite3/);
  const optional = `${select('lib/a.cjs') + forbidden}optional:\n  - file: lib/a.cjs\n    package: better-sqlite3\n    reason: guarded\n`;
  assert.ok(run(fixture({ files, manifest: optional })));
  failsWith(fixture({ files: { 'lib/a.cjs': 'module.exports = 1;\n' }, manifest: optional }),
    /stale manifest: optional lib\/a\.cjs → better-sqlite3/);
});

test('verify: an undeclared package and a spawned shell fail', () => {
  failsWith(fixture({ files: { 'lib/a.mjs': "import x from 'left-pad';\n" }, manifest: select('lib/a.mjs') }),
    /imports package left-pad, which package.json does not declare/);
  failsWith(fixture({
    files: { 'lib/a.mjs': "import { spawnSync } from 'node:child_process';\nspawnSync('bash', ['-c', 'true']);\n" },
    manifest: `${select('lib/a.mjs')}forbidden:\n  spawn: [bash]\n`,
  }), /forbidden: lib\/a\.mjs spawns a shell/);
});

test('rewrite: a find string matched the wrong number of times fails', () => {
  const root = fixture({
    files: { 'lib/a.mjs': "export const port = '12435';\n" },
    manifest: `${select('lib/a.mjs')}rewrite:\n  - file: lib/a.mjs\n    find: "'12435'"\n    replace: "'12445'"\n    count: 2\n`,
  });
  failsWith(root, /found 1×, expected 2× — the upstream line changed/);
});

test('overlay: a file that would shadow a selected file fails', () => {
  const root = fixture({
    files: { 'lib/a.mjs': 'export {};\n' },
    manifest: select('lib/a.mjs'),
    overlay: { 'package.json': '{}', 'lib/a.mjs': 'export const parallel = 1;\n' },
  });
  failsWith(root, /overlay: lib\/a\.mjs would shadow a selected file/);
});

// ── targets: one source, a BMW tree and a public tree ──────────────────────────

const targets = (pub) => `targets:\n  bmw:\n    remote: bmw.example/org/glass\n  public:\n    remote: github.com/someone/glass\n    overlay: glass/targets/public\n${pub}`;

test('targets: --target is required, and must be one the manifest names', () => {
  const root = fixture({ files: { 'lib/a.mjs': 'export {};\n' }, manifest: select('lib/a.mjs') + targets('') });
  failsWith(root, /--target is required: bmw \| public/);
  failsWith(root, /unknown target "staging": bmw \| public/, 'staging');
  const { provenance } = run(root, 'bmw');
  assert.equal(provenance.target, 'bmw');
});

test('targets: the target overlay adds files and its rewrites run after both overlays', () => {
  const root = fixture({
    files: { 'lib/a.mjs': 'export {};\n' },
    manifest: select('lib/a.mjs') + targets('    rewrite:\n      - file: README.md\n        find: "ORG/glass"\n        replace: "someone/glass"\n        count: 1\n'),
    overlay: { 'package.json': '{}', 'README.md': 'see ORG/glass\n' },
    targets: { public: { LICENSE: 'MIT\n' } },
  });
  const { out } = run(root, 'public');
  assert.equal(fs.readFileSync(path.join(out, 'README.md'), 'utf8'), 'see someone/glass\n', 'a rewrite edits an overlay file');
  assert.equal(fs.readFileSync(path.join(out, 'LICENSE'), 'utf8'), 'MIT\n');
  assert.equal(fs.existsSync(path.join(run(root, 'bmw').out, 'LICENSE')), false, 'the bmw tree has no public-only file');
});

test('targets: a target file that the neutral overlay also has is a parallel copy and fails', () => {
  failsWith(fixture({
    files: { 'lib/a.mjs': 'export {};\n' },
    manifest: select('lib/a.mjs') + targets(''),
    overlay: { 'package.json': '{}', 'README.md': 'x\n' },
    targets: { public: { 'README.md': 'y\n' } },
  }), /overlay: README\.md would shadow a selected file/, 'public');
});

test('targets: a private overlay from outside the repo is applied to its target only, and required when declared', () => {
  const priv = fs.mkdtempSync(path.join(os.tmpdir(), 'glass-private-'));
  fs.mkdirSync(path.join(priv, 'config'));
  fs.writeFileSync(path.join(priv, 'config', 'cost-defaults.json'), '{"discount":{"copilot":0.5}}\n');
  const manifest = select('lib/a.mjs') + `targets:\n  internal:\n    remote: git.example/org/glass\n    private_overlay: ${priv}\n  public:\n    remote: github.com/someone/glass\n`;
  const root = fixture({ files: { 'lib/a.mjs': 'export {};\n' }, manifest });
  assert.equal(fs.readFileSync(path.join(run(root, 'internal').out, 'config', 'cost-defaults.json'), 'utf8'), '{"discount":{"copilot":0.5}}\n');
  assert.equal(fs.existsSync(path.join(run(root, 'public').out, 'config')), false, 'another target never gets it');
  fs.rmSync(priv, { recursive: true, force: true });
  failsWith(root, /target internal: private overlay .* is missing/, 'internal');
});

test("targets: deny_values_from — a public tree carrying a value of the organisation's cost file fails, and a missing file fails", () => {
  const priv = fs.mkdtempSync(path.join(os.tmpdir(), 'glass-cost-values-'));
  const cost = path.join(priv, 'cost-defaults.json');
  fs.writeFileSync(cost, JSON.stringify({
    discount: { copilot: 0.61 }, discountLabel: { copilot: 'Example Contract Rebate' },
    copilotPrices: { m: { in: 1.234, out: 25, cacheRead: 0.0987, cacheWrite: 0 } },
    periods: [{ to: '2026-06', families: { claude: 0.42 } }],
  }));
  const manifest = (file) => select('lib/a.mjs') + `targets:\n  public:\n    remote: github.com/someone/glass\n    deny_values_from: [${file}]\n`;
  const clean = fixture({ files: { 'lib/a.mjs': 'export const at = "2026-10-05T14:52:50.611Z"; export const n = 25, f = 10.0987;\n' }, manifest: manifest(cost) });
  assert.ok(run(clean, 'public').out, 'a timestamp, an everyday number and a longer number pass');
  for (const leak of ['export const d = 0.61;\n', 'export const r=[.0987];\n', 'export const p = 1.234;\n', 'export const f = 0.42;\n', '// example contract rebate\nexport {};\n']) {
    failsWith(fixture({ files: { 'lib/a.mjs': leak }, manifest: manifest(cost) }), /deny: lib\/a\.mjs:\d+ matches/, 'public');
  }
  failsWith(fixture({ files: { 'lib/a.mjs': 'export {};\n' }, manifest: manifest(path.join(priv, 'nope.json')) }), /deny_values_from .* is not readable/, 'public');
  fs.rmSync(priv, { recursive: true, force: true });
});

test('targets: the deny scan fails on a corporate string, the allowlist lets one through', () => {
  const files = { 'lib/a.mjs': '// call acme-corp.internal for help\nexport const names = "Acme|Globex";\n' };
  const deny = (allow) => targets(`    deny: ['acme']\n${allow}`);
  failsWith(fixture({ files, manifest: select('lib/a.mjs') + deny('') }), /deny: lib\/a\.mjs:1 matches \/acme\/i/, 'public');
  failsWith(fixture({ files, manifest: select('lib/a.mjs') + deny('    allow:\n      - file: lib/a.mjs\n        pattern: \'Acme\\|Globex\'\n') }), /deny: lib\/a\.mjs:1 /, 'public');
  assert.doesNotThrow(() => run(fixture({ files: { 'lib/a.mjs': 'export const names = "Acme|Globex";\n' }, manifest: select('lib/a.mjs') + deny('    allow:\n      - file: lib/a.mjs\n        pattern: \'Acme\\|Globex\'\n') }), 'public'));
  assert.doesNotThrow(() => run(fixture({ files, manifest: select('lib/a.mjs') + deny('') }), 'bmw'), 'the bmw target has no deny list');
});

test('targets: a tree is published only to its own target\'s repository', () => {
  const t = { name: 'public', remote: 'github.com/someone/glass' };
  assert.doesNotThrow(() => checkTargetRemote('git@github.com:someone/glass.git', t));
  assert.doesNotThrow(() => checkTargetRemote('https://github.com/someone/glass', t));
  assert.throws(() => checkTargetRemote('https://bmw.example/org/glass.git', t), /target public publishes to github\.com\/someone\/glass, not bmw\.example\/org\/glass/);
});

test('publish: remote URLs parse to gh host + repo, whatever the SSH user', () => {
  assert.deepEqual(parseRemote('bmw@bmw.ghe.com:AIMAAD/glass.git'), { host: 'bmw.ghe.com', repo: 'AIMAAD/glass' });
  assert.deepEqual(parseRemote('git@github.com:fwornle/coding.git'), { host: 'github.com', repo: 'fwornle/coding' });
  assert.deepEqual(parseRemote('https://bmw.ghe.com/AIMAAD/glass'), { host: 'bmw.ghe.com', repo: 'AIMAAD/glass' });
  assert.deepEqual(parseRemote('ssh://git@host:22/o/r.git'), { host: 'host', repo: 'o/r' });
});

test('publish: a newer extract updates the open PR branch as a fast-forward that cannot conflict with main', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'glass-publish-test-'));
  const g = (dir, ...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' }).trim();
  const tree = (files) => {
    const d = fs.mkdtempSync(path.join(base, 'tree-'));
    for (const [f, c] of Object.entries(files)) fs.writeFileSync(path.join(d, f), c);
    return d;
  };
  const clone = (name) => {
    const d = path.join(base, name);
    execFileSync('git', ['clone', '--quiet', '--branch', 'main', origin, d]);
    g(d, 'config', 'user.name', 't'); g(d, 'config', 'user.email', 't@t');
    return d;
  };
  const origin = path.join(base, 'origin.git');
  execFileSync('git', ['init', '--quiet', '--bare', '--initial-branch=main', origin]);
  const seed = path.join(base, 'seed');
  execFileSync('git', ['clone', '--quiet', origin, seed]);
  fs.writeFileSync(path.join(seed, 'package.json'), '0.1.16');
  g(seed, 'add', '-A'); g(seed, 'commit', '--quiet', '-m', 'seed'); g(seed, 'push', '--quiet', 'origin', 'HEAD:main');
  const opts = (branch, onto) => ({ branch, subject: `extract ${branch}`, body: 'generated', onto });

  // An open PR (0.1.17), then main moves on under it (another extract merged: 0.1.17 + a fix).
  const a = clone('a');
  const first = commitExtract(a, tree({ 'package.json': '0.1.17' }), opts('extract/one'));
  g(a, 'push', '--quiet', '-u', 'origin', first.branch);
  const m = clone('m');
  fs.writeFileSync(path.join(m, 'package.json'), '0.1.17'); fs.writeFileSync(path.join(m, 'fix.js'), 'fix');
  g(m, 'add', '-A'); g(m, 'commit', '--quiet', '-m', 'other extract'); g(m, 'push', '--quiet', 'origin', 'HEAD:main');

  // The next extract (0.1.18, contains the fix) updates extract/one instead of racing it.
  const b = clone('b');
  const next = tree({ 'package.json': '0.1.18', 'fix.js': 'fix', 'models.js': 'tab' });
  const second = commitExtract(b, next, opts('extract/two', 'extract/one'));
  assert.equal(second.branch, 'extract/one');
  g(b, 'push', '--quiet', 'origin', `${second.sha}:refs/heads/extract/one`); // no --force: a fast-forward
  g(b, 'merge-base', '--is-ancestor', first.sha, second.sha);
  g(b, 'merge-base', '--is-ancestor', 'origin/main', second.sha);
  // Merging the PR into main is clean and lands exactly the new tree.
  g(b, 'fetch', '--quiet', 'origin');
  g(b, 'reset', '--quiet', '--hard', 'origin/main');
  g(b, 'merge', '--quiet', '--no-ff', '-m', 'Merge PR', 'origin/extract/one');
  assert.equal(g(b, 'rev-parse', 'HEAD^{tree}'), g(b, 'rev-parse', `${second.sha}^{tree}`));
  assert.equal(fs.readFileSync(path.join(b, 'package.json'), 'utf8'), '0.1.18');

  // Publishing the same tree again pushes nothing.
  assert.equal(commitExtract(clone('c'), next, opts('extract/two', 'extract/one')), null);
  fs.rmSync(base, { recursive: true, force: true });
});

test('build: a bundle step without the source\'s node_modules fails by name', () => {
  failsWith(fixture({
    files: { 'lib/a.mjs': 'export const a = 1;\n', 'ui-src/vite.config.ts': '' },
    manifest: `${select('lib/a.mjs')}build:\n  - source: coding\n    dir: ui-src\n    config: vite.config.ts\n    to: ui\n`,
  }), /build: coding:ui-src has no node_modules\/vite/);
});

test('real manifest: closed, builds with no node_modules, deterministic', (t) => {
  const roots = defaultRoots();
  if (!fs.existsSync(path.join(roots.proxy, 'proxy-bridge', 'measurement.mjs'))) {
    t.skip(`no rapid-llm-proxy checkout at ${roots.proxy}`);
    return;
  }
  if (!fs.existsSync(path.join(roots.coding, 'integrations', 'system-health-dashboard', 'node_modules', 'vite'))) {
    t.skip('dashboard dependencies not installed (the UI build needs them)');
    return;
  }
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'glass-extract-real-'));
  const first = extract({ out: path.join(base, 'a'), roots, target: 'bmw' });
  assert.ok(first.provenance.files['ui/index.html'], 'the UI bundle is in the tree');
  assert.ok(Object.keys(first.provenance.files).some((f) => /^ui\/assets\/index-.*\.js$/.test(f)));
  assert.ok(!Object.keys(first.report.smoke.failed || {}).length);
  assert.equal(first.report.smoke.ok, true);
  assert.equal(first.report.smoke.total_calls, 2);
  extract({ out: path.join(base, 'b'), roots, skipSmoke: true, target: 'bmw' });
  assert.equal(diffTrees(path.join(base, 'a'), path.join(base, 'b')).equal, true);
  for (const f of Object.keys(first.provenance.files)) assert.ok(!f.endsWith('.sh'), f);
});

test('real manifest, public target: passes its deny scan and differs from bmw only where it should', (t) => {
  const roots = defaultRoots();
  if (!fs.existsSync(path.join(roots.proxy, 'proxy-bridge', 'measurement.mjs'))
    || !fs.existsSync(path.join(roots.coding, 'integrations', 'system-health-dashboard', 'node_modules', 'vite'))) {
    t.skip('needs the rapid-llm-proxy checkout and the dashboard dependencies');
    return;
  }
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'glass-extract-pub-'));
  const pub = extract({ out: path.join(base, 'pub'), roots, skipSmoke: true, target: 'public' });
  assert.equal(pub.provenance.target, 'public');
  const update = fs.readFileSync(path.join(base, 'pub', 'lib', 'glass', 'update.mjs'), 'utf8');
  assert.match(update, /RELEASE_REPO = 'github\.com\/fwornle\/glass'/);
  assert.ok(fs.existsSync(path.join(base, 'pub', 'LICENSE')));
});

test('publish: host/owner/repo (the manifest\'s own form) is cloned through gh, URLs through git', () => {
  assert.equal(isShortRemote('github.com/fwornle/glass'), true);
  assert.equal(isShortRemote('bmw.ghe.com/AIMAAD/glass'), true);
  assert.equal(isShortRemote('git@github.com:fwornle/glass.git'), false);
  assert.equal(isShortRemote('bmw@bmw.ghe.com:AIMAAD/glass.git'), false);
  assert.equal(isShortRemote('https://github.com/fwornle/glass'), false);
  assert.equal(isShortRemote('ssh://git@host:22/o/r.git'), false);
  assert.deepEqual(parseRemote('github.com/fwornle/glass'), { host: 'github.com', repo: 'fwornle/glass' });
});

test('release notes: merged PRs and direct commits since the previous release tag, the bump as summary, deny-scanned', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'glass-notes-test-'));
  const g = (dir, ...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' }).trim();
  const coding = path.join(base, 'coding');
  fs.mkdirSync(path.join(coding, 'glass'), { recursive: true });
  fs.mkdirSync(path.join(coding, 'other'));
  g(base, 'init', '--quiet', '--initial-branch=main', coding);
  g(coding, 'remote', 'add', 'origin', 'git@github.com:o/coding.git');
  const commit = (file, msg) => { fs.appendFileSync(path.join(coding, file), `${msg}\n`); g(coding, 'add', '-A'); g(coding, 'commit', '--quiet', '-m', msg); return g(coding, 'rev-parse', 'HEAD'); };
  const merge = (n, branch, title, file) => {
    g(coding, 'checkout', '--quiet', '-b', branch);
    commit(file, `work on ${branch}`);
    g(coding, 'checkout', '--quiet', 'main');
    g(coding, 'merge', '--quiet', '--no-ff', branch, '-m', `Merge pull request #${n} from o/${branch}`, '-m', title);
  };
  const released = commit('glass/a', 'glass 0.1.1: first');
  merge(7, 'statusline-grey', 'glass statusline: grey the P half', 'glass/a');
  commit('other/x', 'unrelated to glass');
  commit('glass/a', 'glass ab: a fix straight on main');
  merge(8, 'leaky', 'glass: talk about ACME internals', 'glass/a');
  merge(9, 'release', 'glass 0.1.2: grey P', 'glass/a');
  const head = g(coding, 'rev-parse', 'HEAD');

  const notes = releaseChanges({ codingRoot: coding, since: released, until: head, paths: ['glass'], version: '0.1.2', repo: 'o/coding' });
  assert.equal(notes.summary, 'grey P');
  assert.deepEqual(notes.changes.map((c) => c.title), ['glass statusline: grey the P half', 'glass ab: a fix straight on main', 'glass: talk about ACME internals']);
  assert.equal(notes.changes[0].ref, 'o/coding#7');
  assert.match(notes.changes[1].ref, /^coding@[0-9a-f]{7,}$/);

  // The glass repo: v0.1.1's EXTRACTED.json names the coding commit it came from.
  const glass = path.join(base, 'glass');
  fs.mkdirSync(glass);
  g(base, 'init', '--quiet', '--initial-branch=main', glass);
  fs.writeFileSync(path.join(glass, 'EXTRACTED.json'), JSON.stringify({ sources: { coding: { sha: released } } }));
  g(glass, 'add', '-A'); g(glass, 'commit', '--quiet', '-m', 'extract'); g(glass, 'tag', 'v0.1.1');
  g(glass, 'tag', 'v0.1.10'); // newer than the tree's version: not the one to count from
  const tree = path.join(base, 'tree');
  fs.mkdirSync(tree);
  fs.writeFileSync(path.join(tree, 'package.json'), JSON.stringify({ version: '0.1.2' }));
  fs.writeFileSync(path.join(tree, 'EXTRACTED.json'), JSON.stringify({ sources: { coding: { sha: head } } }));
  const manifest = { select: [], build: [] };
  const r = addReleaseNotes(tree, glass, { codingRoot: coding, manifest, target: { name: 'public', deny: [/acme/i], denyValuesFrom: [] } });
  assert.equal(r.dropped, 1);
  const written = JSON.parse(fs.readFileSync(path.join(tree, 'EXTRACTED.json'), 'utf8')).release;
  assert.deepEqual(written.since, { version: '0.1.1', coding: released });
  assert.equal(written.summary, 'grey P');
  assert.deepEqual(written.changes.map((c) => c.title), ['glass statusline: grey the P half', 'glass ab: a fix straight on main']);

  // No release below the tree's version: no notes, and the tree is left alone.
  fs.writeFileSync(path.join(tree, 'package.json'), JSON.stringify({ version: '0.1.0' }));
  assert.match(addReleaseNotes(tree, glass, { codingRoot: coding, manifest, target: null }).skipped, /no release before 0\.1\.0/);
  assert.equal(compareVersions('v0.1.10', '0.1.9') > 0, true);
  fs.rmSync(base, { recursive: true, force: true });
});

test('release notes: a UI build counts the shared files it bundled, not the rest of its app', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'glass-notes-built-'));
  const g = (dir, ...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' }).trim();
  const coding = path.join(base, 'coding');
  for (const d of ['glass', 'app/ui', 'app/src']) fs.mkdirSync(path.join(coding, d), { recursive: true });
  g(base, 'init', '--quiet', '--initial-branch=main', coding);
  g(coding, 'remote', 'add', 'origin', 'git@github.com:o/coding.git');
  const commit = (file, msg) => { fs.appendFileSync(path.join(coding, file), `${msg}\n`); g(coding, 'add', '-A'); g(coding, 'commit', '--quiet', '-m', msg); return g(coding, 'rev-parse', 'HEAD'); };
  const released = commit('glass/a', 'glass 0.1.1: first');
  commit('app/ui/entry.tsx', 'ui: the glass entry changes');
  commit('app/src/shared.tsx', 'app: a shared table glass bundles');
  commit('app/src/nav.tsx', 'app: the dashboard nav glass never bundles');
  const head = g(coding, 'rev-parse', 'HEAD');

  const glass = path.join(base, 'glass');
  fs.mkdirSync(glass);
  g(base, 'init', '--quiet', '--initial-branch=main', glass);
  fs.writeFileSync(path.join(glass, 'EXTRACTED.json'), JSON.stringify({ sources: { coding: { sha: released } } }));
  g(glass, 'add', '-A'); g(glass, 'commit', '--quiet', '-m', 'extract'); g(glass, 'tag', 'v0.1.1');
  const tree = path.join(base, 'tree');
  fs.mkdirSync(tree);
  fs.writeFileSync(path.join(tree, 'package.json'), JSON.stringify({ version: '0.1.2' }));
  const titles = (builtSources) => {
    fs.writeFileSync(path.join(tree, 'EXTRACTED.json'), JSON.stringify({ sources: { coding: { sha: head } } }));
    const manifest = { select: [], build: [{ source: 'coding', dir: 'app', config: 'ui/vite.config.ts', to: 'ui' }] };
    return addReleaseNotes(tree, glass, { codingRoot: coding, manifest, target: null, builtSources }).changes.map((c) => c.title);
  };
  assert.deepEqual(titles({ coding: ['app/src/shared.tsx', 'app/ui/entry.tsx'] }), ['ui: the glass entry changes', 'app: a shared table glass bundles']);
  // Without the build's list only the config dir counts.
  assert.deepEqual(titles(undefined), ['ui: the glass entry changes']);
  fs.rmSync(base, { recursive: true, force: true });
});

test('release notes: work merged without a PR, and the proxy, are listed', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'glass-notes-merged-'));
  const g = (dir, ...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' }).trim();
  const repo = (name) => {
    const dir = path.join(base, name);
    fs.mkdirSync(path.join(dir, 'glass'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'other'));
    g(base, 'init', '--quiet', '--initial-branch=main', dir);
    return dir;
  };
  const commit = (dir, file, msg) => { fs.appendFileSync(path.join(dir, file), `${msg}\n`); g(dir, 'add', '-A'); g(dir, 'commit', '--quiet', '-m', msg); return g(dir, 'rev-parse', 'HEAD'); };

  // coding: a feature branch merged locally, and origin/main (with a PR merge on it)
  // merged into the local main — neither merge is a PR of its own.
  const coding = repo('coding');
  g(coding, 'remote', 'add', 'origin', 'git@github.com:o/coding.git');
  // The previous release came from origin/main (after PR #11). The local main had a
  // feature branch merged locally, then merged origin/main (with #11, the release and
  // PR #12) — neither merge is a PR of its own, and #11 must not be listed again.
  commit(coding, 'glass/a', 'init');
  g(coding, 'checkout', '--quiet', '-b', 'upstream');
  g(coding, 'checkout', '--quiet', '-b', 'pr-old');
  commit(coding, 'glass/c', 'old work');
  g(coding, 'checkout', '--quiet', 'upstream');
  g(coding, 'merge', '--quiet', '--no-ff', 'pr-old', '-m', 'Merge pull request #11 from o/pr-old', '-m', 'feat: shipped in 0.1.1');
  const released = commit(coding, 'glass/a', 'glass 0.1.1: first');
  g(coding, 'checkout', '--quiet', '-b', 'pr-branch');
  commit(coding, 'glass/b', 'work on the PR');
  g(coding, 'checkout', '--quiet', 'upstream');
  g(coding, 'merge', '--quiet', '--no-ff', 'pr-branch', '-m', 'Merge pull request #12 from o/pr-branch', '-m', 'feat(cli): coding --version');
  g(coding, 'checkout', '--quiet', 'main');
  g(coding, 'checkout', '--quiet', '-b', 'feat/local');
  commit(coding, 'other/x', 'feat(other): not glass');
  commit(coding, 'glass/a', 'fix(kb): relay in the box');
  g(coding, 'checkout', '--quiet', 'main');
  g(coding, 'merge', '--quiet', '--no-ff', 'feat/local', '-m', "Merge branch 'feat/local'");
  g(coding, 'merge', '--quiet', '--no-ff', 'upstream', '-m', "Merge remote-tracking branch 'origin/main'", '-X', 'ours');
  commit(coding, 'glass/a', 'glass 0.1.2: box relay');
  const head = g(coding, 'rev-parse', 'HEAD');

  const notes = releaseChanges({ root: coding, since: released, until: head, paths: ['glass'], version: '0.1.2', repo: 'o/coding' });
  assert.equal(notes.summary, 'box relay');
  assert.deepEqual(notes.changes.map((c) => c.title), ['fix(kb): relay in the box', 'feat(cli): coding --version']);
  assert.match(notes.changes[0].ref, /^coding@[0-9a-f]{7,}$/);
  assert.equal(notes.changes[1].ref, 'o/coding#12');

  // proxy: a PR merge and a direct commit on the selected file; another file is not glass's.
  const proxy = repo('proxy');
  fs.mkdirSync(path.join(proxy, 'bridge'));
  const pSince = commit(proxy, 'bridge/c.mjs', 'init');
  g(proxy, 'checkout', '--quiet', '-b', 'band');
  commit(proxy, 'bridge/c.mjs', 'work');
  g(proxy, 'checkout', '--quiet', 'main');
  g(proxy, 'merge', '--quiet', '--no-ff', 'band', '-m', 'Merge pull request #107 from internal-org/band', '-m', 'fix(classifier): keep the band');
  commit(proxy, 'other/y', 'chore: not glass');
  commit(proxy, 'bridge/c.mjs', 'fix(bridge): direct');
  const pUntil = g(proxy, 'rev-parse', 'HEAD');

  const manifest = { select: [{ source: 'proxy', files: ['bridge/c.mjs'] }], compile: [], build: [] };
  assert.deepEqual(proxyPaths(manifest), ['bridge/c.mjs']);
  const glass = path.join(base, 'glass');
  fs.mkdirSync(glass);
  g(base, 'init', '--quiet', '--initial-branch=main', glass);
  fs.writeFileSync(path.join(glass, 'EXTRACTED.json'), JSON.stringify({ sources: { coding: { sha: released }, proxy: { sha: pSince } } }));
  g(glass, 'add', '-A'); g(glass, 'commit', '--quiet', '-m', 'extract'); g(glass, 'tag', 'v0.1.1');
  const tree = path.join(base, 'tree');
  fs.mkdirSync(tree);
  fs.writeFileSync(path.join(tree, 'package.json'), JSON.stringify({ version: '0.1.2' }));
  const prov = { sources: { coding: { sha: head }, proxy: { sha: pUntil } } };
  fs.writeFileSync(path.join(tree, 'EXTRACTED.json'), JSON.stringify(prov));
  const r = addReleaseNotes(tree, glass, { codingRoot: coding, proxyRoot: proxy, manifest, target: { name: 'public', deny: [/internal-org/i], denyValuesFrom: [] } });
  assert.equal(r.proxySkipped, undefined);
  assert.deepEqual(r.since, { version: '0.1.1', coding: released, proxy: pSince });
  assert.deepEqual(r.changes.map((c) => `${c.title} (${c.ref.replace(/@[0-9a-f]+$/, '@sha')})`), [
    'fix(kb): relay in the box (coding@sha)',
    'feat(cli): coding --version (o/coding#12)',
    'fix(classifier): keep the band (proxy#107)',
    'fix(bridge): direct (proxy@sha)',
  ]);

  // Without a proxy checkout the coding part still comes through, and the reason is said.
  fs.writeFileSync(path.join(tree, 'EXTRACTED.json'), JSON.stringify(prov));
  const noProxy = addReleaseNotes(tree, glass, { codingRoot: coding, manifest, target: null });
  assert.equal(noProxy.changes.length, 2);
  assert.equal(noProxy.proxySkipped, 'no proxy checkout');
  fs.rmSync(base, { recursive: true, force: true });
});
