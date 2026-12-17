#!/usr/bin/env node
// scripts/kb-prune-changesets.mjs — prune finished changesets now, through obs-api.
//
//   node scripts/kb-prune-changesets.mjs --dry-run         how many would go
//   node scripts/kb-prune-changesets.mjs [--days=7]        prune them
//
// THIN CLIENT: obs-api is the knowledge store's single writer, so the work runs
// there (POST /api/kb/changesets/prune). obs-api also prunes on its own every
// 6 hours; this is for running it now. What is kept and why:
// lib/kb/changeset-retention.mjs. Disk is only given back by
// scripts/kb-squash-history.mjs.
import process from 'node:process';

import { runIfMain } from '../lib/utils/esm-cli.js';

const OBS_API = process.env.OBS_API_URL || 'http://localhost:12436';

export async function main(argv = process.argv.slice(2)) {
  const body = {};
  for (const a of argv) {
    if (a === '--dry-run') body.dryRun = true;
    else if (a.startsWith('--days=')) body.days = Number(a.slice(7));
    else {
      process.stderr.write(`usage: kb-prune-changesets.mjs [--dry-run] [--days=N]\n`);
      return 64;
    }
  }
  let r;
  try {
    r = await fetch(`${OBS_API}/api/kb/changesets/prune`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      signal: AbortSignal.timeout(30 * 60_000),
    });
  } catch (err) {
    process.stderr.write(`cannot reach obs-api at ${OBS_API}: ${err.message}\n`);
    return 2;
  }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    process.stderr.write(`obs-api ${r.status}: ${j.error || 'prune failed'}\n`);
    return 2;
  }
  process.stdout.write(`${j.dryRun ? 'would prune' : 'pruned'} ${j.removed} changesets older than ${j.days}d (${j.statuses.join(', ')}) in ${j.ms} ms\n`);
  return 0;
}

runIfMain(import.meta.url, () => {
  main().then((code) => { process.exitCode = code; });
});
