/**
 * Host-side git in a project an agent can write to.
 *
 * git runs commands a repository names in its own config (core.fsmonitor) and
 * its hooks. A boxed agent works in the repository, so a plain `git status` or
 * `git commit --no-verify` by a host daemon would run what the agent planted,
 * outside the box. Settings given through GIT_CONFIG_* outrank every config
 * file, the repository's included, and children inherit them.
 *
 * This covers the two settings git acts on by itself. Filters and merge drivers
 * have free names and cannot be listed here; the box mounts the config
 * read-only for those (lib/sealed-box/host-trust.mjs).
 */

import process from 'node:process';

const SAFE = [['core.fsmonitor', 'false'], ['core.hooksPath', '/dev/null']];

/** `env` plus the safe settings, after any GIT_CONFIG_* it already carries. */
export function safeGitEnv(env = process.env) {
  const out = { ...env };
  let n = Number(out.GIT_CONFIG_COUNT);
  if (!Number.isInteger(n) || n < 0) n = 0;
  for (const [key, value] of SAFE) {
    const at = Array.from({ length: n }, (_, i) => i).find((i) => out[`GIT_CONFIG_KEY_${i}`] === key);
    const i = at ?? n++;
    out[`GIT_CONFIG_KEY_${i}`] = key;
    out[`GIT_CONFIG_VALUE_${i}`] = value;
  }
  out.GIT_CONFIG_COUNT = String(n);
  return out;
}

/** The same for this process and everything it starts. For daemons and launch helpers. */
export function hardenProcessGit() {
  Object.assign(process.env, safeGitEnv(process.env));
}
