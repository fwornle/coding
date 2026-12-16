/**
 * doltConnection() — the one place that turns KM_DOLT_URL into the
 * connection km-core's Dolt backend is given (km-core never reads env).
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const REPO = process.env.CODING_REPO || new URL('../..', import.meta.url).pathname;
const { doltConnection, doltDataDir, varDir, DOLT_DEFAULT_PORT } = require(join(REPO, 'lib/paths/data-home.cjs'));

describe('doltConnection', () => {
  test('default: root@127.0.0.1:3850, no password key', () => {
    const c = doltConnection('knowledge', {});
    assert.deepEqual(c, { host: '127.0.0.1', port: 3850, user: 'root', database: 'knowledge' });
    assert.equal(DOLT_DEFAULT_PORT, 3850);
    assert.ok(!('password' in c));
  });

  test('KM_DOLT_URL with credentials: user and password are percent-decoded', () => {
    const c = doltConnection('experiments', { KM_DOLT_URL: 'mysql://km%40user:p%3Ass%2Fw@db.local:13306' });
    assert.deepEqual(c, { host: 'db.local', port: 13306, user: 'km@user', password: 'p:ss/w', database: 'experiments' });
  });

  test('an empty password is omitted', () => {
    const c = doltConnection('knowledge', { KM_DOLT_URL: 'mysql://bob:@127.0.0.1:3850' });
    assert.equal(c.user, 'bob');
    assert.ok(!('password' in c));
  });

  test('bad database names are rejected', () => {
    for (const bad of ['', '1abc', 'knowledge; DROP TABLE x', 'a-b', 'x'.repeat(65), undefined, 'kno`wledge']) {
      assert.throws(() => doltConnection(bad, {}), /invalid database name/, String(bad));
    }
    assert.doesNotThrow(() => doltConnection('x'.repeat(64), {}));
  });

  test('a scheme other than mysql: is rejected', () => {
    assert.throws(() => doltConnection('knowledge', { KM_DOLT_URL: 'postgres://root@127.0.0.1:3850' }), /must use mysql:\/\//);
    assert.throws(() => doltConnection('knowledge', { KM_DOLT_URL: 'http://127.0.0.1:3850' }), /must use mysql:\/\//);
    assert.throws(() => doltConnection('knowledge', { KM_DOLT_URL: 'not a url' }), /not a URL/);
  });

  test('doltDataDir is var/dolt', () => {
    const opts = { homeDir: '/tmp/h', env: { CODING_DATA_HOME: '/tmp/h/data' } };
    assert.equal(doltDataDir(opts), join(varDir(opts), 'dolt'));
  });
});
