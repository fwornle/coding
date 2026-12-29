#!/usr/bin/env node
/**
 * coding agent box — one login, a home per project.
 *
 * Every project has its own home volume, so nothing an agent leaves in one
 * project's home (settings, shell files, plugins) reaches another project's
 * box. Only the Claude login is shared, and only its known fields: this copies
 * them between the home and the login volume, the later expiry wins. Claude
 * refreshes its token now and then, which retires the old one, so the copy runs
 * all the time (--watch) and not only at start.
 *
 * A link would be simpler, but Claude replaces the file when it writes it, and
 * refuses to trust one that is a symlink.
 *
 *   login-sync.mjs --home <dir> --login <dir> [--watch] [--chown uid:gid]
 */

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const read = (f) => {
  try {
    if (!fs.lstatSync(f).isFile()) return null;
    const j = JSON.parse(fs.readFileSync(f, 'utf8'));
    return j && typeof j === 'object' && !Array.isArray(j) ? j : null;
  } catch { return null; }
};

const plain = (v) => ['string', 'number', 'boolean'].includes(typeof v) || (Array.isArray(v) && v.every((x) => typeof x === 'string'));
const FIELDS = ['accessToken', 'refreshToken', 'expiresAt', 'refreshTokenExpiresAt', 'scopes', 'subscriptionType', 'rateLimitTier', 'clientId'];
const ACCOUNT = ['accountUuid', 'emailAddress', 'organizationUuid', 'organizationName', 'organizationRole', 'workspaceRole', 'displayName', 'billingType'];

/** The listed fields of `o` that hold plain values, or null when there are none. */
export function pick(o, keys) {
  const out = {};
  for (const k of keys) if (o && Object.hasOwn(o, k) && plain(o[k])) out[k] = o[k];
  return Object.keys(out).length ? out : null;
}

function write(file, value, owner) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600, flag: 'wx' });
  if (owner) fs.chownSync(tmp, owner.uid, owner.gid);
  fs.renameSync(tmp, file);
}

const expiry = (oauth) => (oauth?.accessToken ? Number(oauth.expiresAt) || 0 : -1);

/**
 * One pass. `account`: also give the home the account when it has none; only
 * before Claude starts, because Claude rewrites ~/.claude.json while it runs.
 * Returns 'home' or 'login' (the side that was written), or null.
 */
export function sync({ home, login, owner = null, account = false }) {
  const credFile = path.join(home, '.claude', '.credentials.json');
  const stateFile = path.join(home, '.claude.json');
  const sharedFile = path.join(login, 'claude.json');
  const cred = read(credFile);
  const shared = read(sharedFile);
  const mine = pick(cred?.claudeAiOauth, FIELDS);
  const theirs = pick(shared?.claudeAiOauth, FIELDS);
  const state = read(stateFile);
  const wrote = expiry(mine) > expiry(theirs) ? 'login' : expiry(theirs) > expiry(mine) ? 'home' : null;
  if (wrote === 'login') {
    write(sharedFile, { claudeAiOauth: mine, oauthAccount: pick(state?.oauthAccount, ACCOUNT) ?? pick(shared?.oauthAccount, ACCOUNT) ?? undefined }, owner);
  } else if (wrote === 'home') {
    write(credFile, { ...cred, claudeAiOauth: theirs }, owner);
  }
  const known = pick(shared?.oauthAccount, ACCOUNT);
  // A state file that exists but does not parse is left alone.
  if (account && known && !state?.oauthAccount && (state || !fs.existsSync(stateFile))) write(stateFile, { ...state, oauthAccount: known }, owner);
  return wrote;
}

const isMain = () => { try { return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } };
if (isMain()) {
  const at = (flag) => { const i = process.argv.indexOf(flag); return i > 0 ? process.argv[i + 1] : null; };
  const [uid, gid] = (at('--chown') || '').split(':').map(Number);
  const opts = { home: at('--home'), login: at('--login'), owner: at('--chown') ? { uid, gid } : null };
  if (!opts.home || !opts.login) { process.stderr.write('login-sync: --home and --login are required\n'); process.exit(64); }
  let last = '';
  const pass = (account) => {
    try { sync({ ...opts, account }); last = ''; } catch (err) {
      if (err.message !== last) process.stderr.write(`login-sync: ${err.message}\n`);
      last = err.message;
      return false;
    }
    return true;
  };
  if (process.argv.includes('--watch')) setInterval(() => pass(false), 2000);
  else process.exit(pass(true) ? 0 : 1);
}
