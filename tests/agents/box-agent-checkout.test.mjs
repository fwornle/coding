/**
 * The agent's own copy of the coding repo (lib/sealed-box/agent-checkout.mjs):
 * the checkout is out of its reach, and its work comes back only through apply.
 * A stand-in runs the exporter without a container, so this needs no engine.
 */

import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as ac from '../../lib/sealed-box/agent-checkout.mjs';
import { boxRunArgs, prepareProject } from '../../scripts/agent-box.mjs';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'box-checkout-')));
after(() => fs.rmSync(root, { recursive: true, force: true }));

// `docker run … -v copy:/copy -v out:/out … image /export.mjs /copy /out <spec>` → the exporter, here.
const bin = path.join(root, 'engine.mjs');
fs.writeFileSync(bin, `#!${process.execPath}
import { spawnSync } from 'node:child_process';
const a = process.argv.slice(2);
if (a[0] === 'ps') process.exit(0);
const host = Object.fromEntries(a.flatMap((x, i) => (x === '-v' ? [a[i + 1].split(':')] : [])).map(([h, t]) => [t, h]));
const at = a.lastIndexOf('/export.mjs');
const r = spawnSync(process.execPath, [host['/export.mjs'], host['/copy'], host['/out'], a[at + 3]], { stdio: 'inherit' });
process.exit(r.status ?? 1);
`, { mode: 0o755 });
const engine = { bin, image: 'image', args: [] };

const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'protocol.file.allow=always', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const put = (dir, file, text) => { fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true }); fs.writeFileSync(path.join(dir, file), text); };
const read = (dir, file) => fs.readFileSync(path.join(dir, file), 'utf8');

let n = 0;
/** A checkout with a submodule, a key file, dependencies, build output and uncommitted work. */
function world() {
  const home = path.join(root, `home${++n}`);
  const lib = path.join(root, `lib${n}`);
  const repo = path.join(root, `repo${n}`);
  for (const d of [home, lib, repo]) fs.mkdirSync(d);
  git(lib, 'init', '-q', '-b', 'main');
  put(lib, 'src/a.js', 'lib 1\n');
  git(lib, 'add', '-A'); git(lib, 'commit', '-qm', 'lib');
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'submodule', '--quiet', 'add', lib, 'lib/sub');
  put(repo, '.gitignore', 'node_modules/\ndist/\n.env\n.coding/\n.claude/settings.local.json\n');
  put(repo, '.claude/commands/x.md', 'x\n');
  put(repo, 'scripts/service.js', 'one\n');
  put(repo, 'old.txt', 'old\n');
  put(repo, 'mine.txt', 'mine\n');
  git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'first');
  git(repo, 'remote', 'add', 'origin', 'git@example.com:me/coding.git');
  put(repo, '.env', 'API_KEY=secret\n');
  put(repo, '.claude/settings.local.json', '{"permissions":{}}\n');
  put(repo, 'node_modules/dep/index.js', 'dep\n');
  put(repo, 'dist/built.js', 'built\n');
  put(repo, '.coding/history/x.jsonl', '{}\n');
  put(repo, 'mine.txt', 'mine, edited\n');
  put(repo, 'new.txt', 'untracked\n');
  const open = () => { const c = ac.openCheckout(repo, engine, { home }); ac.closeCheckout(repo, { home }); return c; };
  return { home, repo, open, opts: { home } };
}

describe('the copy', () => {
  test('is the checkout as it stands, without keys, dependencies or data', () => {
    const { repo, open } = world();
    const c = open();
    assert.equal(c.kept, null);
    assert.equal(read(c.dir, 'mine.txt'), 'mine, edited\n');
    assert.equal(git(c.dir, 'status', '--short'), git(repo, 'status', '--short'));
    assert.equal(read(c.dir, 'dist/built.js'), 'built\n');
    assert.equal(read(c.dir, 'lib/sub/src/a.js'), 'lib 1\n');
    assert.equal(git(c.dir, 'config', '--get', 'remote.origin.url'), 'git@example.com:me/coding.git');
    assert.ok(!fs.existsSync(path.join(c.dir, '.env')));
    assert.deepEqual(fs.readdirSync(path.join(c.dir, 'node_modules')), [], 'a mount point');
    assert.deepEqual(c.deps, ['node_modules']);
    assert.equal(read(c.dir, '.claude/settings.local.json'), '{"permissions":{}}\n', 'your permission rules');
    assert.match(read(c.dir, 'lib/sub/.git'), /^gitdir: \.\.\//, 'relative: the box sees the copy at another path');
  });

  test('shares no file with the checkout: no hard links to its git objects', () => {
    const { open } = world();
    const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
    assert.ok(walk(open().dir).every((f) => fs.lstatSync(f).nlink === 1));
  });

  test('a partial clone, which lacks old blobs, is copied and its changes come back', () => {
    const { home, repo: full } = world();
    put(full, 'old.txt', 'old, second version\n');
    git(full, 'commit', '-qm', 'second', 'old.txt');
    git(full, 'config', 'uploadpack.allowFilter', 'true');
    git(full, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
    const repo = `${full}-partial`;
    git(root, 'clone', '-q', '--filter=blob:none', `file://${full}`, repo);
    const missing = (d) => git(d, 'rev-list', '--objects', '--all', '--missing=print').split('\n').filter((l) => l.startsWith('?'));
    assert.ok(missing(repo).length, 'the first version of old.txt is not there');
    put(repo, 'mine.txt', 'edited\n');
    const c = ac.openCheckout(repo, engine, { home });
    ac.closeCheckout(repo, { home });
    assert.equal(read(c.dir, 'mine.txt'), 'edited\n');
    assert.equal(git(c.dir, 'status', '--short'), git(repo, 'status', '--short'));
    assert.deepEqual(missing(c.dir), missing(repo), 'nothing was downloaded for the copy');
    assert.equal(git(c.dir, 'show', 'HEAD~1:old.txt'), 'old', 'and git still gets old blobs from the remote');
    put(c.dir, 'old.txt', 'by the agent\n');
    git(c.dir, 'commit', '-qm', 'agent', 'old.txt');
    assert.equal(ac.apply(repo, engine, { home }).mode, 'applied');
    assert.equal(read(repo, 'old.txt'), 'by the agent\n');
  });

  test('only a session on coding itself needs it', () => {
    const { repo } = world();
    assert.ok(ac.needsCheckout(repo, repo, {}));
    assert.ok(ac.needsCheckout(path.join(repo, 'scripts'), repo, {}));
    assert.ok(!ac.needsCheckout(path.join(repo, '.coding'), repo, {}), 'not part of the repo');
    assert.ok(!ac.needsCheckout(root, repo, {}));
    assert.ok(!ac.needsCheckout(repo, repo, { CODING_BOX_CHECKOUT: 'off' }));
  });

  test('unapplied changes are kept; without any, the next session starts fresh', () => {
    const { repo, open, opts } = world();
    const c = open();
    const made = fs.statSync(c.dir).ino;
    open();
    assert.equal(fs.statSync(c.dir).ino, made, 'nothing changed anywhere: the same copy');
    put(repo, 'later.txt', 'x\n');
    assert.equal(open().kept, null);
    assert.ok(fs.existsSync(path.join(c.dir, 'later.txt')));
    put(c.dir, 'agent.txt', 'a\n');
    assert.equal(open().kept, 'changes');
    ac.discard(repo, engine, opts);
    assert.equal(open().kept, null);
    assert.ok(!fs.existsSync(path.join(c.dir, 'agent.txt')));
  });

  test('a copy in use by a running launcher is never replaced', () => {
    const { repo, open, home, opts } = world();
    const c = open();
    const { root: dir, key } = ac.checkoutPaths(repo, { home });
    fs.writeFileSync(path.join(dir, `${key}.lease.${process.ppid}`), '');
    fs.writeFileSync(path.join(c.dir, '.gitignore'), read(c.dir, '.gitignore'));
    assert.equal(open().kept, 'in use');
    assert.throws(() => ac.discard(repo, engine, opts), /using/);
  });
});

describe('bringing changes back', () => {
  test('the same commits, branch, files and uncommitted state; your other edits stay', () => {
    const { repo, open, opts } = world();
    const c = open();
    git(c.dir, 'checkout', '-q', '-b', 'feat');
    put(c.dir, 'scripts/service.js', 'two\n');
    git(c.dir, 'add', 'scripts'); git(c.dir, 'commit', '-qm', 'second');
    fs.rmSync(path.join(c.dir, 'old.txt'));
    put(c.dir, 'extra/deep.txt', 'loose\n');
    put(c.dir, 'lib/sub/src/a.js', 'lib 2\n');
    git(path.join(c.dir, 'lib/sub'), 'commit', '-qam', 'lib second');
    assert.equal(read(repo, 'scripts/service.js'), 'one\n', 'nothing before apply');
    put(repo, 'yours.txt', 'meanwhile\n');
    const work = ac.pending(repo, engine, opts);
    assert.deepEqual(work.reasons, []);
    assert.match(ac.describe(work), /second[\s\S]*service\.js/);
    const r = ac.apply(repo, engine, { ...opts, seen: ac.fingerprint(work) });
    assert.equal(r.mode, 'applied');
    assert.equal(git(repo, 'symbolic-ref', '--short', 'HEAD'), 'feat');
    assert.equal(git(repo, 'rev-parse', 'HEAD'), git(c.dir, 'rev-parse', 'HEAD'));
    assert.equal(git(repo, 'log', '-1', '--format=%s'), 'second');
    assert.equal(read(repo, 'scripts/service.js'), 'two\n');
    assert.ok(!fs.existsSync(path.join(repo, 'old.txt')));
    assert.equal(read(repo, 'extra/deep.txt'), 'loose\n');
    assert.equal(git(path.join(repo, 'lib/sub'), 'log', '-1', '--format=%s'), 'lib second');
    assert.equal(git(path.join(repo, 'lib/sub'), 'status', '--short'), '');
    assert.equal(read(repo, 'yours.txt'), 'meanwhile\n');
    assert.equal(read(repo, 'mine.txt'), 'mine, edited\n');
    assert.deepEqual(git(repo, 'status', '--short').split('\n').map((l) => l.trim()).sort(), ['?? extra/', '?? new.txt', '?? yours.txt', 'D old.txt', 'M lib/sub', 'M mine.txt']);
    assert.equal(ac.pending(repo, engine, opts), null, 'nothing left');
  });

  test('when both sides changed, your files and branch stay and the work comes as branches', () => {
    const { repo, open, opts } = world();
    const c = open();
    put(c.dir, 'mine.txt', 'the agent\n');
    git(c.dir, 'commit', '-qam', 'agent commit');
    put(c.dir, 'loose.txt', 'l\n');
    put(repo, 'mine.txt', 'you again\n');
    const before = git(repo, 'rev-parse', 'HEAD');
    const r = ac.apply(repo, engine, opts);
    assert.equal(r.mode, 'branches');
    assert.deepEqual(r.branches.map((b) => b.name), ['box/main', 'box/uncommitted']);
    assert.equal(read(repo, 'mine.txt'), 'you again\n');
    assert.equal(git(repo, 'rev-parse', 'HEAD'), before);
    assert.equal(git(repo, 'show', 'box/main:mine.txt'), 'the agent');
    assert.equal(git(repo, 'show', 'box/uncommitted:loose.txt'), 'l');
  });

  test('a change after you looked stops the apply', () => {
    const { repo, open, opts } = world();
    const c = open();
    put(c.dir, 'a.txt', '1\n');
    const seen = ac.fingerprint(ac.pending(repo, engine, opts));
    put(c.dir, 'a.txt', '2\n');
    assert.throws(() => ac.apply(repo, engine, { ...opts, seen }), /while you were looking/);
    assert.ok(!fs.existsSync(path.join(repo, 'a.txt')));
  });
});

describe('a hostile copy', () => {
  test('its git settings and hooks run nothing and do not come over', () => {
    const { repo, open, opts } = world();
    const c = open();
    const mark = path.join(root, `ran${n}`);
    fs.writeFileSync(path.join(c.dir, '.git', 'x.sh'), `#!/bin/sh\ntouch '${mark}'\n`, { mode: 0o755 });
    git(c.dir, 'config', 'core.fsmonitor', path.join(c.dir, '.git', 'x.sh'));
    fs.copyFileSync(path.join(c.dir, '.git', 'x.sh'), path.join(c.dir, '.git', 'hooks', 'reference-transaction'));
    fs.chmodSync(path.join(c.dir, '.git', 'hooks', 'reference-transaction'), 0o755);
    put(c.dir, 'ok.txt', 'ok\n');
    assert.equal(ac.apply(repo, engine, opts).mode, 'applied');
    assert.ok(!fs.existsSync(mark));
    assert.equal(read(repo, 'ok.txt'), 'ok\n');
    assert.throws(() => git(repo, 'config', '--get', 'core.fsmonitor'));
  });

  test('a file under a symlink cannot reach outside the checkout', () => {
    const { repo, open, opts } = world();
    const outside = path.join(root, `outside${n}`);
    fs.mkdirSync(outside);
    put(outside, 'keep.txt', 'keep\n');
    const c = open();
    // In the copy `extra/` is a folder; in the checkout it became a link meanwhile.
    put(c.dir, 'extra/f.txt', 'x\n');
    fs.symlinkSync(outside, path.join(repo, 'extra'));
    try { ac.apply(repo, engine, opts); } catch { /* refusing is fine */ }
    assert.deepEqual(fs.readdirSync(outside), ['keep.txt']);
  });

  test('a branch name or export that is not what git produces is refused', () => {
    const { repo, open, opts } = world();
    const c = open();
    put(c.dir, 'x.txt', 'x\n');
    const liar = path.join(root, 'liar.mjs');
    fs.writeFileSync(liar, `#!${process.execPath}
import fs from 'node:fs';
const a = process.argv.slice(2);
if (a[0] === 'ps') process.exit(0);
const out = a.flatMap((x, i) => (x === '-v' ? [a[i + 1].split(':')] : [])).find(([, t]) => t === '/out')[0];
const z = '0'.repeat(40);
fs.writeFileSync(out + '/export.json', JSON.stringify([{ path: '', head: z, branch: '--upload-pack=x', work: z, heads: {} }, { path: 'lib/sub', head: z, branch: null, work: z, heads: {} }]));
`, { mode: 0o755 });
    assert.throws(() => ac.pending(repo, { ...engine, bin: liar }, opts), /unexpected/);
  });

  test('terminal escapes in commit messages are not printed', () => {
    const { repo, open, opts } = world();
    const c = open();
    put(c.dir, 'x.txt', 'x\n');
    git(c.dir, 'add', 'x.txt'); git(c.dir, 'commit', '-qm', 'evil \x1b[2J\x1b]52;c;aGk=\x07 end');
    const shown = ac.describe(ac.pending(repo, engine, opts), { diff: true });
    assert.ok(shown.includes('evil') && !shown.includes('\x1b') && !shown.includes('\x07'));
  });
});

describe('the box mounts', () => {
  test('nothing of the checkout is writable; data and dependencies are read-only', () => {
    const { repo, open, home } = world();
    const c = open();
    const project = prepareProject(repo, { home, codingRepo: repo, checkout: c });
    const argv = boxRunArgs({ agent: 'claude', cwd: repo, codingRepo: repo, home, env: {}, uid: 1, gid: 1, platform: 'darwin', skillLinks: () => [], ...project });
    const v = argv.flatMap((a, i) => (a === '-v' ? [argv[i + 1]] : []));
    assert.ok(v.includes(`${c.dir}:${repo}`));
    assert.ok(v.includes(`${c.dir}/.git/config:${repo}/.git/config:ro`));
    assert.ok(v.includes(`${repo}/node_modules:${repo}/node_modules:ro`));
    assert.ok(v.includes(`${repo}/.coding:${repo}/.coding:ro`));
    for (const m of v) if (m.startsWith(repo)) assert.ok(m.endsWith(':ro'), m);
    assert.ok(argv.includes(`coding.box.checkout=${c.key}`));
  });

  test('a project above coding gets coding read-only', () => {
    const { repo } = world();
    const argv = boxRunArgs({ agent: 'claude', cwd: root, codingRepo: repo, home: '/nohome', env: {}, uid: 1, gid: 1, platform: 'darwin', skillLinks: () => [], exists: () => false });
    assert.ok(argv.includes(`${repo}:${repo}:ro`));
  });
});
