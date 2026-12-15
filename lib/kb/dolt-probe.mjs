/**
 * Is the knowledge store's dolt sql-server up? Reads the MySQL server
 * handshake instead of logging in, so the coding root needs no mysql2
 * dependency and a probe never authenticates or opens a session.
 *
 * A MySQL server speaks first: a packet header (3-byte length, 1-byte
 * sequence) and then the payload, whose first byte is the protocol version
 * (0x0a) followed by the NUL-terminated server version string. A server that
 * refuses the client (e.g. too many connections) sends an error packet
 * instead: payload byte 0xff, a 2-byte error code and a message.
 *
 *   probeDolt({ host, port, timeoutMs }) →
 *     { available: true,  version: '8.0.33', ms }
 *     { available: false, error: '…', ms }
 *
 * Never throws.
 */

import net from 'node:net';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { DOLT_DEFAULT_PORT } = require('../paths/data-home.cjs');

/** Parse the first server packet. Exported for tests. */
export function parseHandshake(buf) {
  if (!buf || buf.length < 5) return { ok: false, error: 'short handshake packet' };
  const len = buf[0] | (buf[1] << 8) | (buf[2] << 16);
  const payload = buf.subarray(4, 4 + len);
  if (payload[0] === 0x0a) {
    const end = payload.indexOf(0, 1);
    const version = payload.subarray(1, end === -1 ? payload.length : end).toString('latin1');
    return { ok: true, version };
  }
  if (payload[0] === 0xff) {
    const code = payload.length >= 3 ? payload[1] | (payload[2] << 8) : 0;
    let msg = payload.subarray(3).toString('utf8');
    if (msg.startsWith('#')) msg = msg.slice(6); // SQL state marker
    return { ok: false, error: `server error ${code}: ${msg}`.trim() };
  }
  return { ok: false, error: `unexpected handshake byte 0x${(payload[0] ?? 0).toString(16)}` };
}

export function probeDolt({ host = '127.0.0.1', port = DOLT_DEFAULT_PORT, timeoutMs = 2000 } = {}) {
  const t0 = Date.now();
  return new Promise((resolve) => {
    let done = false;
    let buf = Buffer.alloc(0);
    const finish = (result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { socket.destroy(); } catch { /* already gone */ }
      resolve({ ...result, ms: Date.now() - t0 });
    };
    const timer = setTimeout(() => finish({ available: false, error: `no handshake within ${timeoutMs}ms` }), timeoutMs);
    let socket;
    try {
      socket = net.createConnection({ host, port });
    } catch (err) {
      finish({ available: false, error: err?.message || String(err) });
      return;
    }
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (buf.length < 4) return;
      const len = buf[0] | (buf[1] << 8) | (buf[2] << 16);
      if (buf.length < 4 + Math.min(len, 1)) return;
      const p = parseHandshake(buf);
      finish(p.ok ? { available: true, version: p.version } : { available: false, error: p.error });
    });
    socket.on('error', (err) => finish({ available: false, error: err?.code || err?.message || String(err) }));
    socket.on('close', () => finish({ available: false, error: 'connection closed before handshake' }));
  });
}
