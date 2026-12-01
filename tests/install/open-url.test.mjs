/**
 * lib/platform/open-url.mjs — the guard's enrol / approval pages must open on
 * every platform, or say they did not. On WSL a missing xdg-open used to be
 * reported as "opened" (spawn does not throw for a missing binary).
 */

import { test, describe } from 'node:test';
import assert from 'node:assert';
import { EventEmitter } from 'node:events';
import { browserPlatform, openersFor, openUrl } from '../../lib/platform/open-url.mjs';

/** A fake spawn: `outcome[cmd]` is 'missing' | 'fail' | 'ok' | 'running'. */
function fakeSpawn(outcome) {
  const calls = [];
  const impl = (cmd, args) => {
    calls.push([cmd, ...args]);
    const child = new EventEmitter();
    child.unref = () => {};
    const what = outcome[cmd] ?? 'missing';
    setImmediate(() => {
      if (what === 'missing') child.emit('error', Object.assign(new Error(`spawn ${cmd} ENOENT`), { code: 'ENOENT' }));
      else if (what === 'fail') child.emit('exit', 3);
      else if (what === 'ok') child.emit('exit', 0);
      // 'running': never exits within settleMs
    });
    return child;
  };
  return { impl, calls };
}

describe('browserPlatform', () => {
  test('WSL is its own platform, by env or /proc/version', () => {
    assert.strictEqual(browserPlatform({ env: { WSL_DISTRO_NAME: 'Ubuntu' }, platform: 'linux' }), 'wsl');
    assert.strictEqual(browserPlatform({ env: {}, platform: 'linux', readVersion: () => 'Linux version 5.15.153.1-microsoft-standard-WSL2' }), 'wsl');
    assert.strictEqual(browserPlatform({ env: {}, platform: 'linux', readVersion: () => 'Linux version 6.8.0-generic' }), 'linux');
    assert.strictEqual(browserPlatform({ env: {}, platform: 'darwin' }), 'macos');
    assert.strictEqual(browserPlatform({ env: {}, platform: 'win32' }), 'windows');
  });
});

describe('openUrl', () => {
  const URL_ = 'http://localhost:3035/enroll#t=abc';

  test('WSL without wslview falls through to cmd.exe start "" <url>', async () => {
    const { impl, calls } = fakeSpawn({ 'cmd.exe': 'ok' });
    const r = await openUrl(URL_, { platform: 'wsl', spawnImpl: impl, settleMs: 50 });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.via, 'cmd.exe /c start ""');
    assert.deepStrictEqual(calls, [['wslview', URL_], ['cmd.exe', '/c', 'start', '""', URL_]]);
  });

  test('an opener that exits non-zero is not "opened"; the next one is tried', async () => {
    const { impl } = fakeSpawn({ 'xdg-open': 'fail', gio: 'running' });
    const r = await openUrl(URL_, { platform: 'linux', spawnImpl: impl, settleMs: 50 });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.via, 'gio open');
  });

  test('no opener at all → ok: false with every attempt listed, never a throw', async () => {
    const { impl } = fakeSpawn({});
    const r = await openUrl(URL_, { platform: 'linux', spawnImpl: impl, settleMs: 50 });
    assert.strictEqual(r.ok, false);
    assert.deepStrictEqual(r.tried, openersFor('linux').map(([c, a]) => [c, ...a].join(' ')));
  });

  test('an unknown platform tries nothing and says so', async () => {
    const r = await openUrl(URL_, { platform: 'unknown', spawnImpl: () => { throw new Error('must not spawn'); } });
    assert.deepStrictEqual(r, { ok: false, via: null, tried: [], platform: 'unknown' });
  });
});
