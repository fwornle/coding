#!/usr/bin/env node
/**
 * coding-guard — the host half of the agent-box guard (port 3035, loopback).
 *
 * Runs as the host user, OUTSIDE the box. It holds what the agent must never
 * hold — the grant signing key and the approver token (lib/guard/home.mjs) —
 * and keeps the audit log. The box reaches it on host.docker.internal:3035.
 *
 *   GET  /health                       liveness + public key fingerprint
 *   GET  /public-key                   PEM (also mounted ro into the box)
 *   POST /requests                     a blocked call files an override request.
 *                                      With a valid { need, why } → pending (page
 *                                      opens); without → draft: nobody is shown
 *                                      it and it cannot be approved. The same
 *                                      rule + session + file still open → that
 *                                      request, not a new one.
 *   POST /requests/:id/ask             { need, why } — the agent explains a draft
 *                                      (checkExplanation) → pending, page opens
 *   GET  /requests[?status=]           list;  GET /requests/:id  one
 *   GET  /approve/:id                  approval page (opened in the host browser —
 *                                      by the guard itself when a box files a new
 *                                      request; CODING_GUARD_OPEN_APPROVALS=off stops it)
 *   POST /approve/:id/options          { scope, minutes } → WebAuthn challenge
 *   POST /approve/:id/verify           { ceremony, response }       → grant
 *   POST /approve/:id/password         { scope, minutes, password } → grant
 *   POST /approve/:id/recovery         { scope, minutes, code }     → grant
 *   POST /requests/:id/deny            anyone may say no
 *   GET  /enroll                 [A#]  factor page (token in the URL fragment)
 *   GET  /factors                      what is enrolled (no secrets)
 *   POST /manage/options|verify|password   prove a factor → management ticket
 *   POST /enroll/options|verify  [A+T] add an authenticator (Touch ID, phone, key)
 *   POST /factors/password       [A+T] set the password
 *   POST /factors/:id/remove     [A+T] drop an authenticator
 *   POST /factors/recovery       [A+T] new recovery codes
 *   GET  /grants?session=              live signed grants for a box session
 *   POST /grants/:id/consume           spend a one-call grant
 *   POST /boxes                  [A]   { session } → { token }: register a box at launch
 *   POST /boxes/release          [A]   { session } — the box exited
 *   POST /svc                    [B]   { verb, args } — lib/guard/svc.mjs
 *   GET  /clipboard[?peek=1]     [B]   the host clipboard's IMAGE, as PNG
 *                                      (box xclip/wl-paste stand-in; never text;
 *                                      every read audited; CODING_GUARD_CLIPBOARD=off
 *                                      turns it off) — lib/guard/clipboard.mjs
 *   GET  /audit                  [A]   tail + chain check
 *   POST /note                   [A]   record a host-side event (e.g. --no-box)
 *
 * Approving needs one of the user's FACTORS (lib/guard/factors.mjs): a WebAuthn
 * authenticator — Touch ID / Windows Hello, a phone passkey via QR, a FIDO2 key
 * — or the password, or a one-time recovery code. The agent can request, never
 * approve: it holds no authenticator, and password / recovery attempts lock
 * out after 5 failures.
 *
 * [B] = the session is the one the box's token was registered for
 *       (`x-coding-box-token`, set by the launcher) — never a session the
 *       request names; a host caller with [A] may name one.
 * [A] = needs `Authorization: Bearer <approver.token>` (0600 in ~/.coding/guard,
 * mounted nowhere). [T] = and, once any factor exists, a management ticket from
 * proving one — so neither the token alone nor a stolen session can add a
 * factor of its own. The very first factor needs only the token.
 *
 * Plan: .planning/guardrail-hardening.md (Phase 1, items 2 and 3).
 */

import { execFile, spawn } from 'node:child_process';
import { openUrl } from '../lib/platform/open-url.mjs';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { guardPaths, ensureGuardHome, guardPort, writeGuardEndpoint } from '../lib/guard/home.mjs';
import { signGrant, SCOPES, expiryFor } from '../lib/guard/grants.mjs';
import { FactorStore } from '../lib/guard/factors.mjs';
import { Ceremonies } from '../lib/guard/ceremonies.mjs';
import { appendAudit, readAudit, verifyAudit } from '../lib/guard/audit.mjs';
import { svcPlan, parsePrograms, SvcError, SERVICES_CONTAINER, GATED_VERBS } from '../lib/guard/svc.mjs';
import { composeSetup } from '../lib/docker/compose.mjs';
import { describePrepared, prepareMounts as prepareComposeMounts } from '../lib/docker/mounts.mjs';
import { peekClipboardImage, readClipboardImage } from '../lib/guard/clipboard.mjs';
import { VcsError, gitRequest, ghPlan, parseRemoteUrl, parseRefs, normaliseRemotes, pinRemotes } from '../lib/guard/vcs.mjs';
import { listenLocal, isAllowedHost } from '../lib/network/local-only.mjs';
import { isMainModule as isMainEntry } from '../lib/utils/esm-cli.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const UI_DIR = path.join(REPO, 'lib', 'guard', 'ui');

/** Static files the pages load — a fixed map, nothing else is served from disk. */
const ASSETS = {
  '/assets/guard-ui.js': [path.join(UI_DIR, 'guard-ui.js'), 'text/javascript'],
  '/assets/guard.css': [path.join(UI_DIR, 'guard.css'), 'text/css'],
  '/assets/webauthn.js': [path.join(REPO, 'node_modules', '@simplewebauthn', 'browser', 'dist', 'bundle', 'index.umd.min.js'), 'text/javascript'],
};
const PAGES = { approve: path.join(UI_DIR, 'approve.html'), enroll: path.join(UI_DIR, 'enroll.html') };
/** No inline script, no framing, nothing from elsewhere: request text is agent-written. */
const CSP = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

const MAX_BODY = 64 * 1024;
/** `/vcs` carries git bundles (base64) both ways. */
const MAX_VCS_BODY = 512 * 1024 * 1024;
const MAX_PENDING = 100;
const MAX_NEW_PER_MINUTE = 30;
const REQUEST_TTL_MS = 24 * 60 * 60 * 1000;
/** A box token outlives any session; the launcher releases it on exit, this catches a crash. */
const BOX_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const FIELD_LIMITS = {
  rule: 200, session: 200, agent: 40, tool: 80, file: 1000, excerpt: 4000, reason: 2000, need: 500, why: 2000, ruleText: 2000,
};

/**
 * Words that carry no reason on their own: an explanation made only of these
 * plus the rule id ("needed to proceed", "required for the task") says
 * nothing the user can check.
 */
const FILLER = new Set(('a an the this that it to for of in on and or is be was are i we need needed needs required require ' +
  'requires necessary must have has do so can cannot can\'t proceed continue task work job rule constraint bypass override ' +
  'exception please allow because here now my our with as by from just only simply').split(' '));

/**
 * The agent's explanation of an override request, or an HttpError saying
 * what is missing. It cannot prove the claim true — the page shows it next to
 * what the rule requires and the content, so the user can check it — but it
 * refuses the shapes that carry no checkable claim at all: empty, too short,
 * the template from the block message, both fields saying the same thing, or
 * nothing but filler words and the rule id.
 */
export function checkExplanation({ need, why } = {}, rule = '') {
  const n = typeof need === 'string' ? need.trim() : '';
  const w = typeof why === 'string' ? why.trim() : '';
  const problems = [];
  if (n.length < 15) problems.push('--need must say in a sentence what this call has to do (at least 15 characters)');
  if (w.length < 40) problems.push('--why must explain, in at least 40 characters, why the rule cannot or should not be followed here');
  if (/<\s*(what|why)\b[^>]*>/i.test(`${n} ${w}`)) problems.push('replace the <what…>/<why…> placeholders with your own words');
  if (n && n.toLowerCase() === w.toLowerCase()) problems.push('--need and --why must say different things');
  const content = w.toLowerCase().replace(String(rule).toLowerCase(), ' ').split(/[^a-z0-9äöüß'-]+/).filter((x) => x.length > 2 && !FILLER.has(x));
  if (w.length >= 40 && content.length < 5) problems.push('--why says nothing the user could check: name the concrete fact (an error, a file, a missing tool) that makes the rule not apply');
  if (problems.length) throw new HttpError(400, `explanation refused: ${problems.join('; ')}`);
  return { need: clip(n, FIELD_LIMITS.need), why: clip(w, FIELD_LIMITS.why) };
}

class HttpError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

function clip(value, max) {
  if (value === undefined || value === null) return null;
  const s = String(value);
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

/** Default docker runner: argv only, never a shell. `env` is merged over the daemon's own. */
function dockerRunner(argv, { timeout = 60_000, env } = {}) {
  return new Promise((resolve) => {
    const opts = { timeout, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8', ...(env ? { env: { ...process.env, ...env } } : {}) };
    execFile('docker', argv, opts, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout, stderr });
    });
  });
}

/**
 * The variables docker-compose.yml REQUIRES (`${CODING_DATA_HOME:?…}`,
 * `${CODING_SCOPE:?…}`, bare `${CODING_REPO}`), resolved exactly as the
 * launcher does (scripts/launch-agent-common.sh _export_data_home): from
 * bin/coding-data-home. The daemon is not started by the launcher, so it has
 * none of them — without this every `svc up`/`rebuild` failed at compose
 * interpolation, after the user had already approved it. Fails closed: a
 * compose step never runs with a guessed data root or tenant.
 */
export function resolveComposeEnv(codingRepo) {
  const bin = path.join(codingRepo, 'bin', 'coding-data-home');
  const ask = (args) => new Promise((resolve, reject) => {
    execFile(bin, args, { timeout: 15_000, encoding: 'utf8' }, (err, stdout) => {
      const out = (stdout || '').trim();
      if (err || !out) reject(new Error(`bin/coding-data-home ${args.join(' ')} failed${err ? `: ${err.message}` : ' (empty)'}`));
      else resolve(out);
    });
  });
  return Promise.all([ask(['--ensure']), ask(['--scope'])])
    .then(([dataHome, scope]) => ({ CODING_REPO: codingRepo, CODING_DATA_HOME: dataHome, CODING_SCOPE: scope }));
}

/**
 * Default runner for host git/gh: argv only, never a shell, never a cwd inside
 * an agent's repo (see lib/guard/vcs.mjs). stdout comes back as a Buffer
 * (bundles); `input` is written to stdin.
 */
export function hostRunner(cmd, argv, { timeout = 10 * 60_000, env = {}, cwd } = {}) {
  return new Promise((resolve) => {
    let child;
    const out = [];
    const err = [];
    let size = 0;
    try {
      child = spawn(cmd, argv, { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      resolve({ code: 127, stdout: Buffer.alloc(0), stderr: String(e.message) });
      return;
    }
    const timer = setTimeout(() => child.kill('SIGTERM'), timeout);
    child.stdout.on('data', (d) => { size += d.length; if (size <= MAX_VCS_BODY) out.push(d); });
    child.stderr.on('data', (d) => err.push(d));
    child.on('error', (e) => { err.push(Buffer.from(`${cmd}: ${e.message}\n`)); });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString('utf8') });
    });
  });
}

/** gh is not on launchd's PATH on a Homebrew Mac. */
function findGh() {
  for (const p of ['/opt/homebrew/bin/gh', '/usr/local/bin/gh', '/usr/bin/gh']) if (fs.existsSync(p)) return p;
  return 'gh';
}

/**
 * The request handler, with every side effect injected so tests can drive it
 * against a temp guard home and a fake docker.
 */
/**
 * Open an approval page in the host user's browser (lib/platform/open-url.mjs:
 * macOS, Windows, WSL via wslview / cmd.exe, Linux xdg-open & co.). Off with
 * CODING_GUARD_OPEN_APPROVALS=off. Only the daemon's main wires this in;
 * createGuard() opens nothing by default, so tests never launch a browser.
 * A failure is logged — the agent still relays the link from its message.
 */
export function openApprovalPage(url, env = process.env, open = openUrl) {
  if (env.CODING_GUARD_OPEN_APPROVALS === 'off') return false;
  open(url, { env }).then((r) => {
    if (!r.ok) process.stderr.write(`coding-guard: could not open ${url} in a browser (tried: ${r.tried.join(', ') || 'nothing for this platform'})\n`);
  }, () => {});
  return true;
}

export function createGuard({
  paths = guardPaths(), runDocker = dockerRunner, now = () => Date.now(), codingRepo = REPO, port = guardPort(),
  clipboard = { peek: peekClipboardImage, read: readClipboardImage },
  clipboardEnabled = () => process.env.CODING_GUARD_CLIPBOARD !== 'off',
  runHost = hostRunner, ghPath = findGh(), composeEnv = () => resolveComposeEnv(codingRepo),
  composeGpu = () => composeSetup(codingRepo),
  prepareMounts = (fileArgs, env) => prepareComposeMounts({ fileArgs, codingRepo, env: { ...process.env, ...env } }),
  openApproval = () => {},
} = {}) {
  const keys = ensureGuardHome(paths);
  writeGuardEndpoint(paths, port);
  const pageOrigin = `http://localhost:${port}`;
  const ownOrigins = new Set([pageOrigin, `http://127.0.0.1:${port}`, `http://[::1]:${port}`]);
  const factors = new FactorStore(paths.dir, { now });
  const ceremonies = new Ceremonies(factors, { origins: [pageOrigin], now });
  const fingerprint = createHash('sha256').update(keys.publicPem).digest('hex').slice(0, 16);
  const tokenBuf = Buffer.from(keys.token);
  let state = { requests: {}, grants: {}, boxes: {}, vcsPins: {} };
  try {
    state = { ...state, ...JSON.parse(fs.readFileSync(paths.state, 'utf8')) };
  } catch { /* first start, or unreadable: start empty — grants are re-requestable */ }
  const recent = [];

  const audit = (event) => appendAudit(paths.audit, event, { now: now() });
  const save = () => {
    const tmp = `${paths.state}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, paths.state);
  };
  const prune = () => {
    const t = now();
    for (const [id, g] of Object.entries(state.grants)) if (g.payload.exp <= t || g.consumed) delete state.grants[id];
    for (const [id, r] of Object.entries(state.requests)) if (t - r.created > REQUEST_TTL_MS) delete state.requests[id];
    for (const [h, b] of Object.entries(state.boxes)) if (t - b.created > BOX_TTL_MS) delete state.boxes[h];
  };
  const tokenHash = (tok) => createHash('sha256').update(String(tok)).digest('hex');

  /** Approver token. `page`: the guard's own pages may send it (enrolment). */
  function authorize(req, { page = false } = {}) {
    if (req.headers.origin && !(page && ownOrigins.has(req.headers.origin))) {
      throw new HttpError(403, 'this route does not accept browser requests');
    }
    const m = /^Bearer (.+)$/.exec(req.headers.authorization || '');
    const given = Buffer.from(m ? m[1].trim() : '');
    if (given.length !== tokenBuf.length || !timingSafeEqual(given, tokenBuf)) {
      throw new HttpError(401, 'approver token required (only the host user has it: coding guard approve …)');
    }
  }

  const isApprover = (req) => {
    try { authorize(req); return true; } catch { return false; }
  };

  /**
   * The session a `/svc` call acts for. From a box: the session its launcher
   * registered with the box's token — a box that could name a session could
   * spend another box's `svc:<verb>` grant. From the host (approver token): the
   * session it names, else its own.
   */
  function svcSession(req, body) {
    const tok = req.headers['x-coding-box-token'];
    if (tok) {
      const box = state.boxes[tokenHash(tok)];
      if (!box) throw new HttpError(401, 'unknown box token (the box was not registered, or has exited)');
      if (body.session && body.session !== box.session) {
        audit({ event: 'svc.refused', verb: clip(body.verb, 40), session: box.session, error: `named another session: ${clip(body.session, 80)}` });
        throw new HttpError(403, 'a box acts only for its own session');
      }
      return box.session;
    }
    if (isApprover(req)) return typeof body.session === 'string' && body.session ? body.session : 'host';
    throw new HttpError(401, 'box token required (set by the box launcher as CODING_GUARD_BOX_TOKEN)');
  }

  /** Token, plus — once anything is enrolled — a ticket from proving a factor. */
  function authorizeManage(req, body) {
    authorize(req, { page: true });
    if (factors.hasFactors() && !ceremonies.checkTicket(body.ticket)) {
      throw new HttpError(401, 'prove an enrolled factor first (management ticket missing or expired)');
    }
  }

  function pendingRequest(id) {
    const r = state.requests[id];
    if (!r) throw new HttpError(404, 'no such request');
    if (r.status === 'draft') throw new HttpError(409, 'the agent has not explained this request, so there is nothing to approve');
    if (r.status !== 'pending') throw new HttpError(409, `request is already ${r.status}`);
    return r;
  }

  function checkScope(body) {
    const scope = body.scope || 'call';
    if (!SCOPES.includes(scope)) throw new HttpError(400, `scope must be one of: ${SCOPES.join(', ')}`);
    try {
      expiryFor(scope, { minutes: body.minutes });
    } catch (err) {
      throw new HttpError(400, err.message);
    }
    return { scope, minutes: scope === 'minutes' ? Number(body.minutes) : undefined };
  }

  /** The one place a grant is made — after a factor has been proven. */
  function approve(r, { scope, minutes }, via) {
    const grant = signGrant(r, { scope, minutes, privatePem: keys.privatePem, now: now() });
    state.grants[grant.payload.id] = grant;
    Object.assign(r, { status: 'approved', decided: now(), grant: grant.payload.id, via });
    save();
    audit({ event: 'request.approved', request: r.id, rule: r.rule, session: r.session, scope, grant: grant.payload.id, exp: grant.payload.exp, via });
    return { request: r, grant };
  }

  /** Password / recovery code: guessable, so locked out after repeated failures. */
  function secretFactor(kind, value, context) {
    let ok;
    try {
      ok = kind === 'password' ? factors.checkPassword(value) : factors.useRecoveryCode(value);
    } catch (err) {
      audit({ event: 'factor.locked', kind, ...context });
      throw new HttpError(429, err.message);
    }
    if (!ok) {
      audit({ event: 'factor.failed', kind, ...context });
      throw new HttpError(401, `wrong ${kind === 'password' ? 'password' : 'recovery code'}`);
    }
    if (kind === 'recovery') audit({ event: 'factor.recovery-used', left: factors.summary().recoveryLeft, ...context });
  }

  /** Show the user a request: its page opens (not for a retry of a pending one). Opening grants nothing. */
  function present(r) {
    if (r.source !== 'agent') return;
    try { openApproval(r.approve); } catch { /* the link in the error still works */ }
  }

  /** A draft becomes a request the user sees, once the agent has explained it. */
  function ask(r, body) {
    if (r.status !== 'draft') throw new HttpError(409, `request is already ${r.status}${r.status === 'pending' ? ` — the user decides at ${r.approve}` : ''}`);
    const { need, why } = checkExplanation(body, r.rule);
    Object.assign(r, { status: 'pending', need, why, asked: now() });
    save();
    audit({ event: 'request.asked', request: r.id, rule: r.rule, session: r.session, need, why });
    present(r);
    return r;
  }

  /**
   * `explain`: the request comes from outside (POST /requests) and must carry
   * the agent's { need, why } to reach the user; without them it is filed as
   * a draft. The guard's own requests (svc, vcs) state their reason themselves.
   */
  function newRequest(body, source = 'agent', { explain = false } = {}) {
    // A blocked agent retries; one decision per rule + session + file is enough.
    const file = clip(body.file, FIELD_LIMITS.file);
    const open = Object.values(state.requests).find((r) => (r.status === 'pending' || r.status === 'draft')
      && r.rule === clip(body.rule, FIELD_LIMITS.rule) && r.session === clip(body.session, FIELD_LIMITS.session) && r.file === file);
    if (open) return open.status === 'draft' && explain && (body.need || body.why) ? ask(open, body) : open;
    const explanation = explain && (body.need || body.why) ? checkExplanation(body, body.rule) : null;
    const t = now();
    while (recent.length && t - recent[0] > 60_000) recent.shift();
    const pending = Object.values(state.requests).filter((r) => r.status === 'pending').length;
    if (recent.length >= MAX_NEW_PER_MINUTE || pending >= MAX_PENDING) {
      throw new HttpError(429, 'too many override requests');
    }
    for (const key of ['rule', 'session']) {
      if (typeof body[key] !== 'string' || !body[key].trim()) throw new HttpError(400, `${key} required`);
    }
    recent.push(t);
    const id = randomBytes(6).toString('hex');
    const status = explain && !explanation ? 'draft' : 'pending';
    const r = { id, status, created: t, source, approve: `${pageOrigin}/approve/${id}` };
    for (const [key, max] of Object.entries(FIELD_LIMITS)) r[key] = clip(body[key], max);
    if (explain) {
      // An agent's own `reason` field is not an explanation; need + why are.
      r.reason = null;
      Object.assign(r, explanation ?? { need: null, why: null });
    }
    state.requests[r.id] = r;
    save();
    audit({ event: 'request.created', request: r.id, status, rule: r.rule, session: r.session, agent: r.agent, file: r.file, reason: r.reason, need: r.need, why: r.why });
    if (status === 'pending') present(r);
    return r;
  }

  function liveGrants(session) {
    prune();
    return Object.values(state.grants).filter((g) => g.payload.session === session);
  }

  async function runSvc(body, session) {
    const { verb, args = [] } = body;
    let programs = [];
    if (verb === 'logs' || verb === 'restart') {
      const res = await runDocker(['exec', SERVICES_CONTAINER, 'supervisorctl', 'status']);
      programs = parsePrograms(res.stdout || '');
    }
    // up/rebuild act on the compose files: decide GPU passthrough and the torch
    // build here, on the host (lib/docker/compose.mjs), before asking for
    // approval — a bad CODING_GPU is refused rather than approved and failed.
    let gpuSetup = null;
    if (GATED_VERBS.includes(verb)) {
      try {
        gpuSetup = await composeGpu();
      } catch (err) {
        audit({ event: 'svc.env_failed', verb, session, error: err.message });
        throw new HttpError(500, `cannot decide the compose files: ${err.message}`);
      }
    }
    let plan;
    try {
      plan = svcPlan(verb, args, { programs, codingRepo, composeFileArgs: gpuSetup?.fileArgs });
    } catch (err) {
      if (err instanceof SvcError) {
        audit({ event: 'svc.refused', verb: clip(verb, 40), args: args.map?.((a) => clip(a, 200)), session, error: err.message });
        throw new HttpError(400, err.message);
      }
      throw err;
    }
    if (plan.gated) {
      const rule = `svc:${verb}`;
      const grant = liveGrants(session).find((g) => g.payload.rule === rule);
      if (!grant) {
        const r = newRequest({ rule, session, agent: body.agent, tool: 'svc', reason: body.reason ?? `coding svc ${verb}` });
        throw new HttpError(403, `'${verb}' needs your approval: ${r.approve}`, { request: r });
      }
      if (grant.payload.scope === 'call') grant.consumed = now();
      save();
    }
    // Compose steps need the launcher's environment (resolveComposeEnv).
    let env;
    if (plan.steps.some((argv) => argv[0] === 'compose')) {
      try {
        env = { ...(await composeEnv()), ...(gpuSetup?.env ?? {}) };
      } catch (err) {
        audit({ event: 'svc.env_failed', verb, session, error: err.message });
        throw new HttpError(500, `cannot resolve the compose environment: ${err.message}`);
      }
    }
    // Before compose creates the container, make its bind sources exist and
    // owned by the user (lib/docker/mounts.mjs) — the same step coding-compose
    // runs. Never blocks: what it cannot fix is audited and `up` reports it.
    if (plan.steps.some((argv) => argv[0] === 'compose' && argv.includes('up'))) {
      try {
        const prepared = await prepareMounts(gpuSetup?.fileArgs ?? ['-f', path.join(codingRepo, 'docker', 'docker-compose.yml')], env);
        const lines = describePrepared(prepared);
        if (lines.length) audit({ event: 'svc.mounts', verb, session, lines });
      } catch (err) {
        audit({ event: 'svc.mounts_failed', verb, session, error: err.message });
      }
    }
    const results = [];
    for (const argv of plan.steps) {
      const res = await runDocker(argv, { timeout: verb === 'rebuild' ? 15 * 60_000 : 60_000, ...(argv[0] === 'compose' ? { env } : {}) });
      results.push({ argv: ['docker', ...argv], ...res });
      if (res.code !== 0) break;
    }
    const code = results.find((r) => r.code !== 0)?.code ?? 0;
    audit({ event: 'svc.run', verb, args, session, code });
    return { verb, code, results };
  }

  /**
   * git/gh for the box (lib/guard/vcs.mjs). The url must be pinned for the
   * box's workspace, or approved (`vcs:remote <url>`) — then it is pinned.
   */
  function requireGrant(session, rule, agent, reason, excerpt) {
    const grant = liveGrants(session).find((g) => g.payload.rule === rule);
    if (!grant) {
      const r = newRequest({ rule, session, agent, tool: 'vcs', reason, excerpt });
      throw new HttpError(403, `${reason} needs your approval: ${r.approve}`, { request: r });
    }
    if (grant.payload.scope === 'call') grant.consumed = now();
    save();
  }

  function checkPinned(req, session, remote, agent) {
    if (!req.headers['x-coding-box-token']) return; // the host user (approver token)
    const box = Object.values(state.boxes).find((b) => b.session === session);
    const pins = (box?.workspace && state.vcsPins?.[box.workspace]) || [];
    if (pins.includes(remote.url)) return;
    requireGrant(session, `vcs:remote ${remote.url}`, agent, `using the new remote ${remote.url}`);
    if (box?.workspace) {
      state.vcsPins[box.workspace] = [...pins, remote.url];
      save();
      audit({ event: 'vcs.pinned', workspace: box.workspace, remotes: [remote.url], session });
    }
  }

  const vcsDir = path.join(paths.dir, 'vcs');
  const git = (argv, opts) => runHost('git', ['-c', 'core.hooksPath=/dev/null', ...argv], opts);
  const text = (r) => (Buffer.isBuffer(r.stdout) ? r.stdout.toString('utf8') : String(r.stdout || ''));

  /** The daemon's own bare mirror of `url`, fetched up to date. */
  async function mirrorOf(url) {
    const dir = path.join(vcsDir, `${createHash('sha256').update(url).digest('hex').slice(0, 20)}.git`);
    if (!fs.existsSync(path.join(dir, 'HEAD'))) {
      fs.mkdirSync(vcsDir, { recursive: true, mode: 0o700 });
      const init = await git(['init', '-q', '--bare', dir]);
      if (init.code !== 0) throw new HttpError(500, `cannot create the mirror: ${init.stderr}`);
    }
    const f = await git(['-C', dir, 'fetch', '-q', '--prune', '--no-write-fetch-head', url, '+refs/heads/*:refs/heads/*', '+refs/tags/*:refs/tags/*']);
    return { dir, fetch: f };
  }

  async function runVcs(req, body) {
    const session = svcSession(req, body);
    const tool = body.tool;
    try {
      if (tool === 'gh') {
        const remote = parseRemoteUrl(body.url);
        const plan = ghPlan(body.args, remote);
        checkPinned(req, session, remote, body.agent);
        // The page shows what will run, not only the rule: the rule is the
        // grant's scope, the command is what this approval is for.
        const command = `GH_REPO=${plan.env.GH_REPO} gh ${plan.argv.join(' ')}`;
        if (plan.gated) requireGrant(session, plan.rule, body.agent, `gh ${plan.rule.slice(3)}`, command);
        // An elevated call runs outside the vocabulary, so in a directory that
        // holds nothing — whatever gh reads or writes relative to it is empty.
        const cwd = plan.elevated ? fs.mkdtempSync(path.join(os.tmpdir(), 'coding-guard-gh-')) : vcsDir;
        try {
          const r = await runHost(ghPath, plan.argv, { env: plan.env, cwd, timeout: 5 * 60_000 });
          audit({ event: 'vcs.gh', args: plan.argv.map((a) => clip(a, 200)), repo: plan.env.GH_REPO, rule: plan.rule, elevated: plan.elevated, session, code: r.code });
          return { code: r.code, stdout: text(r), stderr: r.stderr };
        } finally {
          if (plan.elevated) fs.rmSync(cwd, { recursive: true, force: true });
        }
      }
      if (tool !== 'git') throw new VcsError("tool must be 'git' or 'gh'");
      const op = gitRequest(body);
      checkPinned(req, session, op.remote, body.agent);
      const url = op.remote.url;
      if (op.op === 'ls-remote') {
        const r = await git(['ls-remote', ...(op.heads ? ['--heads'] : []), ...(op.tags ? ['--tags'] : []), url, ...op.patterns], { cwd: vcsDir });
        audit({ event: 'vcs.ls-remote', url, session, code: r.code });
        return { code: r.code, stdout: text(r), stderr: r.stderr };
      }
      const { dir, fetch } = await mirrorOf(url);
      if (op.op === 'fetch') {
        if (fetch.code !== 0) return { code: fetch.code, stdout: '', stderr: fetch.stderr };
        const refs = parseRefs(text(await git(['-C', dir, 'for-each-ref', '--format=%(objectname) %(refname)', 'refs/heads', 'refs/tags'])));
        let have = [];
        if (op.have.length) {
          const known = await Promise.all(op.have.map((s) => git(['-C', dir, 'cat-file', '-e', `${s}^{commit}`])));
          have = op.have.filter((_, i) => known[i].code === 0);
        }
        const tmp = path.join(vcsDir, `out-${randomBytes(6).toString('hex')}.bundle`);
        const b = await git(['-C', dir, 'bundle', 'create', '-q', tmp, '--branches', '--tags', ...(have.length ? ['--not', ...have] : [])]);
        let bundle = null;
        if (b.code === 0 && fs.existsSync(tmp)) bundle = fs.readFileSync(tmp).toString('base64');
        fs.rmSync(tmp, { force: true });
        audit({ event: 'vcs.fetch', url, session, refs: refs.length, bytes: bundle ? bundle.length : 0 });
        return { code: 0, refs, bundle, stderr: fetch.stderr };
      }
      // push
      if (op.bundle) {
        const tmp = path.join(vcsDir, `in-${randomBytes(6).toString('hex')}.bundle`);
        fs.writeFileSync(tmp, Buffer.from(op.bundle, 'base64'), { mode: 0o600 });
        const u = await git(['-C', dir, 'bundle', 'unbundle', tmp]);
        fs.rmSync(tmp, { force: true });
        if (u.code !== 0) {
          return { code: u.code, stdout: '', stderr: `the box's bundle does not apply to the remote's history (${u.stderr.trim()})`, retryFull: true };
        }
      }
      const r = await git(['-C', dir, 'push', '--porcelain', url, `${op.sha}:refs/heads/${op.branch}`]);
      if (r.code === 0) await git(['-C', dir, 'update-ref', `refs/heads/${op.branch}`, op.sha]);
      audit({ event: 'vcs.push', url, branch: op.branch, sha: op.sha, session, code: r.code });
      return { code: r.code, stdout: text(r), stderr: r.stderr };
    } catch (err) {
      if (err instanceof VcsError) {
        audit({ event: 'vcs.refused', tool: clip(tool, 10), session, error: err.message });
        throw new HttpError(400, err.message);
      }
      throw err;
    }
  }

  /**
   * The box's image paste (docker/agent-box/clipboard/clipboard-shim.mjs).
   * Box token only — the agent can call this, so it serves images and never
   * text, and audits every read so an uninvited one is visible.
   */
  async function readClipboard(req, url) {
    if (req.headers.origin) throw new HttpError(403, 'this route does not accept browser requests');
    const session = svcSession(req, {});
    if (!clipboardEnabled()) throw new HttpError(403, 'the clipboard bridge is off on this host (CODING_GUARD_CLIPBOARD=off)');
    if (url.searchParams.get('peek') === '1') return { image: (await clipboard.peek()) ? 'image/png' : null };
    let png;
    try {
      png = await clipboard.read();
    } catch (err) {
      audit({ event: 'clipboard.refused', session, error: clip(err.message, 200) });
      throw new HttpError(413, err.message);
    }
    audit({ event: 'clipboard.read', session, bytes: png?.length ?? 0 });
    return png ? { image: 'image/png', data: png.toString('base64') } : { image: null };
  }

  async function route(req, url, body) {
    const parts = url.pathname.split('/').filter(Boolean);
    const m = req.method;

    if (m === 'GET' && url.pathname === '/health') return { ok: true, fingerprint, pid: process.pid };
    if (m === 'GET' && url.pathname === '/public-key') return { pem: keys.publicPem, fingerprint };

    if (parts[0] === 'requests') {
      if (parts.length === 1 && m === 'POST') return { request: newRequest(body, 'agent', { explain: true }) };
      if (parts.length === 1 && m === 'GET') {
        prune();
        const status = url.searchParams.get('status');
        return { requests: Object.values(state.requests).filter((r) => !status || r.status === status) };
      }
      const r = state.requests[parts[1]];
      if (!r) throw new HttpError(404, 'no such request');
      if (parts.length === 2 && m === 'GET') {
        return { request: r, grant: r.grant ? state.grants[r.grant] ?? null : null };
      }
      if (parts.length === 3 && m === 'POST' && parts[2] === 'ask') return { request: ask(r, body) };
      if (parts.length === 3 && m === 'POST' && parts[2] === 'deny') {
        if (r.status === 'draft') throw new HttpError(409, 'the agent has not asked for this yet');
        const pending = pendingRequest(r.id);
        pending.status = 'denied';
        pending.decided = now();
        save();
        audit({ event: 'request.denied', request: r.id, rule: r.rule, session: r.session });
        return { request: pending };
      }
    }

    if (parts[0] === 'approve' && parts.length === 3 && m === 'POST') {
      const r = pendingRequest(parts[1]);
      const ctx = { request: r.id, rule: r.rule };
      if (parts[2] === 'options') {
        const scope = checkScope(body);
        try {
          return await ceremonies.authOptions({ kind: 'approve', request: r.id, ...scope });
        } catch (err) {
          throw new HttpError(400, err.message);
        }
      }
      if (parts[2] === 'verify') {
        let proof;
        try {
          proof = await ceremonies.authVerify(body.ceremony, body.response);
        } catch (err) {
          audit({ event: 'factor.failed', kind: 'webauthn', ...ctx, error: clip(err.message, 200) });
          throw new HttpError(401, err.message);
        }
        if (proof.purpose.kind !== 'approve' || proof.purpose.request !== r.id) {
          throw new HttpError(400, 'that proof was issued for something else');
        }
        return approve(r, proof.purpose, `webauthn:${proof.credential.slice(0, 12)}`);
      }
      if (parts[2] === 'password' || parts[2] === 'recovery') {
        if (parts[2] === 'password' && !factors.data.password) throw new HttpError(400, 'no password set');
        const scope = checkScope(body);
        secretFactor(parts[2], parts[2] === 'password' ? body.password : body.code, ctx);
        return approve(r, scope, parts[2]);
      }
    }

    if (m === 'GET' && url.pathname === '/factors') return { factors: factors.summary() };

    if (parts[0] === 'manage' && parts.length === 2 && m === 'POST') {
      if (parts[1] === 'options') {
        try {
          return await ceremonies.authOptions({ kind: 'manage' });
        } catch (err) {
          throw new HttpError(400, err.message);
        }
      }
      if (parts[1] === 'verify') {
        let proof;
        try {
          proof = await ceremonies.authVerify(body.ceremony, body.response);
        } catch (err) {
          audit({ event: 'factor.failed', kind: 'webauthn', purpose: 'manage', error: clip(err.message, 200) });
          throw new HttpError(401, err.message);
        }
        if (proof.purpose.kind !== 'manage') throw new HttpError(400, 'that proof was issued for something else');
        return { ticket: ceremonies.issueTicket() };
      }
      if (parts[1] === 'password' || parts[1] === 'recovery') {
        secretFactor(parts[1], parts[1] === 'password' ? body.password : body.code, { purpose: 'manage' });
        return { ticket: ceremonies.issueTicket() };
      }
    }

    if (parts[0] === 'enroll' && parts.length === 2 && m === 'POST') {
      authorizeManage(req, body);
      if (parts[1] === 'options') {
        return ceremonies.enrollOptions({ kind: body.kind, label: clip(body.label, 60) });
      }
      if (parts[1] === 'verify') {
        const first = !factors.hasFactors();
        let cred;
        try {
          cred = await ceremonies.enrollVerify(body.ceremony, body.response);
        } catch (err) {
          throw new HttpError(400, err.message);
        }
        audit({ event: 'factor.enrolled', kind: cred.kind, label: cred.label, credential: cred.id.slice(0, 12) });
        return { credential: { id: cred.id, kind: cred.kind, label: cred.label }, recoveryCodes: first ? firstRecovery() : undefined };
      }
    }

    if (parts[0] === 'factors' && m === 'POST') {
      authorizeManage(req, body);
      if (parts[1] === 'password' && parts.length === 2) {
        const first = !factors.hasFactors();
        try {
          factors.setPassword(body.password);
        } catch (err) {
          throw new HttpError(400, err.message);
        }
        audit({ event: 'factor.enrolled', kind: 'password' });
        return { password: true, recoveryCodes: first ? firstRecovery() : undefined };
      }
      if (parts[1] === 'recovery' && parts.length === 2) {
        audit({ event: 'factor.recovery-regenerated' });
        return { recoveryCodes: factors.newRecoveryCodes() };
      }
      if (parts.length === 3 && parts[2] === 'remove') {
        const remaining = factors.data.credentials.length - 1 + (factors.data.password ? 1 : 0);
        if (remaining < 1) throw new HttpError(409, 'refusing to remove the last factor — enrol another first');
        if (!factors.removeCredential(parts[1])) throw new HttpError(404, 'no such authenticator');
        audit({ event: 'factor.removed', credential: parts[1].slice(0, 12) });
        return { factors: factors.summary() };
      }
    }

    if (parts[0] === 'grants') {
      if (parts.length === 1 && m === 'GET') {
        const session = url.searchParams.get('session');
        if (!session) throw new HttpError(400, 'session required');
        return { grants: liveGrants(session) };
      }
      if (parts.length === 3 && parts[2] === 'consume' && m === 'POST') {
        const g = state.grants[parts[1]];
        if (!g || g.payload.session !== body.session) throw new HttpError(404, 'no such grant for this session');
        if (g.payload.scope === 'call') {
          g.consumed = now();
          save();
          audit({ event: 'grant.consumed', grant: g.payload.id, rule: g.payload.rule, session: g.payload.session });
        }
        return { grant: g };
      }
    }

    if (parts[0] === 'boxes' && m === 'POST') {
      authorize(req);
      const session = body.session;
      if (typeof session !== 'string' || !/^[A-Za-z0-9_.-]{1,120}$/.test(session)) throw new HttpError(400, 'session required');
      if (parts.length === 1) {
        const tok = randomBytes(32).toString('base64url');
        const box = { session, created: now() };
        if (typeof body.workspace === 'string' && path.isAbsolute(body.workspace)) {
          box.workspace = body.workspace;
          const listed = Array.isArray(body.remotes) ? body.remotes.slice(0, 200) : [];
          const reported = normaliseRemotes(listed, typeof listed[0] === 'string' ? listed[0] : null);
          const { pins, added, unpinned } = pinRemotes(state.vcsPins || {}, box.workspace, reported);
          state.vcsPins = pins;
          if (added.length) audit({ event: 'vcs.pinned', workspace: box.workspace, remotes: added });
          if (unpinned.length) audit({ event: 'vcs.unpinned', workspace: box.workspace, remotes: unpinned, session });
        }
        state.boxes[tokenHash(tok)] = box;
        save();
        audit({ event: 'box.registered', session, ...(box.workspace ? { workspace: box.workspace } : {}) });
        return { token: tok };
      }
      if (parts.length === 2 && parts[1] === 'release') {
        let released = 0;
        for (const [h, b] of Object.entries(state.boxes)) if (b.session === session) { delete state.boxes[h]; released++; }
        save();
        audit({ event: 'box.released', session, released });
        return { released };
      }
    }
    if (m === 'POST' && url.pathname === '/svc') return runSvc(body, svcSession(req, body));
    if (m === 'POST' && url.pathname === '/vcs') return runVcs(req, body);
    if (m === 'GET' && url.pathname === '/clipboard') return readClipboard(req, url);

    if (m === 'GET' && url.pathname === '/audit') {
      authorize(req);
      const limit = Math.min(Number(url.searchParams.get('limit')) || 50, 1000);
      return { chain: verifyAudit(paths.audit), entries: readAudit(paths.audit, { limit }) };
    }
    if (m === 'POST' && url.pathname === '/note') {
      authorize(req);
      if (typeof body.event !== 'string' || !/^[a-z][a-z0-9.-]{0,60}$/.test(body.event)) throw new HttpError(400, 'event required');
      const fields = {};
      for (const [k, v] of Object.entries(body)) if (k !== 'event') fields[k] = clip(v, 1000);
      return { entry: audit({ ...fields, event: `host.${body.event}` }) };
    }

    throw new HttpError(404, 'not found');
  }

  /** Recovery codes come with the FIRST factor, unless a set already exists. */
  function firstRecovery() {
    if (factors.summary().recoveryLeft > 0) return undefined;
    audit({ event: 'factor.recovery-regenerated' });
    return factors.newRecoveryCodes();
  }

  /** Pages and their assets. Returns true when it answered. */
  function servePage(req, res, url) {
    if (req.method !== 'GET') return false;
    let file;
    let type = 'text/html; charset=utf-8';
    if (ASSETS[url.pathname]) [file, type] = ASSETS[url.pathname];
    else if (/^\/approve\/[0-9a-f]{12}$/.test(url.pathname)) file = PAGES.approve;
    else if (url.pathname === '/enroll' || url.pathname === '/') file = PAGES.enroll;
    else return false;
    // WebAuthn needs a domain: 127.0.0.1 / [::1] page loads move to localhost.
    if (type.startsWith('text/html') && !/^localhost(:|$)/.test(req.headers.host || '')) {
      res.writeHead(302, { location: `${pageOrigin}${url.pathname}${url.search}` });
      res.end();
      return true;
    }
    res.writeHead(200, {
      'content-type': type, 'cache-control': 'no-store', 'content-security-policy': CSP,
      'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
    });
    res.end(fs.readFileSync(file));
    return true;
  }

  async function handler(req, res) {
    const send = (status, obj) => {
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(obj));
    };
    try {
      if (!isAllowedHost(req.headers.host)) throw new HttpError(403, 'forbidden host');
      if (req.headers.origin && req.method !== 'GET' && !ownOrigins.has(req.headers.origin)) {
        throw new HttpError(403, 'forbidden origin');
      }
      const pageUrl = new URL(req.url, 'http://guard.local');
      if (servePage(req, res, pageUrl)) return;
      const limit = req.method === 'POST' && pageUrl.pathname === '/vcs' ? MAX_VCS_BODY : MAX_BODY;
      const chunks = [];
      let length = 0;
      for await (const chunk of req) {
        length += chunk.length;
        if (length > limit) throw new HttpError(413, 'body too large');
        chunks.push(chunk);
      }
      const raw = Buffer.concat(chunks).toString('utf8');
      let body = {};
      if (raw) {
        try { body = JSON.parse(raw); } catch { throw new HttpError(400, 'invalid JSON'); }
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'JSON object expected');
      }
      const url = new URL(req.url, 'http://guard.local');
      const status = req.method === 'POST' && url.pathname === '/requests' ? 201 : 200;
      send(status, await route(req, url, body));
    } catch (err) {
      if (err instanceof HttpError) send(err.status, { error: err.message, ...err.extra });
      else send(500, { error: 'internal error' });
    }
  }

  return { handler, fingerprint, audit, factors, ceremonies, pageOrigin };
}

if (isMainEntry(import.meta.url)) {
  const port = guardPort();
  const guard = createGuard({ port, openApproval: openApprovalPage });
  const server = listenLocal(guard.handler, port, (addrs) => {
    guard.audit({ event: 'daemon.start', pid: process.pid, port, fingerprint: guard.fingerprint });
    process.stdout.write(`coding-guard listening on ${addrs.join(', ')}:${port} (key ${guard.fingerprint})\n`);
  });
  server.on('error', (err) => {
    process.stderr.write(`coding-guard: ${err.message}\n`);
    process.exit(1);
  });
  for (const sig of ['SIGTERM', 'SIGINT']) {
    process.on(sig, () => server.close(() => process.exit(0)));
  }
}
