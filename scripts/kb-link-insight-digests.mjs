#!/usr/bin/env node
// scripts/kb-link-insight-digests.mjs — backfill Insight → Digest edges, through obs-api.
//
//   node scripts/kb-link-insight-digests.mjs            how many edges would be added
//   node scripts/kb-link-insight-digests.mjs --apply    add them
//
// THIN CLIENT: obs-api is the knowledge store's single writer, so the work runs
// there (POST /api/kb/insights/link-digests, lib/kb/insight-lineage.mjs). The
// consolidator links new insights itself; this covers the ones written before
// it did. Idempotent: an existing edge is never written twice.
//
// Only digests still in the graph can be linked; older ones live in the cold
// store alone and show up as `notInGraph`. GET /api/coding/insights/:id/lineage
// reads both.
import process from 'node:process';

import { runIfMain } from '../lib/utils/esm-cli.js';

const OBS_API = process.env.OBS_API_URL || 'http://localhost:12436';

export async function main(argv = process.argv.slice(2)) {
  let apply = false;
  for (const a of argv) {
    if (a === '--apply') apply = true;
    else {
      process.stderr.write('usage: kb-link-insight-digests.mjs [--apply]\n');
      return 64;
    }
  }
  let r;
  try {
    r = await fetch(`${OBS_API}/api/kb/insights/link-digests`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ dryRun: !apply }),
      signal: AbortSignal.timeout(30 * 60_000),
    });
  } catch (err) {
    process.stderr.write(`cannot reach obs-api at ${OBS_API}: ${err.message}\n`);
    return 2;
  }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    process.stderr.write(`obs-api ${r.status}: ${j.error || 'link-digests failed'}\n`);
    return 1;
  }
  const verb = j.dryRun ? 'would add' : 'added';
  process.stdout.write(
    `${j.insights} insights, ${j.withDigests} with digest ids: ${verb} ${j.added} synthesizedFrom edges, ` +
      `${j.linked} already there, ${j.notInGraph} digest ids not in the graph (cold store only), ${j.failed} failed\n`,
  );
  if (j.dryRun) process.stdout.write('dry run: nothing written. Re-run with --apply.\n');
  return j.failed ? 1 : 0;
}

runIfMain(import.meta.url, () => {
  main().then((code) => { process.exitCode = code; });
});
