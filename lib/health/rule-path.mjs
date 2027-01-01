// lib/health/rule-path.mjs — where a path in config/health-verification-rules.json is.
// `var:state/x.json` lies in this machine's runtime folder (varDir() in lib/paths);
// anything else is absolute or relative to the checkout.

import path from 'node:path';

import { varDir } from '../paths/index.mjs';

export function resolveRulePath(p, repoRoot, opts = {}) {
  if (p.startsWith('var:')) return path.join(varDir(opts), p.slice('var:'.length));
  return path.isAbsolute(p) ? p : path.join(repoRoot, p);
}
