/**
 * align ui — the review page on this machine: the viewer's Changes view
 * (Sources), built as its own bundle, served with the changesets API.
 *
 * With kb.url the API calls go through to that KB (the same queue its viewer
 * shows); without one they go to the local review store in the workdir
 * (review-store.mjs). One server per workdir: a second `align ui` finds the
 * running one (<workdir>/ui.json) and only opens the browser.
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { localStorePath, reviewStore } from './review-store.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.woff2': 'font/woff2', '.ico': 'image/x-icon' };

/**
 * Where the built page is: <root>/align-ui in the standalone package and in glass, or the
 * viewer's align-ui build output in a coding checkout.
 */
export function uiDir(root = path.resolve(HERE, '..', '..')) {
  for (const d of [path.join(root, 'align-ui'), path.join(root, 'integrations', 'unified-viewer', 'dist-align')]) {
    if (fs.existsSync(path.join(d, 'index.html'))) return d;
  }
  return null;
}

async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const text = Buffer.concat(chunks).toString('utf8');
  return text ? JSON.parse(text) : null;
}

function send(res, status, body, type = 'application/json') {
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

/** The request handler (exported for tests). */
export function createHandler({ cfg, kbUrl = null, ui = uiDir() }) {
  const local = kbUrl ? null : reviewStore(localStorePath(cfg));
  return async (req, res) => {
    const u = new URL(req.url, 'http://x');
    try {
      // Only this machine, by name: a page on another origin (DNS rebinding) is refused.
      const host = req.headers.host ?? '';
      if (!/^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/.test(host)
        || (req.headers.origin && req.headers.origin !== new URL(`http://${host}`).origin)) {
        return send(res, 403, { success: false, error: 'forbidden origin or host' });
      }
      if (u.pathname === '/api/health') return send(res, 200, { success: true, data: { kb: kbUrl ?? 'local', workdir: cfg.workdir } });
      if (u.pathname.startsWith('/api/v1/')) {
        const sub = u.pathname.slice('/api/v1'.length) + u.search;
        const body = ['POST', 'PUT'].includes(req.method) ? await readBody(req) : null;
        const who = req.headers['x-reviewer'];
        if (local) {
          const r = await local(req.method, sub, who && body && !body.by ? { ...body, by: who } : body);
          return send(res, r.status, r.body);
        }
        const r = await fetch(`${kbUrl.replace(/\/$/, '')}/api/v1${sub}`, {
          method: req.method,
          headers: { 'content-type': 'application/json', accept: 'application/json', ...(who ? { 'x-reviewer': who } : {}) },
          ...(body ? { body: JSON.stringify(body) } : {}),
          signal: AbortSignal.timeout(60_000),
        });
        return send(res, r.status, await r.text(), r.headers.get('content-type') ?? 'application/json');
      }
      if (!ui) return send(res, 503, 'The review page is not built. In coding: (cd integrations/unified-viewer && npm run build:align)', 'text/plain; charset=utf-8');
      const rel = decodeURIComponent(u.pathname).replace(/^\/+/, '');
      let file = path.resolve(ui, rel || 'index.html');
      if (!file.startsWith(ui + path.sep) && file !== ui) return send(res, 403, 'forbidden', 'text/plain');
      if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(ui, 'index.html');
      return send(res, 200, fs.readFileSync(file), MIME[path.extname(file)] ?? 'application/octet-stream');
    } catch (err) {
      return send(res, 500, { success: false, error: err.message });
    }
  };
}

function openBrowser(url) {
  const [cmd, args] = process.platform === 'darwin' ? ['open', [url]]
    : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]]
      : ['xdg-open', [url]];
  try {
    const child = spawn(cmd, args, { stdio: 'ignore', detached: true });
    child.on('error', () => {}); // no opener on PATH: the URL is printed anyway
    child.unref();
    return true;
  } catch {
    return false;
  }
}

async function alive(url) {
  try {
    return (await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(2_000) })).ok;
  } catch {
    return false;
  }
}

/**
 * Start (or find) the server for this workdir and open the page. Resolves
 * with { url, reused, server? }; a started server runs until the process ends.
 */
export async function startUi(cfg, { kbUrl = null, port = 0, open = true, log = () => {} } = {}) {
  const state = path.join(cfg.workdir, 'ui.json');
  try {
    const prev = JSON.parse(fs.readFileSync(state, 'utf8'));
    if (prev.url && (prev.kb ?? null) === kbUrl && await alive(prev.url)) {
      if (open) openBrowser(`${prev.url}/?scope=sources`);
      return { url: prev.url, reused: true };
    }
  } catch { /* none running */ }
  const ui = uiDir();
  if (!ui) log('the review page is not built: the API answers, the page says how to build it');
  const server = http.createServer(createHandler({ cfg, kbUrl, ui }));
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  const url = `http://127.0.0.1:${server.address().port}`;
  fs.mkdirSync(cfg.workdir, { recursive: true });
  fs.writeFileSync(state, JSON.stringify({ url, pid: process.pid, kb: kbUrl }, null, 2));
  const cleanup = () => { try { if (JSON.parse(fs.readFileSync(state, 'utf8')).pid === process.pid) fs.rmSync(state); } catch { /* gone */ } };
  server.on('close', cleanup);
  process.once('exit', cleanup);
  if (open) openBrowser(`${url}/?scope=sources`);
  return { url, reused: false, server };
}
