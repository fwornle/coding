/**
 * align doctor — the install check: is everything this machine needs for the
 * given config there? Without a config it checks the basics only.
 *
 * Each check is { name, status: ok | warn | fail, detail }. fail = a step the
 * config uses cannot run; warn = it can, but not the way configured (e.g. no
 * LLM proxy: `align check` needs --emit-prompts / --answers instead).
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { proxyBaseUrl } from '../llm/proxy-complete.mjs';

const MIN_NODE = 18;
const GH_ACTIONS = new Set(['pull-request', 'draft-pr', 'issue']);
const CONFCLI_ACTIONS = new Set(['comment', 'edit']);

function defaultRun(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 20_000, ...opts });
  return { status: r.error ? null : r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '', error: r.error?.message };
}

async function defaultGet(url) {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(10_000), headers: { accept: 'application/json' } });
    return { status: r.status, body: await r.json().catch(() => null) };
  } catch (err) {
    return { status: 0, error: err.message };
  }
}

/** The actions a config can run, per source kind it has. */
function actionsInUse(cfg) {
  const out = new Set();
  for (const s of cfg.sources) for (const a of Object.values(cfg.actions?.[s.kind] ?? {})) out.add(a);
  return out;
}

const hostOf = (url) => (url.match(/^https?:\/\/([^/]+)\//) ?? url.match(/^[^@]+@([^:]+):/) ?? [])[1] ?? null;

export async function doctor(cfg = null, { run = defaultRun, get = defaultGet, nodeVersion = process.versions.node, env = process.env } = {}) {
  const checks = [];
  const add = (name, status, detail) => checks.push({ name, status, detail });

  const major = Number(nodeVersion.split('.')[0]);
  add('node', major >= MIN_NODE ? 'ok' : 'fail', `${nodeVersion}${major >= MIN_NODE ? '' : ` — needs ${MIN_NODE} or newer`}`);

  const has = (cmd, args = ['--version']) => run(cmd, args).status === 0;
  const actions = cfg ? actionsInUse(cfg) : new Set();
  const gitSources = cfg ? cfg.sources.filter((s) => s.kind !== 'confluence') : [];
  const confluence = cfg ? cfg.sources.some((s) => s.kind === 'confluence') : false;

  const gitOk = has('git');
  add('git', gitOk ? 'ok' : gitSources.length ? 'fail' : 'warn', gitOk ? 'on PATH' : 'not on PATH — needed for pack, mkdocs and code sources');

  if (!cfg || confluence || [...actions].some((a) => CONFCLI_ACTIONS.has(a))) {
    const ok = has('confcli', ['--help']);
    const need = confluence || [...actions].some((a) => CONFCLI_ACTIONS.has(a));
    let detail = ok ? 'on PATH' : 'not on PATH — reads Confluence pages and posts comments/edits (rapid-toolkit tools/confcli)';
    let status = ok ? 'ok' : need ? 'fail' : 'warn';
    if (ok && actions.has('comment') && !has('confcli', ['comment', '--help'])) {
      status = 'fail';
      detail = 'on PATH, but without `comment` (the comment action needs a newer confcli)';
    }
    if (ok && !env.CONFLUENCE_URL) { status = status === 'ok' ? 'warn' : status; detail += '; CONFLUENCE_URL is not set in this shell'; }
    add('confcli', status, detail);
  }

  if (!cfg || [...actions].some((a) => GH_ACTIONS.has(a))) {
    const need = [...actions].some((a) => GH_ACTIONS.has(a));
    if (!has('gh')) {
      add('gh', need ? 'fail' : 'warn', 'not on PATH — opens pull requests and issues');
    } else {
      const hosts = new Set();
      for (const s of gitSources) {
        const r = run('git', ['-C', s.repo, 'remote', 'get-url', 'origin']);
        const h = r.status === 0 ? hostOf(r.stdout.trim()) : null;
        if (h) hosts.add(h);
      }
      if (!hosts.size) add('gh', 'ok', 'on PATH');
      for (const h of hosts) {
        const r = run('gh', ['auth', 'status', '--hostname', h]);
        add(`gh ${h}`, r.status === 0 ? 'ok' : need ? 'fail' : 'warn', r.status === 0 ? 'logged in' : `not logged in — run \`gh auth login --hostname ${h}\``);
      }
    }
  }

  for (const s of gitSources) {
    if (!fs.existsSync(path.join(s.repo, '.git')) && run('git', ['-C', s.repo, 'rev-parse', '--git-dir']).status !== 0) {
      add(`source ${s.id}`, 'fail', `${s.repo} is not a git checkout`);
      continue;
    }
    const ref = run('git', ['-C', s.repo, 'rev-parse', '--verify', '--quiet', `${s.ref}^{commit}`]);
    const origin = run('git', ['-C', s.repo, 'remote', 'get-url', 'origin']);
    const prs = ['pull-request', 'draft-pr', 'issue'].some((a) => Object.values(cfg.actions?.[s.kind] ?? {}).includes(a));
    if (ref.status !== 0) add(`source ${s.id}`, 'fail', `ref ${s.ref} does not resolve in ${s.repo}`);
    else if (prs && origin.status !== 0) add(`source ${s.id}`, 'fail', 'no origin remote: pull requests and issues need one');
    else {
      // A local branch behind its origin: the snapshot reads the local ref, so findings
      // would be judged on text that has already changed upstream.
      const behind = run('git', ['-C', s.repo, 'rev-list', '--count', `${s.ref}..origin/${s.ref}`]);
      const n = behind.status === 0 ? Number(behind.stdout.trim()) : 0;
      const at = `${s.ref} @ ${ref.stdout.trim().slice(0, 9)}${origin.status === 0 ? `, origin ${origin.stdout.trim()}` : ''}`;
      if (n > 0) add(`source ${s.id}`, 'warn', `${at} — ${n} commit${n === 1 ? '' : 's'} behind origin/${s.ref} (as of the last fetch): update it before \`align snapshot\`, or set ref: origin/${s.ref}`);
      else add(`source ${s.id}`, 'ok', at);
    }
  }

  const proxy = await get(`${proxyBaseUrl()}/health`);
  add('LLM proxy', proxy.status >= 200 && proxy.status < 300 ? 'ok' : 'warn',
    proxy.status >= 200 && proxy.status < 300 ? proxyBaseUrl()
      : `not reachable at ${proxyBaseUrl()} — \`align check\` then needs --emit-prompts / --answers (the agent judges)`);

  const kb = cfg?.kb?.url;
  if (kb) {
    const r = await get(`${kb.replace(/\/$/, '')}/api/v1/changesets/settings/source-alignment`);
    if (r.status === 200 && r.body?.success) add('KB', 'ok', `${kb} (km-core ≥ 0.2.4: outcomes and the config button)`);
    else if (r.status === 404 && /^changeset/.test(r.body?.error ?? '')) add('KB', 'warn', `${kb} has km-core 0.2.3: submit works; outcomes and the config button need 0.2.4`);
    else if (r.status === 404) add('KB', 'fail', `${kb} has no changesets API (km-core older than 0.2.3, or no curation gate)`);
    else add('KB', 'fail', `${kb}: ${r.error ?? `HTTP ${r.status}`}`);
  }

  return { ok: !checks.some((c) => c.status === 'fail'), checks };
}

export function renderDoctor({ ok, checks }) {
  const mark = { ok: '✓', warn: '!', fail: '✗' };
  const width = Math.max(...checks.map((c) => c.name.length));
  return [...checks.map((c) => `${mark[c.status]} ${c.name.padEnd(width)}  ${c.detail}`), '',
    ok ? 'ready' : 'not ready: fix the ✗ lines'].join('\n');
}
