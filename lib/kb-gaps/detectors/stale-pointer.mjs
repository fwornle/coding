/**
 * Stale pointer: the truthfulness verifier (metadata.codeVerification) found
 * claims that no longer hold — a file, route or symbol the item names is gone.
 * Proposes an update; for a missing file the repo is searched for the same
 * basename, so the draft can point at where it went.
 */

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import path from 'node:path';

import { clip, takeTop } from './common.mjs';

export const id = 'stale-pointer';

const GENERIC = /^(index|main|types?|utils?|helpers?|config|constants|models?|server|client|app|readme|package)\.[a-z0-9]+$/i;

/**
 * Where a file the item names went: a tracked file of `repo` with the same
 * basename, accepted only when it can be the same file — the one file of that
 * name in the repo (and not a generic name like index.ts), or one in a
 * directory of the same name. Anything looser points a correct-sounding draft
 * at an unrelated file.
 */
export function relocate(repo, raw, { run = execFileSync } = {}) {
  if (!repo) return [];
  const claimed = String(raw).replace(/[`'"]/g, '').split(/[:#?\s]/)[0];
  // ~/… and /… name a machine's files (an installed plist, a home config), not the repo's
  if (/^[~/]/.test(claimed)) return [];
  const base = path.basename(claimed);
  if (!base || base.length < 4 || !/\.[a-z0-9]+$/i.test(base)) return [];
  let found;
  try {
    found = run('git', ['-C', repo, 'ls-files', '--', `*${base}`], { encoding: 'utf8', timeout: 10000, stdio: ['ignore', 'pipe', 'ignore'] })
      .split('\n').filter((f) => f && path.basename(f) === base);
  } catch {
    return [];
  }
  if (found.includes(claimed)) return []; // still there: the claim is stale for another reason
  const parent = path.basename(path.dirname(claimed));
  const sameDir = parent && parent !== '.' ? found.filter((f) => path.basename(path.dirname(f)) === parent) : [];
  if (sameDir.length) return sameDir.slice(0, 3);
  return found.length === 1 && !GENERIC.test(base) ? found : [];
}

export async function detect(ctx, cfg) {
  const out = [];
  // Insights by default: the structural nodes (components, subcomponents) are
  // wave-analysis output, rewritten by its own runs, not item by item.
  const types = new Set((cfg.entityTypes ?? ['Insight']).map((t) => String(t).toLowerCase()));
  for (const e of ctx.entities.values()) {
    if (!types.has(String(e.entityType).toLowerCase())) continue;
    const v = e.metadata?.codeVerification;
    const stale = Array.isArray(v?.staleClaims) ? v.staleClaims : [];
    if (stale.length < (cfg.minStaleClaims ?? 1)) continue;
    if (e.metadata?.supersededBy || e.metadata?.superseded) continue;
    const sig = crypto.createHash('sha1').update(stale.map((c) => c.raw).sort().join('|')).digest('hex').slice(0, 12);
    const key = `${id}:${e.id}:${sig}`;
    if (ctx.seen.has(key)) continue;
    out.push({ e, v, stale, key });
  }
  // Worst first: the largest share of the item's claims stale, then the most stale claims.
  const share = (x) => x.stale.length / Math.max(x.v.totalClaims ?? x.stale.length, 1);
  out.sort((a, b) => share(b) - share(a) || b.stale.length - a.stale.length);
  // Only items whose repo shows where something went: with no replacement in
  // sight the model can only decline (checked on 346 stale insights), so the
  // call is not made. Those items stay for a later run, when files may move.
  const findings = [];
  for (const { e, v, stale, key } of out) {
    if (findings.length >= (cfg.maxPerRun ?? 5)) break;
    const repo = ctx.repoOf(e.metadata?.project);
    if (!repo) continue;
    const claims = stale.slice(0, 12).map((c) => ({ ...c, movedTo: c.type === 'PATH' || /\.[a-z]{1,5}$/i.test(c.raw) ? relocate(repo, c.raw) : [] }));
    if (!claims.some((c) => c.movedTo.length)) continue;
    findings.push({
      detector: id,
      key,
      kind: 'update',
      project: e.metadata?.project ?? null,
      target: e,
      title: `Stale claims: ${e.name}`,
      priority: Math.round((stale.length / Math.max(v.totalClaims ?? stale.length, 1)) * 100),
      evidence: [
        { kind: 'verifier', ref: `verified ${v.verifiedAt ?? '?'}: ${v.verifiedClaims ?? '?'}/${v.totalClaims ?? '?'} claims hold`, excerpt: clip(claims.map((c) => `${c.type} ${c.raw}${c.movedTo.length ? ` → ${c.movedTo.join(', ')}` : ''}`).join('; '), 600) },
      ],
      context: { staleClaims: claims, repo: path.basename(repo) },
    });
  }
  return takeTop(findings, cfg.maxPerRun ?? 5);
}
