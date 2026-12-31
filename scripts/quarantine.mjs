#!/usr/bin/env node
// scripts/quarantine.mjs — retired data: move it out of the way and see whether anything misses it.
//
//   node scripts/quarantine.mjs [status] [--json]   has anything used quarantined data?
//   node scripts/quarantine.mjs plan                what the catalogue would move here, with sizes
//   node scripts/quarantine.mjs move [<id>…]        move it (all of the plan, or these ids)
//   node scripts/quarantine.mjs rearm <key>…        a hit is understood: note it, watch again
//   node scripts/quarantine.mjs restore <key>       put it back where it was
//
// Nothing is deleted. The catalogue and the mechanism are in lib/quarantine/index.mjs;
// the health coordinator runs `status` (rule databases.quarantine_untouched).
// Exit codes: 0 quiet, 2 something used quarantined data, 1 error, 64 usage.
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { CATALOGUE, plan, quarantine, quarantineRoot, rearm, records, restore, status } from '../lib/quarantine/index.mjs';
import { runIfMain } from '../lib/utils/esm-cli.js';

const REPO = process.env.CODING_REPO || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = (line) => process.stdout.write(`${line}\n`);
const mb = (n) => `${(n / 1e6).toFixed(1)} MB`;
const day = (ms) => (ms ? new Date(ms).toISOString().slice(0, 10) : '-');

export function main(argv = process.argv.slice(2), base = {}) {
  const [cmd = 'status', ...rest] = argv.filter((a) => a !== '--json');
  const opts = { repoRoot: REPO, ...base };
  if (cmd === 'status') {
    const s = status(opts);
    if (argv.includes('--json')) out(JSON.stringify(s, null, 2));
    else {
      const recs = new Map(records(opts).map((r) => [r.key, r]));
      for (const i of s.items) out(`${i.state.padEnd(10)} ${i.key.padEnd(32)} ${mb(recs.get(i.key)?.bytes ?? 0).padStart(9)}  ${i.message}`);
      out(s.message);
    }
    return s.status === 'passed' ? 0 : 2;
  }
  if (cmd === 'plan' || cmd === 'move') {
    const unknown = rest.filter((id) => !CATALOGUE.some((e) => e.id === id));
    if (unknown.length) { process.stderr.write(`not in the catalogue: ${unknown.join(', ')}\n`); return 64; }
    const items = plan(opts).filter((p) => !rest.length || rest.includes(p.id));
    const moved = [];
    for (const p of items) {
      if (cmd === 'move') moved.push(quarantine(CATALOGUE.find((e) => e.id === p.id), p.original, opts).key);
      out(`${cmd === 'move' ? 'moved' : 'would move'}  ${p.id.padEnd(30)} ${mb(p.bytes).padStart(9)} ${String(p.files).padStart(6)} files, newest ${day(p.newest)}  ${p.original}`);
    }
    if (moved.length) {
      // Security scanners can take several seconds to open the new decoys.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20_000);
      for (const i of status(opts).items) if (moved.includes(i.key) && i.state === 'opened') rearm(i.key, { ...opts, note: false });
    }
    out(`${items.length} item(s), ${mb(items.reduce((a, p) => a + p.bytes, 0))} ${cmd === 'move' ? `now in ${quarantineRoot(opts)}` : ''}`);
    return 0;
  }
  if (cmd === 'rearm' && rest.length) {
    for (const key of rest) out(`watching ${rearm(key, opts).original} again`);
    return 0;
  }
  if (cmd === 'restore' && rest.length === 1) {
    out(`restored ${restore(rest[0], opts).original}`);
    return 0;
  }
  process.stderr.write('usage: quarantine.mjs [status [--json] | plan [<id>…] | move [<id>…] | rearm <key>… | restore <key>]\n');
  return 64;
}

runIfMain(import.meta.url, () => {
  try { process.exitCode = main(); } catch (err) { process.stderr.write(`quarantine: ${err.message}\n`); process.exitCode = 1; }
});
