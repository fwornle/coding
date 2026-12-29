/**
 * Local-only exposure of the host services (lib/network/local-only.mjs).
 *
 * Pins the three doors it closes: listening on the LAN, DNS rebinding (foreign
 * Host header), and cross-site writes from a web page (foreign Origin) — and
 * that the legitimate callers (loopback browsers, containers via
 * host.docker.internal, Origin-less CLI clients) still get through.
 */

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import http from 'node:http';
import express from 'express';
import {
  docker0Addresses,
  listenAddresses,
  listenLocal,
  isAllowedHost,
  isAllowedOrigin,
  localOnly,
} from '../../lib/network/local-only.mjs';

// The machine running this may have a docker0 of its own.
const noBridge = () => [];

describe('listenAddresses', () => {
  test('loopback in both families by default', () => {
    assert.deepStrictEqual(listenAddresses({ env: {}, interfaces: {}, bridgeAddresses: noBridge }), ['127.0.0.1', '::1']);
  });

  test('adds docker0 IPv4 (native Linux: host.docker.internal = docker0)', () => {
    const interfaces = { docker0: [{ family: 'IPv4', address: '172.17.0.1' }, { family: 'IPv6', address: 'fe80::1' }] };
    assert.deepStrictEqual(listenAddresses({ env: {}, interfaces }), ['127.0.0.1', '::1', '172.17.0.1']);
  });

  test('adds a docker0 without carrier, which os.networkInterfaces() leaves out', () => {
    const bridgeAddresses = () => ['172.17.0.1'];
    assert.deepStrictEqual(listenAddresses({ env: {}, interfaces: {}, bridgeAddresses }), ['127.0.0.1', '::1', '172.17.0.1']);
  });

  test('never an unspecified address unless explicitly asked for', () => {
    const addrs = listenAddresses({ env: {}, interfaces: { en0: [{ family: 'IPv4', address: '192.168.1.5' }] }, bridgeAddresses: noBridge });
    assert.ok(!addrs.includes('0.0.0.0') && !addrs.includes('::') && !addrs.includes('192.168.1.5'));
    assert.deepStrictEqual(listenAddresses({ env: { CODING_BIND_HOST: '0.0.0.0' }, interfaces: {} }), ['0.0.0.0']);
  });
});

describe('docker0Addresses', () => {
  const run = (result) => () => result;

  test('reads the address of a link that is down', { skip: !fs.existsSync('/sys/class/net/docker0') }, () => {
    const stdout = '4: docker0    inet 172.17.0.1/16 brd 172.17.255.255 scope global docker0\\       valid_lft forever preferred_lft forever\n';
    assert.deepStrictEqual(docker0Addresses({ platform: 'linux', run: run({ status: 0, stdout }) }), ['172.17.0.1']);
  });

  test('empty off Linux, and when ip fails or is missing', () => {
    assert.deepStrictEqual(docker0Addresses({ platform: 'darwin' }), []);
    assert.deepStrictEqual(docker0Addresses({ platform: 'linux', run: run({ status: 1, stdout: '' }) }), []);
    assert.deepStrictEqual(docker0Addresses({ platform: 'linux', run: run({ status: null, stdout: null }) }), []);
  });
});

describe('listenLocal when docker0 appears after startup', () => {
  // 127.0.0.2 stands in for the bridge: Linux answers on all of 127/8.
  test('binds it without a restart, and closes it', { skip: process.platform !== 'linux' }, async () => {
    let up = false;
    const get = (port) => new Promise((resolve) => {
      http.get({ host: '127.0.0.2', port, path: '/', agent: false }, (res) => { res.resume(); resolve(res.statusCode); })
        .on('error', (err) => resolve(err.code));
    });
    const probe = http.createServer();
    await new Promise((resolve) => { probe.listen(0, '127.0.0.1', resolve); });
    const { port } = probe.address();
    await new Promise((resolve) => { probe.close(resolve); });

    const server = await new Promise((resolve) => {
      const s = listenLocal((_req, res) => res.end(), port, () => resolve(s), {
        env: {}, interfaces: {}, bridgeAddresses: () => (up ? ['127.0.0.2'] : []), bridgePollMs: 20,
      });
    });
    try {
      assert.strictEqual(await get(port), 'ECONNREFUSED');
      up = true;
      let status;
      for (let i = 0; i < 100 && status !== 200; i++) {
        await new Promise((resolve) => { setTimeout(resolve, 20); });
        status = await get(port);
      }
      assert.strictEqual(status, 200);
    } finally {
      await new Promise((resolve) => { server.close(resolve); });
    }
    assert.strictEqual(await get(port), 'ECONNREFUSED');
  });
});

describe('isAllowedHost', () => {
  for (const host of ['localhost:12436', '127.0.0.1:3034', '[::1]:12436', 'host.docker.internal:3034', '172.17.0.1:3034', 'localhost']) {
    test(`accepts ${host}`, () => assert.strictEqual(isAllowedHost(host, {}), true));
  }
  for (const host of ['evil.example:12436', 'rebind.attacker.test', '', undefined]) {
    test(`rejects ${host}`, () => assert.strictEqual(isAllowedHost(host, {}), false));
  }
  test('CODING_ALLOWED_HOSTS extends the list', () => {
    assert.strictEqual(isAllowedHost('devbox.lan:3034', { CODING_ALLOWED_HOSTS: 'devbox.lan' }), true);
  });
});

describe('isAllowedOrigin', () => {
  for (const origin of ['http://localhost:3032', 'http://127.0.0.1:5173', 'http://[::1]:12436', 'http://viewer.localhost:8080']) {
    test(`accepts ${origin}`, () => assert.strictEqual(isAllowedOrigin(origin, {}), true));
  }
  for (const origin of ['https://evil.example', 'http://localhost.evil.example', 'null', '', undefined]) {
    test(`rejects ${origin}`, () => assert.strictEqual(isAllowedOrigin(origin, {}), false));
  }
});

describe('localOnly middleware', () => {
  let server;
  let port;

  before(async () => {
    const app = express();
    app.use(localOnly({ env: {} }));
    app.all('/thing', (_req, res) => res.json({ ok: true }));
    server = await new Promise((resolve) => {
      const s = listenLocal(app, 0, () => resolve(s), { bridgeAddresses: noBridge });
    });
    port = server.address().port;
  });

  after(() => server.close());

  const request = (method, headers = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/thing', method, headers }, (res) => {
      res.resume();
      res.on('end', () => resolve(res));
    });
    req.on('error', reject);
    req.end();
  });

  test('listens on loopback only', () => {
    assert.strictEqual(server.address().address, '127.0.0.1');
  });

  test('Origin-less client (curl, ETM, container) can write', async () => {
    assert.strictEqual((await request('POST')).statusCode, 200);
  });

  test('loopback page can write and gets CORS headers for its origin', async () => {
    const res = await request('PUT', { origin: 'http://localhost:3032' });
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.headers['access-control-allow-origin'], 'http://localhost:3032');
  });

  test('foreign page cannot write', async () => {
    assert.strictEqual((await request('PUT', { origin: 'https://evil.example' })).statusCode, 403);
    assert.strictEqual((await request('POST', { origin: 'https://evil.example' })).statusCode, 403);
  });

  test('foreign page preflight is refused, and no wildcard is ever sent', async () => {
    const res = await request('OPTIONS', { origin: 'https://evil.example', 'access-control-request-method': 'PUT' });
    assert.strictEqual(res.statusCode, 403);
    assert.strictEqual(res.headers['access-control-allow-origin'], undefined);
  });

  test('foreign page GET runs but its origin is not granted read access', async () => {
    const res = await request('GET', { origin: 'https://evil.example' });
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.headers['access-control-allow-origin'], undefined);
  });

  test('DNS-rebinding Host header is refused even for GET', async () => {
    assert.strictEqual((await request('GET', { host: `evil.example:${port}` })).statusCode, 403);
  });
});
