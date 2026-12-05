#!/usr/bin/env node
/**
 * coding release-notes [-n N] — what the newest N releases changed (default 5),
 * read from GitHub's release API with curl (no login; CODING_RELEASE_URL names
 * another GitHub repository's releases). The installed release is marked.
 */
import { createRequire } from 'node:module';

import { releaseNotes } from '../lib/install/update.mjs';
import { parseLast } from '../lib/release/release-notes.mjs';

const require = createRequire(import.meta.url);
const layout = require('../lib/install/layout.cjs');

process.stdout.on('error', (err) => {
  if (err.code === 'EPIPE') process.exit(0);
  throw err;
});

const last = parseLast(process.argv.slice(2));
if (last === null) {
  process.stderr.write('usage: coding release-notes [-n N]\n');
  process.exit(2);
}
let version = null;
try { version = layout.readInstall().version; } catch { /* not installed: nothing to mark */ }
process.exit(await releaseNotes({
  last, version,
  out: (s) => process.stdout.write(`${s}\n`),
  err: (s) => process.stderr.write(`${s}\n`),
}));
