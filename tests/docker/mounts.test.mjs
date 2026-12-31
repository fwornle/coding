/**
 * Bind-mount preparation before `docker compose up` (lib/docker/mounts.mjs):
 * missing sources created as the user, nested mountpoints created inside
 * (read-only) parents, root-owned empty :ro sources reclaimed, the image's
 * model cache copied out, and missing build output reported — never a throw.
 */

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import {
  bindsFromConfig, describePrepared, hostPath, looksLikeFile, parentBind, prepareMounts, SEED_MARKER,
} from '../../lib/docker/mounts.mjs';

let root;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'mounts-')); });
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const bind = (source, target, readOnly = false) => ({ type: 'bind', source, target, ...(readOnly ? { read_only: true } : {}) });

/**
 * A fake docker: `compose config` answers `config`; `image inspect` the image
 * id (null = no image); `cp` writes `imageCache` entries into the destination.
 */
function docker({ config, imageId = 'sha256:abc', imageCache = { 'Qdrant_all-MiniLM-L6-v2-onnx': 'model' }, configOk = true } = {}) {
  const calls = [];
  const run = async (cmd, args) => {
    calls.push([cmd, ...args].join(' '));
    if (args[0] === 'compose') {
      return configOk ? { ok: true, stdout: JSON.stringify(config), stderr: '' } : { ok: false, stdout: '', stderr: 'no such file' };
    }
    if (args[0] === 'image') return imageId ? { ok: true, stdout: `${imageId}\n`, stderr: '' } : { ok: false, stdout: '', stderr: 'No such image' };
    if (args[0] === 'cp') {
      const dest = args[2];
      for (const [name, content] of Object.entries(imageCache)) {
        fs.mkdirSync(path.join(dest, name), { recursive: true });
        fs.writeFileSync(path.join(dest, name, 'model.onnx'), content);
      }
      return { ok: true, stdout: '', stderr: '' };
    }
    return { ok: true, stdout: '', stderr: '' };
  };
  return { run, calls };
}

const prepare = (opts) => prepareMounts({ fileArgs: ['-f', 'compose.yml'], codingRepo: root, platform: 'linux', uid: 1000, gid: 1000, ...opts });

describe('helpers', () => {
  test('Git Bash paths become Windows paths on win32 only', () => {
    assert.equal(hostPath('/c/Users/me/Agentic', 'win32'), 'C:\\Users\\me\\Agentic');
    assert.equal(hostPath('C:\\Users\\me', 'win32'), 'C:\\Users\\me');
    assert.equal(hostPath('/c/Users/me', 'linux'), '/c/Users/me');
    assert.equal(hostPath('/mnt/c/x', 'win32'), '/mnt/c/x');
  });

  test('file vs directory for a missing source', () => {
    for (const f of ['server.js', 'embedding-config.json', '.env', 'graphify-reindex.sh']) assert.ok(looksLikeFile(`/r/${f}`), f);
    for (const d of ['.data', '.git', 'dist', '8.4.1', 'fastembed-cache', '.codegraph', 'km-core']) assert.ok(!looksLikeFile(`/r/${d}`), d);
  });

  test('the deepest enclosing bind of the same service is the parent', () => {
    const binds = bindsFromConfig({ services: { s: { volumes: [
      bind('/h/Agentic', '/workspace', true), bind('/h/cg', '/workspace/coding/.codegraph'), bind('/h/x', '/workspacex'),
    ] } } }, 'linux');
    assert.equal(parentBind(binds[1], binds), binds[0]);
    assert.equal(parentBind(binds[0], binds), null);
    assert.equal(parentBind(binds[2], binds), null, 'a sibling with a common prefix is not a parent');
  });
});

describe('prepareMounts', () => {
  test('creates missing directory sources and the mountpoint under a read-only parent', async () => {
    const agentic = path.join(root, 'Agentic');
    const cg = path.join(root, '.data', 'codegraph');
    const { run } = docker({ config: { services: { 'coding-services': { volumes: [
      bind(agentic, '/workspace', true), bind(cg, '/workspace/coding/.codegraph'),
    ] } } } });
    const r = await prepare({ run });
    assert.deepEqual(r.warnings, []);
    assert.ok(fs.statSync(agentic).isDirectory());
    assert.ok(fs.statSync(cg).isDirectory());
    assert.ok(fs.statSync(path.join(agentic, 'coding', '.codegraph')).isDirectory(), 'mountpoint created inside ~/Agentic');
  });

  test('a missing file source is reported, never created (Docker would make it a directory)', async () => {
    const { run } = docker({ config: { services: { s: { volumes: [bind(path.join(root, 'server.js'), '/coding/server.js', true)] } } } });
    const r = await prepare({ run });
    assert.equal(fs.existsSync(path.join(root, 'server.js')), false);
    assert.match(r.warnings.join('\n'), /missing file .*server\.js/);
  });

  test('a file nested in a bind gets an empty file as its mountpoint', async () => {
    const parent = path.join(root, 'ws');
    fs.mkdirSync(parent);
    fs.writeFileSync(path.join(root, 'cfg.json'), '{}');
    const { run } = docker({ config: { services: { s: { volumes: [
      bind(parent, '/w', true), bind(path.join(root, 'cfg.json'), '/w/sub/cfg.json', true),
    ] } } } });
    const r = await prepare({ run });
    assert.deepEqual(r.warnings, []);
    assert.ok(fs.statSync(path.join(parent, 'sub', 'cfg.json')).isFile());
  });

  test('copies the image model cache into an empty read-only cache, once per image', async () => {
    const cache = path.join(root, '.data', 'fastembed-cache');
    fs.mkdirSync(cache, { recursive: true });
    const config = { services: { s: { volumes: [bind(cache, '/coding/local_cache', true)] } } };
    const first = docker({ config });
    const r = await prepare({ run: first.run });
    assert.deepEqual(r.warnings, []);
    assert.equal(fs.readFileSync(path.join(cache, 'Qdrant_all-MiniLM-L6-v2-onnx', 'model.onnx'), 'utf8'), 'model');
    assert.equal(fs.readFileSync(path.join(cache, SEED_MARKER), 'utf8').trim(), 'sha256:abc');
    assert.ok(first.calls.some((c) => c.startsWith('docker rm -f coding-seed-')), 'the helper container is removed');
    assert.deepEqual(fs.readdirSync(path.dirname(cache)).filter((e) => e.startsWith('.seed-')), [], 'staging dir removed');

    const again = docker({ config });
    await prepare({ run: again.run });
    assert.ok(!again.calls.some((c) => c.includes(' create ')), 'same image: no second copy');
  });

  test('a new image adds what the host lacks and keeps what it has', async () => {
    const cache = path.join(root, 'cache');
    fs.mkdirSync(path.join(cache, 'fast-all-MiniLM-L6-v2'), { recursive: true });
    fs.writeFileSync(path.join(cache, 'fast-all-MiniLM-L6-v2', 'model.onnx'), 'old');
    const { run } = docker({ config: { services: { s: { volumes: [bind(cache, '/coding/local_cache', true)] } } },
      imageCache: { 'fast-all-MiniLM-L6-v2': 'image', 'Qdrant_all-MiniLM-L6-v2-onnx': 'new' } });
    const r = await prepare({ run });
    assert.equal(fs.readFileSync(path.join(cache, 'fast-all-MiniLM-L6-v2', 'model.onnx'), 'utf8'), 'old');
    assert.equal(fs.readFileSync(path.join(cache, 'Qdrant_all-MiniLM-L6-v2-onnx', 'model.onnx'), 'utf8'), 'new');
    assert.equal(r.seeded.length, 1);
  });

  test('no image, or an image without the model: a warning that says how to fix it', async () => {
    const cache = path.join(root, 'cache');
    fs.mkdirSync(cache);
    const config = { services: { s: { volumes: [bind(cache, '/coding/local_cache', true)] } } };
    const none = await prepare({ run: docker({ config, imageId: null }).run });
    assert.match(none.warnings.join('\n'), /no docker-coding-services:latest image .*coding-compose build/);
    const empty = await prepare({ run: docker({ config, imageCache: {} }).run });
    assert.match(empty.warnings.join('\n'), /neither .* nor the .* image has it/);
    assert.equal(fs.existsSync(path.join(cache, SEED_MARKER)), false, 'retried next time');
  });

  test('reports a missing dashboard build with the command that makes it', async () => {
    const dist = path.join(root, 'dist');
    const { run } = docker({ config: { services: { s: { volumes: [bind(dist, '/coding/integrations/system-health-dashboard/dist', true)] } } } });
    const r = await prepare({ run });
    assert.match(r.warnings.join('\n'), /health dashboard build is missing.*npm --prefix .*system-health-dashboard.* run build/);
    fs.writeFileSync(path.join(dist, 'index.html'), '<html>');
    assert.deepEqual((await prepare({ run })).warnings, []);
  });

  test('an empty root-owned read-only source is handed back via a throwaway container', async () => {
    const dir = path.join(root, 'ro');
    fs.mkdirSync(dir);
    const fsx = { ...fs, statSync: (p, ...a) => Object.assign(fs.statSync(p, ...a), p === dir ? { uid: 0 } : {}) };
    const { run, calls } = docker({ config: { services: { s: { volumes: [bind(dir, '/x', true)] } } } });
    const r = await prepare({ run, fsx });
    assert.deepEqual(r.reclaimed, [dir]);
    assert.ok(calls.some((c) => c.includes('--entrypoint chown') && c.includes(`${dir}:/d`) && c.includes('1000:1000')));
    const win = docker({ config: { services: { s: { volumes: [bind(dir, '/x', true)] } } } });
    await prepare({ run: win.run, fsx, platform: 'win32', uid: undefined });
    assert.ok(!win.calls.some((c) => c.includes('chown')), 'no ownership games on Windows');
  });

  test('an unreadable compose config is a warning, not a throw', async () => {
    const r = await prepare({ run: docker({ configOk: false }).run });
    assert.match(r.warnings[0], /cannot read the compose configuration.*no such file/);
    assert.deepEqual(describePrepared(r), [`warning: ${r.warnings[0]}`]);
  });
});

describe('caches of an older version', () => {
  const setup = () => {
    const data = path.join(root, 'repo', '.data');
    const home = path.join(root, 'home');
    fs.mkdirSync(path.join(data, 'graphify', 'graphify-out'), { recursive: true });
    fs.writeFileSync(path.join(data, 'graphify', 'graphify-out', 'graph.json'), 'graph');
    fs.mkdirSync(path.join(data, 'codegraph'));
    fs.writeFileSync(path.join(data, 'codegraph', 'codegraph.db'), 'old');
    fs.mkdirSync(home);
    const { run } = docker({ config: { services: { s: { volumes: [
      bind(path.dirname(data), '/workspace/coding'), bind(home, '/coding/data'), bind(path.join(home, 'var', 'cache', 'codegraph'), '/cg'),
    ] } } } });
    return { data, cache: path.join(home, 'var', 'cache'), run };
  };

  test('are moved to the data home before the mounts are created', async () => {
    const { data, cache, run } = setup();
    const r = await prepare({ run });
    assert.deepEqual(r.warnings, []);
    assert.equal(fs.readFileSync(path.join(cache, 'graphify', 'graphify-out', 'graph.json'), 'utf8'), 'graph');
    assert.equal(fs.readFileSync(path.join(cache, 'codegraph', 'codegraph.db'), 'utf8'), 'old');
    assert.deepEqual(fs.readdirSync(data), []);
    assert.deepEqual((await prepare({ run })).moved, [], 'a second start moves nothing');
  });

  test('the workflow files move with them', async () => {
    const { data, cache, run } = setup();
    fs.writeFileSync(path.join(data, 'workflow-progress.json'), '{}');
    const r = await prepare({ run });
    assert.deepEqual(r.workflow, ['workflow-progress.json']);
    assert.ok(fs.existsSync(path.join(cache, '..', 'workflow', 'workflow-progress.json')));
    assert.match(describePrepared(r).join('\n'), /moved the workflow files/);
  });

  test('empty folders at the new place do not stop the move; one with files is kept', async () => {
    const { data, cache, run } = setup();
    fs.mkdirSync(path.join(cache, 'graphify', 'graphify-out'), { recursive: true });
    fs.mkdirSync(path.join(cache, 'codegraph'));
    fs.writeFileSync(path.join(cache, 'codegraph', 'codegraph.db'), 'new');
    const r = await prepare({ run });
    assert.deepEqual(r.moved, [path.join(data, 'graphify')]);
    assert.deepEqual(r.left, [path.join(data, 'codegraph')]);
    assert.equal(fs.readFileSync(path.join(cache, 'codegraph', 'codegraph.db'), 'utf8'), 'new');
    assert.match(describePrepared(r).join('\n'), /codegraph was not moved/);
  });

  test('without a data home mount nothing is moved', async () => {
    const { data } = setup();
    const { run } = docker({ config: { services: { s: { volumes: [bind(path.dirname(data), '/workspace/coding')] } } } });
    assert.deepEqual((await prepare({ run })).moved, []);
    assert.ok(fs.existsSync(path.join(data, 'graphify', 'graphify-out', 'graph.json')));
  });
});

test('coding-compose --prepare works out the data home itself when the shell does not export it', { skip: process.platform === 'win32' }, () => {
  // `docker compose config` fails without CODING_DATA_HOME, and the preparation was
  // skipped with a warning: the container then started with empty caches (2026-12-31).
  const bin = path.join(root, 'bin');
  const home = path.join(root, 'home');
  const repo = path.join(root, 'repo');
  fs.mkdirSync(bin);
  fs.mkdirSync(home);
  fs.mkdirSync(path.join(repo, '.data', 'codegraph'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.data', 'codegraph', 'codegraph.db'), 'db');
  fs.writeFileSync(path.join(bin, 'docker'), `#!/bin/sh
case "$*" in
  *config*) [ -n "$CODING_DATA_HOME" ] && [ -n "$CODING_SCOPE" ] || { echo "required variable is missing" >&2; exit 1; }
    printf '{"services":{"s":{"volumes":[{"type":"bind","source":"${repo}","target":"/workspace/coding"},{"type":"bind","source":"%s","target":"/coding/data"}]}}}' "$CODING_DATA_HOME" ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
  const { CODING_DATA_HOME: _d, CODING_SCOPE: _s, ...env } = process.env;
  const here = path.resolve(import.meta.dirname, '..', '..');
  const r = spawnSync(process.execPath, [path.join(here, 'bin', 'coding-compose'), '--prepare'], {
    encoding: 'utf8', env: { ...env, HOME: home, CODING_HOME: home, CODING_REPO: here, CODING_GPU: 'off', PATH: `${bin}${path.delimiter}${process.env.PATH}` },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /moved the cache .*codegraph/);
  assert.ok(!fs.existsSync(path.join(repo, '.data', 'codegraph')));
  const moved = fs.readdirSync(root, { recursive: true }).filter((f) => String(f).endsWith('codegraph.db'));
  assert.equal(moved.length, 1);
  assert.ok(String(moved[0]).startsWith('home'), moved[0]);
});
