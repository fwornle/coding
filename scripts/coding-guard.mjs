#!/usr/bin/env node
/**
 * `coding guard …` and `coding svc …` — client of the host guard daemon
 * (scripts/coding-guard-daemon.mjs).
 *
 *   coding guard status                   daemon up? key fingerprint, pending count
 *   coding guard pending [--all]          override requests
 *   coding guard ask <id> --need "…" --why "…"
 *                                         (agent) explain a blocked call's draft request;
 *                                         only then is the user shown the approval page
 *   coding guard approve <id>             open the approval page in your browser
 *   coding guard deny <id>
 *   coding guard enroll                   enrol / manage factors (Touch ID, phone, key, password)
 *   coding guard factors                  what is enrolled
 *   coding guard audit [--limit N]        tail + hash-chain check
 *   coding guard note <event> [k=v …]     record a host event (launcher uses it)
 *   coding svc <verb> [args…] [--why …]   status | logs | restart | graphify | up | rebuild
 *
 * Approving needs one of your factors, proven in the host browser — never a
 * token, so nothing that only has a shell can approve. enroll / audit / note
 * need the approver token, which only exists on the host
 * (~/.coding/guard/approver.token); inside the agent box they fail by design.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { guardPaths, guardPort, readToken } from '../lib/guard/home.mjs';
import { appendAudit, readAudit, verifyAudit } from '../lib/guard/audit.mjs';
import { openUrl } from '../lib/platform/open-url.mjs';
import { isMainModule as isMainEntry } from '../lib/utils/esm-cli.js';

export function guardUrl(env = process.env) {
  return (env.CODING_GUARD_URL || `http://127.0.0.1:${guardPort(env)}`).replace(/\/$/, '');
}

export function boxSession(env = process.env) {
  return env.CODING_GUARD_SESSION || `host-${os.userInfo().username}`;
}

function token() {
  try {
    return readToken(guardPaths());
  } catch {
    throw new Error('approver token not available here — approve from a host shell, not from inside the agent box');
  }
}

async function call(method, route, { body, auth = false, timeout = 30_000 } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (auth) headers.authorization = `Bearer ${token()}`;
  // In a box: the launcher's per-box token, which decides the session `/svc` acts for.
  if (process.env.CODING_GUARD_BOX_TOKEN) headers['x-coding-box-token'] = process.env.CODING_GUARD_BOX_TOKEN;
  const res = await fetch(`${guardUrl()}${route}`, {
    method, headers, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(timeout),
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

/** The guard's pages live on localhost (WebAuthn refuses IP addresses). */
export function pageUrl(route, env = process.env) {
  return `http://localhost:${guardPort(env)}${route}`;
}

/**
 * Open `url` in the user's browser (lib/platform/open-url.mjs) and always
 * print it whole, so the user can open it by hand when no browser came up —
 * on WSL, a headless Linux, or inside the box.
 */
async function showPage(url, what) {
  const opened = process.env.CODING_BOX === '1' ? { ok: false, tried: [] } : await openUrl(url);
  if (opened.ok) out(`opened ${what} in your browser (${opened.via}).`);
  else out(`could not open a browser here${opened.tried.length ? ` (tried: ${opened.tried.join(', ')})` : ''}.`);
  out(`${opened.ok ? 'If it did not appear, open' : 'Open'} this link in your browser:\n\n  ${url}\n`);
  return opened.ok;
}

function fmtRequest(r) {
  const when = new Date(r.created).toISOString().replace('T', ' ').slice(0, 19);
  return `${r.id}  ${r.status.padEnd(8)} ${when}  ${r.rule}  [${r.agent || '?'} ${r.session}]` +
    (r.file ? `\n    file:   ${r.file}` : '') +
    (r.need ? `\n    need:   ${r.need}` : '') +
    (r.why ? `\n    why:    ${r.why}` : '') +
    (r.reason ? `\n    reason: ${r.reason}` : '') +
    (r.excerpt ? `\n    excerpt: ${r.excerpt.split('\n').slice(0, 6).join('\n             ')}` : '');
}

const out = (s) => process.stdout.write(`${s}\n`);
const err = (s) => process.stderr.write(`${s}\n`);

async function main(argv) {
  const [cmd, ...args] = argv;
  switch (cmd) {
    case 'status': {
      try {
        const { data } = await call('GET', '/health', { timeout: 3000 });
        const { data: p } = await call('GET', '/requests?status=pending', { timeout: 3000 });
        out(`coding-guard up at ${guardUrl()} — key ${data.fingerprint}, ${p.requests.length} pending request(s)`);
        return 0;
      } catch {
        out(`coding-guard NOT reachable at ${guardUrl()}`);
        return 1;
      }
    }
    case 'pending': {
      const { data } = await call('GET', args.includes('--all') ? '/requests' : '/requests?status=pending');
      if (!data.requests.length) out('no requests');
      for (const r of data.requests) out(fmtRequest(r));
      return 0;
    }
    case 'ask': {
      const id = args[0];
      const flag = (name) => {
        const i = args.indexOf(name);
        return i === -1 ? undefined : args[i + 1];
      };
      const need = flag('--need');
      const why = flag('--why');
      if (!id || id.startsWith('-') || need === undefined || why === undefined) {
        err('usage: coding guard ask <id> --need "<what this call has to do>" --why "<why the rule cannot or should not be followed here>"');
        return 64;
      }
      const { status, data } = await call('POST', `/requests/${encodeURIComponent(id)}/ask`, { body: { need, why } });
      if (status !== 200) { err(`coding guard: ${data.error || status}`); return 1; }
      out(`asked — the user decides at ${data.request.approve}`);
      out('Tell them which rule blocked you, your reason and this link; repeat the same call once they approve.');
      return 0;
    }
    case 'approve': {
      const id = args[0];
      if (!id) { err('usage: coding guard approve <id>'); return 64; }
      await showPage(pageUrl(`/approve/${encodeURIComponent(id)}`), 'the approval page');
      out('Approve there with Touch ID / Windows Hello, your phone, a security key or your password.');
      return 0;
    }
    case 'deny': {
      const id = args[0];
      if (!id) { err('usage: coding guard deny <id>'); return 64; }
      const { status, data } = await call('POST', `/requests/${encodeURIComponent(id)}/deny`);
      if (status !== 200) { err(`coding guard: ${data.error || status}`); return 1; }
      out(`denied ${id}`);
      return 0;
    }
    case 'enroll': {
      // The token rides in the URL fragment: the browser keeps it, no server
      // log sees it. Printing it is fine — this is the user's own terminal,
      // and without it the link is useless.
      await showPage(pageUrl(`/enroll#t=${token()}`), 'the factor page');
      out('Enrol Touch ID / Windows Hello, your phone (QR code), a security key and/or a password there.');
      out('The page must be opened as http://localhost:… (passkeys refuse IP addresses). On WSL, if it does not load in');
      out(`your Windows browser, check from Windows: curl.exe ${pageUrl('/health')} (WSL localhost forwarding).`);
      return 0;
    }
    case 'factors': {
      const { data } = await call('GET', '/factors');
      const f = data.factors;
      if (!f.credentials.length && !f.password) out('nothing enrolled — run: coding guard enroll');
      for (const c of f.credentials) out(`${c.kind.padEnd(13)} ${c.label}  (added ${new Date(c.created).toISOString().slice(0, 10)})`);
      if (f.password) out('password');
      out(`${f.recoveryLeft} unused recovery code(s)${f.locked ? ' — password/recovery LOCKED (too many failures)' : ''}`);
      return 0;
    }
    case 'audit': {
      const i = args.indexOf('--limit');
      const limit = i === -1 ? 30 : Number(args[i + 1]);
      let chain;
      let entries;
      try {
        ({ data: { chain, entries } } = await call('GET', `/audit?limit=${limit}`, { auth: true, timeout: 3000 }));
      } catch (e) {
        if (/approver token/.test(e.message)) throw e;
        const file = guardPaths().audit; // daemon down: read the file directly
        chain = verifyAudit(file);
        entries = readAudit(file, { limit });
      }
      for (const e of entries) {
        const { ts, event, prev: _prev, hash: _hash, ...rest } = e;
        out(`${ts}  ${event}  ${JSON.stringify(rest)}`);
      }
      out(chain.ok ? `chain intact (${chain.entries} entries)` : `CHAIN BROKEN at line ${chain.brokenAt} of ${chain.entries}`);
      return chain.ok ? 0 : 2;
    }
    case 'note': {
      const [event, ...pairs] = args;
      const body = { event };
      for (const p of pairs) {
        const eq = p.indexOf('=');
        if (eq > 0) body[p.slice(0, eq)] = p.slice(eq + 1);
      }
      try {
        const { status, data } = await call('POST', '/note', { body, auth: true, timeout: 3000 });
        if (status !== 200) { err(`coding guard: ${data.error || status}`); return 1; }
      } catch (e) {
        if (/approver token/.test(e.message)) throw e;
        // Daemon not running: it is then not writing either, so appending here
        // cannot interleave with it.
        const paths = guardPaths();
        fs.mkdirSync(paths.dir, { recursive: true, mode: 0o700 });
        const { event: ev, ...fields } = body;
        appendAudit(paths.audit, { ...fields, event: `host.${ev}`, via: 'cli' });
      }
      return 0;
    }
    case 'svc': {
      const [verb, ...all] = args;
      if (!verb) { err('usage: coding svc <status|logs|restart|graphify|up|rebuild> [args…] [--why "<reason>"]'); return 64; }
      // --why: the reason the approval page shows for a gated verb (up, rebuild).
      const w = all.indexOf('--why');
      const why = w >= 0 ? all[w + 1] || null : null;
      const rest = w >= 0 ? [...all.slice(0, w), ...all.slice(w + 2)] : all;
      // In a box the box token says who is asking; on the host, the approver token.
      const { status, data } = await call('POST', '/svc', {
        body: { verb, args: rest, session: boxSession(), agent: process.env.CODING_AGENT || null, ...(why ? { why } : {}) },
        auth: process.env.CODING_BOX !== '1',
        timeout: verb === 'rebuild' ? 16 * 60_000 : 90_000,
      });
      if (status !== 200) { err(`coding svc: ${data.error || status}`); return status === 403 ? 3 : 1; }
      for (const r of data.results) {
        if (r.stdout) process.stdout.write(r.stdout);
        if (r.stderr) process.stderr.write(r.stderr);
      }
      return data.code;
    }
    default:
      err('usage: coding guard <status|pending|ask|approve|deny|enroll|factors|audit|note> …   |   coding svc <verb> …');
      return 64;
  }
}

if (isMainEntry(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (e) => {
    err(`coding guard: ${e.cause?.code === 'ECONNREFUSED' ? `daemon not reachable at ${guardUrl()}` : e.message}`);
    process.exit(1);
  });
}
