/**
 * `coding update` recreates coding-services with CODING_DATA_HOME and
 * CODING_SCOPE set. docker-compose.yml requires both (`:?`), and the updater is
 * not started by the launcher that exports them: on 8.4.1 → 8.5.0 the recreate
 * failed, the switch back failed the same way, and every update rolled back.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { restartOnto } from '../../lib/install/update.mjs';
import { resolveDataEnv } from '../../lib/docker/compose.mjs';

const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

describe('restartOnto', () => {
  test('recreates the container with both variables compose requires, resolved for the new root', async () => {
    const calls = [];
    const exec = (cmd, args, opts = {}) => {
      calls.push({ cmd, args, env: opts.env });
      return { ok: true, status: 0, stdout: '', stderr: '' };
    };
    const asked = [];
    const prepared = [];
    await restartOnto('/releases/current', {
      exec,
      needsDocker: true,
      restartDaemons: async () => [],
      compose: async () => ({ fileArgs: ['-f', 'x.yml'], env: { CODING_TORCH_BACKEND: 'cpu' } }),
      dataEnv: async (root) => {
        asked.push(root);
        return { CODING_DATA_HOME: '/data/home', CODING_SCOPE: 'team-a' };
      },
      prepareMounts: async ({ codingRepo, env }) => {
        prepared.push({ codingRepo, dataHome: env.CODING_DATA_HOME });
        assert.equal(calls.filter((c) => c.cmd === 'docker').length, 0, 'mounts must be prepared BEFORE the recreate');
        return { created: [], reclaimed: [], seeded: [], warnings: [] };
      },
    });
    assert.deepEqual(prepared, [{ codingRepo: '/releases/current', dataHome: '/data/home' }]);
    const up = calls.find((c) => c.cmd === 'docker');
    assert.ok(up, 'docker compose was not run');
    assert.deepEqual(asked, ['/releases/current']);
    assert.equal(up.env.CODING_DATA_HOME, '/data/home');
    assert.equal(up.env.CODING_SCOPE, 'team-a');
    assert.equal(up.env.CODING_REPO, '/releases/current');
  });

  test('without Docker features nothing is resolved', async () => {
    let asked = false;
    await restartOnto('/r', {
      exec: () => ({ ok: true, status: 0, stdout: '', stderr: '' }),
      restartDaemons: async () => [],
      dataEnv: async () => {
        asked = true;
        return {};
      },
    });
    assert.equal(asked, false);
  });
});

describe('resolveDataEnv', () => {
  test("asks the tree's own bin/coding-data-home, and creates the root", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'data-env-'));
    const saved = { CODING_HOME: process.env.CODING_HOME, CODING_DATA_HOME: process.env.CODING_DATA_HOME, CODING_SCOPE: process.env.CODING_SCOPE };
    process.env.CODING_HOME = home;
    delete process.env.CODING_DATA_HOME;
    delete process.env.CODING_SCOPE;
    try {
      const env = await resolveDataEnv(REPO);
      assert.ok(env.CODING_DATA_HOME.startsWith(home), `${env.CODING_DATA_HOME} is not under ${home}`);
      assert.ok(fs.existsSync(env.CODING_DATA_HOME), '--ensure did not create the root');
      assert.ok(env.CODING_SCOPE, 'no scope');
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});

describe('carry', () => {
  test('an unreadable file fails with the chown that fixes it, not a bare EACCES', { skip: process.getuid?.() === 0 && 'root reads everything' }, async () => {
    const { carry } = await import('../../lib/install/update.mjs');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'carry-'));
    const from = path.join(tmp, 'old');
    const to = path.join(tmp, 'new');
    fs.mkdirSync(path.join(from, '.data', 'cache'), { recursive: true });
    fs.mkdirSync(to);
    const f = path.join(from, '.data', 'cache', 'x.json');
    fs.writeFileSync(f, '{}');
    fs.chmodSync(f, 0o000);
    try {
      assert.throws(() => carry(from, to), (err) => /cannot read .*x\.json/.test(err.message) && /chown -R/.test(err.message));
    } finally {
      fs.chmodSync(f, 0o600);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('carry: rebuildable caches', () => {
  test('an unreadable graphify cache file is left behind, the rest is carried', { skip: process.getuid?.() === 0 && 'root reads everything' }, async () => {
    const { carry } = await import('../../lib/install/update.mjs');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'carry-cache-'));
    const from = path.join(tmp, 'old');
    const to = path.join(tmp, 'new');
    const cache = path.join(from, '.data', 'graphify', 'graphify-out', 'cache', 'ast');
    fs.mkdirSync(cache, { recursive: true });
    fs.mkdirSync(to);
    fs.writeFileSync(path.join(from, '.data', 'knowledge.db'), 'kb');
    fs.writeFileSync(path.join(cache, 'ok.json'), '{}');
    const locked = path.join(cache, 'locked.json');
    fs.writeFileSync(locked, '{}');
    fs.chmodSync(locked, 0o000);
    let skipped = null;
    try {
      assert.deepEqual(carry(from, to, { onSkip: (s) => { skipped = s; } }), ['.data']);
      assert.deepEqual(skipped, ['.data/graphify/graphify-out/cache/ast/locked.json']);
      assert.ok(fs.existsSync(path.join(to, '.data', 'knowledge.db')), 'data carried');
      assert.ok(fs.existsSync(path.join(to, '.data', 'graphify', 'graphify-out', 'cache', 'ast', 'ok.json')), 'readable cache carried');
      assert.ok(!fs.existsSync(path.join(to, '.data', 'graphify', 'graphify-out', 'cache', 'ast', 'locked.json')));
    } finally {
      fs.chmodSync(locked, 0o600);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('every rebuildable path says why and lies inside CARRY', async () => {
    const { REBUILDABLE, CARRY } = await import('../../lib/install/update.mjs');
    for (const [p, why] of REBUILDABLE) {
      assert.ok(why, `${p}: no reason`);
      assert.ok(CARRY.some(([c]) => p.startsWith(`${c}/`)), `${p} is not inside a CARRY entry`);
    }
  });
});
