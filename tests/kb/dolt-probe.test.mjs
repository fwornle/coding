/**
 * probeDolt — the health probe reads the MySQL server handshake. Never throws.
 */

import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { probeDolt, parseHandshake } from '../../lib/kb/dolt-probe.mjs';

function packet(payload, seq = 0) {
  const h = Buffer.alloc(4);
  h.writeUIntLE(payload.length, 0, 3);
  h[3] = seq;
  return Buffer.concat([h, payload]);
}

const handshake = packet(Buffer.concat([
  Buffer.from([0x0a]), Buffer.from('8.0.33', 'latin1'), Buffer.from([0]),
  Buffer.alloc(30, 1), // connection id, auth data, flags … (not parsed)
]));
const errorPacket = packet(Buffer.concat([
  Buffer.from([0xff, 0x10, 0x04]), Buffer.from('#08004Too many connections', 'utf8'),
]));

function serve(bytes) {
  return new Promise((resolve) => {
    const srv = net.createServer((sock) => { sock.end(bytes); });
    srv.listen(0, '127.0.0.1', () => resolve(srv));
  });
}

const servers = [];
after(() => { for (const s of servers) s.close(); });

describe('probeDolt', () => {
  test('a valid handshake reports available with the server version', async () => {
    const srv = await serve(handshake); servers.push(srv);
    const r = await probeDolt({ host: '127.0.0.1', port: srv.address().port, timeoutMs: 2000 });
    assert.equal(r.available, true);
    assert.equal(r.version, '8.0.33');
    assert.equal(typeof r.ms, 'number');
  });

  test('no listener reports unavailable without throwing', async () => {
    const tmp = await serve(Buffer.alloc(0));
    const port = tmp.address().port;
    await new Promise((r) => tmp.close(r));
    const r = await probeDolt({ host: '127.0.0.1', port, timeoutMs: 2000 });
    assert.equal(r.available, false);
    assert.match(r.error, /ECONNREFUSED|closed/);
  });

  test('an error packet reports unavailable with the server message', async () => {
    const srv = await serve(errorPacket); servers.push(srv);
    const r = await probeDolt({ host: '127.0.0.1', port: srv.address().port, timeoutMs: 2000 });
    assert.equal(r.available, false);
    assert.match(r.error, /1040.*Too many connections/);
  });

  test('a silent listener times out instead of hanging', async () => {
    const srv = net.createServer(() => { /* never speaks */ });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r)); servers.push(srv);
    const r = await probeDolt({ host: '127.0.0.1', port: srv.address().port, timeoutMs: 200 });
    assert.equal(r.available, false);
    assert.match(r.error, /no handshake within 200ms/);
  });

  test('parseHandshake rejects garbage', () => {
    assert.equal(parseHandshake(Buffer.from('HTTP/1.1 200 OK\r\n')).ok, false);
    assert.equal(parseHandshake(Buffer.alloc(2)).ok, false);
  });
});
