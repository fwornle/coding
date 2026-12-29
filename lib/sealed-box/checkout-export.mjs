#!/usr/bin/env node
/**
 * What an agent changed in its copy of the coding repo, as git bundles: data only.
 *
 * Runs INSIDE a throwaway container without network (agent-checkout.mjs). The copy's
 * `.git` was in the agent's hands, and git runs commands a repository names, so
 * the host never starts git there; it reads the bundles and the JSON this writes.
 *
 *   checkout-export.mjs <copy> <out> '[{"path":"","heads":["<sha>", …]}, …]'
 *
 * Per repository: <out>/<i>.bundle with every branch plus refs/coding-box/work, a
 * commit of the working tree as it is now (untracked files included, ignored ones
 * not), and one entry in <out>/export.json.
 */

import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

const [copy, out, spec] = process.argv.slice(2);
const env = {
  PATH: '/usr/bin:/bin', HOME: '/tmp', LC_ALL: 'C',
  GIT_AUTHOR_NAME: 'agent box', GIT_AUTHOR_EMAIL: 'box@localhost', GIT_COMMITTER_NAME: 'agent box', GIT_COMMITTER_EMAIL: 'box@localhost',
  GIT_CONFIG_COUNT: '3', GIT_CONFIG_KEY_0: 'safe.directory', GIT_CONFIG_VALUE_0: '*',
  GIT_CONFIG_KEY_1: 'core.hooksPath', GIT_CONFIG_VALUE_1: '/dev/null', GIT_CONFIG_KEY_2: 'core.fsmonitor', GIT_CONFIG_VALUE_2: 'false',
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'checkout-export-'));
const result = JSON.parse(spec).map((repo, i) => {
  const cwd = path.join(copy, repo.path);
  const run = (args, more = {}) => execFileSync('/usr/bin/git', args, { cwd, env: { ...env, ...more }, encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const maybe = (args) => { try { return run(args); } catch { return null; } };
  const head = run(['rev-parse', '--verify', 'HEAD^{commit}']);
  const branch = maybe(['symbolic-ref', '--quiet', '--short', 'HEAD']);
  const index = path.join(tmp, `${i}.index`);
  const own = path.resolve(cwd, run(['rev-parse', '--git-path', 'index']));
  if (fs.existsSync(own)) fs.copyFileSync(own, index);
  run(['add', '-A', '--ignore-errors'], { GIT_INDEX_FILE: index });
  const tree = run(['write-tree'], { GIT_INDEX_FILE: index });
  // Unique: the same tree exported twice in one second would be the same commit, which the
  // checkout already has, and git refuses to write an empty bundle.
  const work = run(['commit-tree', tree, '-p', head, '-m', 'uncommitted work from the agent box', '-m', randomUUID()]);
  run(['update-ref', 'refs/coding-box/work', work]);
  const known = repo.heads.filter((h) => maybe(['cat-file', '-e', `${h}^{commit}`]) !== null);
  run(['bundle', 'create', '-q', path.join(out, `${i}.bundle`), '--branches', 'refs/coding-box/work', ...(known.length ? ['--not', ...known] : [])]);
  const heads = Object.fromEntries(run(['for-each-ref', '--format=%(objectname) %(refname:lstrip=2)', 'refs/heads']).split('\n').filter(Boolean).map((l) => [l.slice(41), l.slice(0, 40)]));
  return { path: repo.path, head, branch, work, heads };
});
fs.rmSync(tmp, { recursive: true, force: true });
fs.writeFileSync(path.join(out, 'export.json'), JSON.stringify(result));
