#!/usr/bin/env node
// scripts/retire-leveldb.mjs — arm, check or disarm the retired-LevelDB tripwire.
//
//   node scripts/retire-leveldb.mjs status [--json]   check every retired directory
//   node scripts/retire-leveldb.mjs arm               make them read-only and record their state
//   node scripts/retire-leveldb.mjs disarm            undo arm (e.g. before deleting or re-migrating)
//
// The health coordinator runs the same check (rule databases.retired_leveldb_untouched)
// and shows it on the dashboard. See lib/health/retired-leveldb.mjs for what each state means.
//
// Exit codes: 0 passed, 1 warning (not armed), 2 failed (touched or writable again).
import process from 'node:process';

import { retiredLevelDbDirs } from '../lib/paths/index.mjs';
import { armDir, disarmDir, checkRetiredLevelDb } from '../lib/health/retired-leveldb.mjs';
import { runIfMain } from '../lib/utils/esm-cli.js';

const EXIT = { passed: 0, warning: 1, failed: 2 };

function out(line) {
  process.stdout.write(`${line}\n`);
}

export function main(argv = process.argv.slice(2)) {
  const [cmd = 'status', ...rest] = argv;
  const json = rest.includes('--json');
  const dirs = retiredLevelDbDirs();

  if (cmd === 'arm' || cmd === 'disarm') {
    for (const { id, dir } of dirs) {
      const r = cmd === 'arm' ? armDir(dir) : disarmDir(dir);
      out(`${id.padEnd(12)} ${dir}  ${cmd === 'arm' ? (r.armed ? `armed (${r.record.files} files)` : r.reason) : 'disarmed'}`);
    }
    if (cmd === 'disarm') return 0;
  } else if (cmd !== 'status') {
    process.stderr.write(`usage: retire-leveldb.mjs status [--json] | arm | disarm\n`);
    return 64;
  }

  const res = checkRetiredLevelDb({ dirs });
  if (json) {
    out(JSON.stringify(res, null, 2));
  } else {
    for (const d of res.dirs) out(`${d.id.padEnd(12)} ${d.status.padEnd(8)} ${d.state.padEnd(9)} ${d.message}`);
  }
  return EXIT[res.status];
}

runIfMain(import.meta.url, () => {
  process.exitCode = main();
});
