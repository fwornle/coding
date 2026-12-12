#!/usr/bin/env node
/**
 * coding --version — which code this `coding` runs.
 *
 *   coding 8.4.1 (release)
 *   coding 8.4.1 (dev checkout /home/me/src/coding @ 90d4401e)
 *
 * It describes the tree the launcher was started from, not install.json:
 * running a checkout's bin/coding directly on a machine whose `current` is a
 * release must report the checkout, since that is the code the session runs.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const layout = require('../lib/install/layout.cjs');

const realOrSelf = (p) => {
  try {
    return realpathSync(p);
  } catch {
    return path.resolve(p);
  }
};

/** One line naming the version and where `root` comes from. */
export function describeVersion(root, opts = {}) {
  const real = realOrSelf(root);
  let version = 'unknown';
  try {
    version = JSON.parse(readFileSync(path.join(real, 'package.json'), 'utf8')).version ?? 'unknown';
  } catch {
    // A tree without a readable package.json still gets a line, not a crash.
  }
  const releases = realOrSelf(layout.releasesDir(opts));
  if (real.startsWith(releases + path.sep)) return `coding ${version} (release)`;

  let sha = '';
  try {
    sha = execFileSync('git', ['-C', real, 'rev-parse', '--short', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    // Not a git checkout (an unpacked tarball): name the path alone.
  }
  return `coding ${version} (dev checkout ${real}${sha ? ` @ ${sha}` : ''})`;
}

if (process.argv[1] && realOrSelf(process.argv[1]) === realOrSelf(fileURLToPath(import.meta.url))) {
  const root = process.argv[2] ?? path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
  process.stdout.write(`${describeVersion(root)}\n`);
}
