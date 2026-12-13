/**
 * lib/agents/ensure-proxy.mjs: the launcher starts the LLM proxy before its
 * fail-closed gate. Without it an install without the opt-in login service
 * aborted every launch with "LLM proxy unreachable" (8.5.1 on WSL).
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { ensureProxy } from '../../lib/agents/ensure-proxy.mjs';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

/** A probe that answers false `downFor` times, then true. */
function probeUpAfter(downFor) {
  let n = 0;
  const urls = [];
  const probe = async (url) => {
    urls.push(url);
    return n++ >= downFor;
  };
  return { probe, urls };
}

function fakeDaemons({ installed, startOk = true }) {
  const started = [];
  return {
    started,
    isInstalled: async (name) => installed && name === 'llm-cli-proxy',
    start: async (name) => {
      started.push(name);
      return { name, action: 'started', ok: startOk, detail: startOk ? '' : 'unit failed' };
    },
  };
}

const base = { codingRepo: '/repo', waitMs: 50, pollMs: 1 };

describe('ensureProxy', () => {
  test('already answering: nothing is started', async () => {
    const d = fakeDaemons({ installed: true });
    let spawned = false;
    const r = await ensureProxy({ ...base, env: {}, probe: probeUpAfter(0).probe, daemons: d, spawnProxy: () => { spawned = true; } });
    assert.equal(r.state, 'running');
    assert.deepEqual(d.started, []);
    assert.equal(spawned, false);
  });

  test('service installed: it is started, and the proxy waited for', async () => {
    const d = fakeDaemons({ installed: true });
    let spawned = false;
    const r = await ensureProxy({ ...base, env: {}, probe: probeUpAfter(2).probe, daemons: d, spawnProxy: () => { spawned = true; } });
    assert.equal(r.state, 'started');
    assert.equal(r.how, 'service');
    assert.deepEqual(d.started, ['llm-cli-proxy']);
    assert.equal(spawned, false, 'never a second copy beside an installed service');
  });

  test('no service: started on demand with the repo it was asked for', async () => {
    const spawned = [];
    const r = await ensureProxy({
      ...base,
      env: { CODING_REPO: '/repo' },
      probe: probeUpAfter(1).probe,
      daemons: fakeDaemons({ installed: false }),
      spawnProxy: (repo) => { spawned.push(repo); return 4242; },
    });
    assert.equal(r.state, 'started');
    assert.equal(r.how, 'on-demand');
    assert.deepEqual(spawned, ['/repo']);
    assert.match(r.log.join('\n'), /PID 4242/);
    assert.match(r.log.join('\n'), /CODING_INSTALL_SYSTEM_SERVICES=1/);
  });

  test('never comes up: reported as failed, the gate still decides', async () => {
    const r = await ensureProxy({ ...base, env: {}, probe: async () => false, daemons: fakeDaemons({ installed: false }), spawnProxy: () => 1 });
    assert.equal(r.state, 'failed');
    assert.match(r.log.at(-1), /did not answer/);
  });

  test('CODING_PROXY_ROUTE=0: nothing probed or started', async () => {
    const { probe, urls } = probeUpAfter(99);
    const r = await ensureProxy({ ...base, env: { CODING_PROXY_ROUTE: 'off' }, probe, daemons: fakeDaemons({ installed: true }) });
    assert.equal(r.state, 'opted-out');
    assert.deepEqual(urls, []);
  });

  test('LLM_PROXY_PORT names the port probed', async () => {
    const { probe, urls } = probeUpAfter(0);
    await ensureProxy({ ...base, env: { LLM_PROXY_PORT: '19999' }, probe });
    assert.deepEqual(urls, ['http://127.0.0.1:19999/health']);
  });
});

describe('the launcher', () => {
  const src = readFileSync(join(REPO, 'scripts/launch-agent-common.sh'), 'utf8');
  const fn = src.slice(src.indexOf('configure_proxy_routing() {'), src.indexOf('\n}\n', src.indexOf('configure_proxy_routing() {')));

  test('ensures the proxy before the fail-closed gate, only with the llm-proxy feature on', () => {
    assert.ok(fn.indexOf('ensure-proxy.mjs') !== -1, 'configure_proxy_routing does not start the proxy');
    assert.ok(fn.indexOf('ensure-proxy.mjs') < fn.indexOf('_coding_wiring route'), 'must run before the gate');
    assert.match(fn, /_feature_enabled llm-proxy/);
  });

  test('nothing still runs the removed integrations/llm-cli-proxy', () => {
    const robust = readFileSync(join(REPO, 'scripts/start-services-robust.js'), 'utf8');
    assert.doesNotMatch(robust, /path\.join\([^)]*'integrations\/llm-cli-proxy'/);
  });
});
