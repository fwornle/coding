/**
 * Shared retrieval client -- HTTP client for the retrieval service.
 *
 * Fail-open pattern: ALWAYS resolves (never rejects).
 * Returns parsed JSON response or null on any error/timeout.
 * Zero npm dependencies -- uses only node:http.
 *
 * @module retrieval-client
 */

import http from 'node:http';
import net from 'node:net';

/**
 * Call the retrieval service with a query and optional context.
 *
 * @param {object} params
 * @param {string} params.query - The search query text
 * @param {number} [params.budget=1000] - Token budget
 * @param {number} [params.threshold=0.75] - Relevance threshold
 * @param {object|null} [params.context=null] - Optional context: { project, cwd, recent_files }
 * @param {string|null} [params.task_id=null] - Optional run/session id. When set, the
 *   retrieval server persists a structured per-item capture keyed by it (Phase B), so
 *   the dashboard can show the exact injected Insights/Digests/Entities/Observations
 *   as scored cards. Equals the runs-table task_id (experiment slug or session UUID).
 * @param {number} [params.timeout=4500] - HTTP timeout in ms. 4500 (was 2000) so the server-side
 *   LLM relevance judge (~2.5s, 3500ms cap) plus retrieval fit within a single retrieve; still <
 *   the hooks' 5000ms SAFETY_TIMEOUT. The judge itself fails open, so a slow proxy never stalls the
 *   hook (the request aborts and the hook injects nothing that turn).
 * @param {number} [params.port=3033] - Retrieval service port
 * @returns {Promise<object|null>} Parsed response or null (fail-open)
 */
export function callRetrieval({ query, budget = 1000, threshold = 0.75, context = null, task_id = null, timeout = 4500, port = 3033, env = process.env }) {
  if (env.KB_RELAY_PORT) {
    return callRelay({ query, budget, threshold, agent: context?.agent, task_id, timeout, port: env.KB_RELAY_PORT, host: env.KB_RELAY_HOST || 'host.docker.internal' });
  }
  return new Promise((resolve) => {
    const payload = { query, budget, threshold };
    if (context != null) {
      payload.context = context;
    }
    if (task_id) {
      payload.task_id = task_id;
    }

    const body = JSON.stringify(payload);
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: '/api/retrieve',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
        },
        timeout,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString()));
          } catch {
            resolve(null);
          }
        });
      }
    );
    req.on('timeout', () => {
      req.destroy();
      resolve(null);
    });
    req.on('error', (err) => {
      process.stderr.write(`[retrieval-client] Error: ${err.message}\n`);
      resolve(null);
    });
    req.write(body);
    req.end();
  });
}

/**
 * In an agent box (KB_RELAY_PORT set by scripts/agent-box.mjs): the box cannot
 * POST to obs-api, so ask the host's knowledge relay (lib/kb/mcp-server.mjs,
 * method `coding/inject`). The host fixes the scope (the box's workspace); the
 * context the hook built here is not sent. Same contract: resolves the
 * retrieval answer or null, never rejects.
 */
export function callRelay({ query, budget, threshold, agent, task_id, timeout = 4500, port, host = 'host.docker.internal' }) {
  return new Promise((resolve) => {
    const socket = net.connect(Number(port), host);
    let buf = '';
    let settled = false;
    const done = (v) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(v);
    };
    const timer = setTimeout(() => done(null), timeout);
    socket.on('error', (err) => {
      process.stderr.write(`[retrieval-client] relay ${host}:${port}: ${err.message}\n`);
      done(null);
    });
    socket.on('close', () => done(null));
    socket.on('data', (d) => {
      buf += d;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.id !== 2) continue;
        if (msg.error) process.stderr.write(`[retrieval-client] relay: ${msg.error.message}\n`);
        done(msg.error ? null : (msg.result ?? null));
      }
    });
    const send = (o) => socket.write(`${JSON.stringify(o)}\n`);
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'knowledge-injection', version: '1' } } });
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    send({ jsonrpc: '2.0', id: 2, method: 'coding/inject', params: { query, budget, threshold, agent, task_id } });
  });
}
