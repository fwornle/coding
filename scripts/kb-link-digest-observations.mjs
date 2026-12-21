#!/usr/bin/env node
// scripts/kb-link-digest-observations.mjs — infer missing Digest → Observation
// (derivedFrom) edges, through obs-api.
//
//   node scripts/kb-link-digest-observations.mjs            what would be added (+ measured precision)
//   node scripts/kb-link-digest-observations.mjs --apply    add them
//
// THIN CLIENT: obs-api is the store's single writer; the work runs there
// (POST /api/kb/digests/link-observations, lib/kb/digest-lineage.mjs).
import process from 'node:process';

import { runIfMain } from '../lib/utils/esm-cli.js';

const OBS_API = process.env.OBS_API_URL || 'http://localhost:12436';

export async function main(argv = process.argv.slice(2)) {
  let apply = false;
  for (const a of argv) {
    if (a === '--apply') apply = true;
    else {
      process.stderr.write('usage: kb-link-digest-observations.mjs [--apply]\n');
      return 64;
    }
  }
  let r;
  try {
    r = await fetch(`${OBS_API}/api/kb/digests/link-observations`, {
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
    process.stderr.write(`obs-api ${r.status}: ${j.error || 'link-observations failed'}\n`);
    return 1;
  }
  const v = j.validation ?? {};
  process.stdout.write(
    `${j.digests} digests, ${j.unlinked} without sources: ${j.dryRun ? 'would link' : 'linked'} ${j.wouldLink} ` +
      `with ${j.dryRun ? j.edges : j.added} derivedFrom edges (min score ${j.minScore})\n` +
      `measured on ${v.knownEdges} known edges: precision ${v.precision}, recall ${v.recall}\n`,
  );
  if (j.dryRun) process.stdout.write('dry run: nothing written. Re-run with --apply.\n');
  return j.failed ? 1 : 0;
}

runIfMain(import.meta.url, () => {
  main().then((code) => { process.exitCode = code; });
});
