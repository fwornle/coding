// lib/glass/ab-door.mjs — what a boxed trial can reach of glass: the door between the
// box's gate and the daemon.
//
// The daemon trusts whoever reaches its port: it serves its settings, every session's
// usage and, as the agents' HTTPS proxy, a tunnel to any host — the internet and this
// machine's own loopback included. So `glass ab run --box` never offers the daemon's port
// to the box. It offers this door's, which passes only what the running trial's session
// was wired for (wiring.mjs) and refuses the rest:
//
//   claude            POST /v1/messages[/count_tokens], with the session's own headers
//                     (its task, and the upstream you configured) whatever the agent sends
//   plain-HTTP        /relay/<this session's token>/<one of its relays>/<model route>
//   the others        CONNECT with this session's token, to a model host glass decrypts,
//                     a login host, a provider host from your config, or a --box-allow host
//
// Between trials it passes nothing.
import http from 'node:http';
import net from 'node:net';

import { bindingOf, hostMatcher } from '../../proxy/proxy-bridge/intercept.mjs';

/** Hosts the agents renew their logins at. claude's go through the box's gate instead. */
const LOGIN_HOSTS = {
  copilot: ['github.com', 'api.github.com'],
  opencode: ['api.github.com', 'platform.claude.com', 'console.anthropic.com', 'auth.openai.com'],
  pi: ['api.github.com', 'platform.claude.com', 'console.anthropic.com', 'auth.openai.com'],
};
/** The session headers glass sets for claude (ANTHROPIC_CUSTOM_HEADERS); the box may not choose them. */
const SESSION_HEADERS = ['x-task-id', 'x-agent', 'x-project', 'x-glass-upstream'];
const MODEL_POST = /^(?:\/[\w.~@:+-]+)*\/(?:messages|messages\/count_tokens|chat\/completions|completions|responses|embeddings)$/;
const MODEL_GET = /^(?:\/[\w.~@:+-]+)*\/models(?:\/[\w.~@:+-]+)*$/;
const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-connection', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'host', 'expect']);

/** "host" or "host:port" → "host:port" in lower case (443 by default), or null. */
export function hostPort(raw) {
  const m = /^([a-z0-9](?:[a-z0-9.-]*[a-z0-9])?)(?::(\d{1,5}))?$/i.exec(String(raw || '').trim());
  if (!m) return null;
  const port = m[2] === undefined ? 443 : Number(m[2]);
  return port >= 1 && port <= 65535 ? `${m[1].toLowerCase()}:${port}` : null;
}

/**
 * The hosts a trial may CONNECT to besides the decrypted ones.
 * @param {string} agent
 * @param {{ env?: object, providerUrls?: string[], enterprise?: string|null, allow?: string[] }} o
 *   providerUrls: base URLs in the agent's own config; enterprise: its GitHub Enterprise domain
 */
export function tunnelHosts(agent, { env = {}, providerUrls = [], enterprise = null, allow = [] } = {}) {
  const hosts = [...(LOGIN_HOSTS[agent] || []), ...allow];
  for (const ghe of [agent === 'copilot' ? env.GH_HOST : null, enterprise]) if (ghe) hosts.push(ghe, `api.${ghe}`);
  for (const url of providerUrls) {
    try { const u = new URL(url); if (u.protocol === 'https:') hosts.push(u.host); } catch { /* not a URL */ }
  }
  return new Set(hosts.map(hostPort).filter(Boolean));
}

/** "Name: value" lines (ANTHROPIC_CUSTOM_HEADERS) → { name: value }, the session's own only. */
export function sessionHeaders(lines) {
  const out = {};
  for (const line of String(lines || '').split('\n')) {
    const i = line.indexOf(':');
    const name = line.slice(0, i).trim().toLowerCase();
    if (i > 0 && SESSION_HEADERS.includes(name)) out[name] = line.slice(i + 1).trim();
  }
  return out;
}

/** Why a plain request is refused for `trial`, or null. The path is matched as sent: no escapes, no dot segments. */
export function requestRefusal(trial, method, url) {
  const p = String(url || '').split('?')[0];
  if (!trial) return 'no trial is running';
  if (trial.agent === 'claude') {
    return method === 'POST' && /^\/v1\/messages(?:\/count_tokens)?$/.test(p) ? null : `${method} ${p}`;
  }
  const m = /^\/relay\/([^/]+)\/([^/]+)(\/.*)$/.exec(p);
  if (!m) return `${method} ${p}`;
  let token; let relay;
  try { token = decodeURIComponent(m[1]); relay = decodeURIComponent(m[2]); } catch { return `${method} a malformed relay path`; }
  if (token !== trial.token || !trial.relays.includes(relay)) return `${method} a relay of another session`;
  if (m[3].split('/').some((s) => s === '.' || s === '..')) return `${method} a path with dot segments`;
  const ok = (method === 'POST' && MODEL_POST.test(m[3])) || (method === 'GET' && MODEL_GET.test(m[3]));
  return ok ? null : `${method} /relay/…/${relay}${m[3]}`;
}

/** Why a CONNECT is refused for `trial`, or null. */
export function connectRefusal(trial, authority, proxyAuthorization, isIntercepted) {
  const target = hostPort(authority);
  if (!trial) return 'no trial is running';
  if (!target || trial.agent === 'claude') return `CONNECT ${authority}`;
  if (bindingOf(proxyAuthorization) !== trial.token) return `CONNECT ${target} without this trial's session`;
  const [host, port] = target.split(':');
  return (port === '443' && isIntercepted(host)) || trial.tunnels.has(target) ? null : `CONNECT ${target}`;
}

/**
 * Open the door on 127.0.0.1 (a free port), in front of the daemon on `port`.
 * @param {{ port: number, interceptHosts: string[] }} o  the hosts the daemon decrypts
 * @returns {Promise<{ port, open(trial), shut(): string[], close(): Promise<void> }>}
 *   open: { agent, token, relays: string[], headers, tunnels: Set }; shut ends the trial's
 *   connections and returns what was refused during it, each once
 */
export async function openDoor({ port, interceptHosts }) {
  const isIntercepted = hostMatcher(interceptHosts);
  let trial = null;
  let refused = new Set();
  const sockets = new Set();
  const refuse = (why) => { if (refused.size < 100) refused.add(why.replace(/[^\x20-\x7e]/g, '?').slice(0, 200)); };

  const server = http.createServer((req, res) => {
    const why = requestRefusal(trial, req.method, req.url);
    if (why) {
      refuse(why);
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { type: 'forbidden', message: `glass ab box: ${why} — only this trial's model calls pass` } }));
      req.resume();
      return;
    }
    const headers = Object.fromEntries(Object.entries(req.headers).filter(([k]) => !HOP_BY_HOP.has(k) && !SESSION_HEADERS.includes(k)));
    // a connection per call: a pooled one the daemon just closed would fail a model call
    const up = http.request({ host: '127.0.0.1', port, path: req.url, method: req.method, agent: false, headers: { ...headers, ...trial.headers, host: `127.0.0.1:${port}` } }, (upRes) => {
      res.writeHead(upRes.statusCode || 502, Object.fromEntries(Object.entries(upRes.headers).filter(([k]) => !HOP_BY_HOP.has(k))));
      res.flushHeaders();
      upRes.on('error', () => res.destroy());
      upRes.on('aborted', () => res.destroy());
      upRes.pipe(res);
    });
    up.setNoDelay(true);
    up.on('error', (err) => {
      // mid-stream, cut the connection: a clean end would look like a complete answer
      if (res.headersSent) { res.destroy(); return; }
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { type: 'proxy_unreachable', message: `glass did not answer (${err.code || err.message})` } }));
    });
    res.on('close', () => up.destroy());
    req.on('error', () => up.destroy());
    req.pipe(up);
  });
  // a model call may stay silent for minutes
  server.requestTimeout = 0;
  server.timeout = 0;
  server.on('connection', (s) => { sockets.add(s); s.once('close', () => sockets.delete(s)); });
  server.on('upgrade', (req, socket) => {
    socket.on('error', () => {});
    refuse(`upgrade of ${req.method} ${String(req.url).split('?')[0]}`);
    socket.end('HTTP/1.1 403 Forbidden\r\nconnection: close\r\n\r\n');
  });
  server.on('connect', (req, client, head) => {
    client.on('error', () => {});
    const why = connectRefusal(trial, req.url, req.headers['proxy-authorization'], isIntercepted);
    if (why) {
      refuse(why);
      client.end('HTTP/1.1 403 Forbidden\r\nconnection: close\r\n\r\n');
      return;
    }
    // The daemon makes the connection (its egress proxy, its decryption); it answers the CONNECT itself.
    const up = net.connect(port, '127.0.0.1', () => {
      const target = hostPort(req.url);
      up.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\nProxy-Authorization: ${req.headers['proxy-authorization']}\r\n\r\n`);
      if (head?.length) up.write(head);
      client.pipe(up);
      up.pipe(client);
    });
    up.on('error', () => client.destroy());
    up.on('close', () => client.destroy());
    client.on('close', () => up.destroy());
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  const shut = () => {
    trial = null;
    for (const s of sockets) s.destroy();
    const out = [...refused];
    refused = new Set();
    return out;
  };
  return {
    port: server.address().port,
    open(t) { refused = new Set(); trial = { relays: [], headers: {}, tunnels: new Set(), ...t }; },
    shut,
    close() { shut(); return new Promise((resolve) => { server.close(() => resolve()); }); },
  };
}

/** The values glass put into a session's env, pointed at the door instead of the daemon. */
export function throughDoor(env, baseEnv, port, doorPort) {
  const at = new RegExp(`127\\.0\\.0\\.1:${port}(?!\\d)`, 'g');
  return Object.fromEntries(Object.entries(env).map(([k, v]) => [k, typeof v === 'string' && v !== baseEnv[k] ? v.replace(at, `127.0.0.1:${doorPort}`) : v]));
}
