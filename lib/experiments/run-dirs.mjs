// lib/experiments/run-dirs.mjs — where experiment and kgbench runs live, and the one
// check that keeps a run directory named by a request inside that place.
//
// The runs are output of this machine, so they are in the data home's var/ folder, not
// in the repo. Another repo root (a test's throwaway root) keeps its own under
// `<root>/.data/`, as its experiment database is its own too (experimentDatabaseName).

import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { experimentsDir, kgbenchDir, varDir } from '../paths/index.mjs';

const CHECKOUT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const REPO = path.resolve(process.env.CODING_REPO || CHECKOUT);

/** Is `repoRoot` the coding repo itself? No root named means yes. */
export function isCodingRepo(repoRoot) {
  if (!repoRoot) return true;
  const root = path.resolve(repoRoot);
  return root === REPO || root === CHECKOUT;
}

/** The experiment folder of `repoRoot`: runs/, reports/ and exports/ are in it. */
export function experimentsRoot(repoRoot) {
  return isCodingRepo(repoRoot) ? experimentsDir() : path.join(repoRoot, '.data', 'experiments');
}

/** Where `restoreSnapshot` puts its sandbox worktrees unless told otherwise. */
export function runRestoresRoot(repoRoot) {
  return isCodingRepo(repoRoot) ? path.join(varDir(), 'run-restores') : path.join(repoRoot, '.data', 'run-restores');
}

/** The worktrees of avenues: named branches whose edits are committed (avenue-branch.mjs). */
export function avenuesRoot(repoRoot) {
  return isCodingRepo(repoRoot) ? path.join(varDir(), 'avenues') : path.join(repoRoot, '.data', 'avenues');
}

const ROOTS = { experiments: () => experimentsDir(), kgbench: () => kgbenchDir() };

/** The folder holding every run of `kind` ('experiments' or 'kgbench'). */
export function runsRoot(kind) {
  return path.join(ROOTS[kind](), 'runs');
}

/**
 * How a run directory is named between processes: relative to the runtime folder, so
 * it means the same to a process that sees that folder at another path.
 */
export function seamRunDir(kind, runId) {
  return path.posix.join(kind, 'runs', runId);
}

/**
 * The absolute run directory for a seam value (or an absolute path). Throws unless it
 * is the runs folder of `kind` or inside it. The check is on the resolved path with a
 * separator boundary, so neither `../` nor a sibling like `runs-evil` passes.
 */
export function resolveRunDir(kind, runDir) {
  const root = runsRoot(kind);
  const abs = path.resolve(varDir(), String(runDir ?? ''));
  if (abs !== root && !abs.startsWith(root + path.sep)) {
    throw new Error(`run_dir escapes ${root}: ${runDir}`);
  }
  return abs;
}

/** resolveRunDir as a yes/no, for a request that is refused with a 400. */
export function isContainedRunDir(kind, runDir) {
  if (typeof runDir !== 'string' || !runDir) return false;
  try {
    resolveRunDir(kind, runDir);
    return true;
  } catch {
    return false;
  }
}
