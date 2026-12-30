// lib/repro/restore-snapshot.mjs
//
// Phase 67, Plan 67-05 (Wave 3) — REPRO-01 / SC-2: restore a RunSnapshot.
//
// DEFAULT PATH (D-04, safe to run casually): reconstruct the captured state into an
// ISOLATED git worktree + a sandbox `LLM_PROXY_DATA_DIR` and NEVER touch the live checkout
// or the live `.data/knowledge-graph/`. Ordered per RESEARCH §"Restore Safety Mechanics"
// (code → data → config, so a mid-restore failure leaves the sandbox obviously incomplete,
// never half-live):
//   1. `git worktree add <sandbox-worktree> <captured-sha>`   (worktree at the exact SHA)
//   2. `git -C <worktree> submodule update --init --recursive` (worktree does NOT auto-
//      populate submodules — the 5-submodule caveat, RESEARCH Assumption A2), then per-
//      submodule patch apply + SHA reset from submodules.json
//   3. `git -C <worktree> apply --binary dirty.patch`          (staged+unstaged, binary-safe)
//   4. restore untracked/ files by copy                        (the patch omits untracked)
//   5. hydrateSandbox(<snap>/kb/exports/general.json, <sandbox>/.data)  (compaction-
//      independent, ontologyDir-safe — NEVER opens a store on the live KB; Pitfall 5)
//   6. write env/config into the sandbox + arm replay (LLM_PROXY_DATA_DIR=<sandbox>/.data)
//
// `--in-place` PATH (D-05, rare + destructive): FIRST take an automatic backup of the live
// state via captureSnapshot('_backup-<ts>', …), THEN require `opts.confirm === true`. If
// confirm is falsy the call THROWS/ABORTS *before writing any live path* (the auto-backup is
// the only write, and it targets `.data/run-snapshots/`, not live code/KB). Only a strict-
// true confirm proceeds to overwrite the live checkout + hydrate the live KB.
//
// SECURITY:
//   • T-67-05-03: every git call is a FIXED-ARGV spawnSync (no shell string, no interpolated
//     flag) — mirrors lib/repro/git-state.mjs.
//   • T-67-05-01/02: default path writes ONLY the sandbox worktree + sandbox data dir; the
//     destructive in-place path is backup+confirm gated (abort-before-write when unconfirmed).
//   • T-67-05-04: KB restored via hydrateSandbox into the sandbox's own Dolt database
//     (sbx_<hash>, named in <sandbox>/.data/knowledge-graph/dolt-database); the live
//     `knowledge` database is never touched.
//   • T-67-04-01: sanitizeTaskId (reused) on every snapshot-path construction.
//
// Diagnostics via process.stderr.write only (no console.* — no-console-log, CLAUDE.md).
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { spawnSync } from 'node:child_process';

import { sanitizeTaskId, captureSnapshot } from './capture-snapshot.mjs';
import { hydrateSandbox } from './kb-capture.mjs';
import { runRestoresRoot } from '../experiments/run-dirs.mjs';

const GIT_TIMEOUT_MS = 60_000;
const GIT_MAX_BUFFER = 64 * 1024 * 1024; // binary patches of large blobs can be big

/** Fixed spawnSync options for a git invocation. `input` (optional) feeds stdin (patch apply). */
function gitOpts(cwd, input) {
  const opts = { cwd, encoding: 'utf8', timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_BUFFER };
  if (typeof input === 'string') opts.input = input;
  return opts;
}

/**
 * Run a fixed-argv git command. Returns `{ ok, stdout, stderr }`; `ok` is true only on a
 * clean (status 0, no spawn error) exit. NEVER a shell string — every arg is a literal
 * array element (T-67-05-03).
 * @param {string[]} args
 * @param {string} cwd
 * @param {string} [input] stdin (used for `git apply` patch bodies)
 */
function git(args, cwd, input) {
  const res = spawnSync('git', args, gitOpts(cwd, input));
  const ok = !!res && !res.error && res.status === 0;
  return { ok, stdout: typeof res?.stdout === 'string' ? res.stdout : '', stderr: typeof res?.stderr === 'string' ? res.stderr : '' };
}

/**
 * Build the `git worktree add` argv for a restore. avenueMode (Phase 87, AVN-05) → a NAMED
 * `branchName` worktree (`worktree add -b <branch> <path> <sha>`); otherwise the detached default
 * (`worktree add --detach <path> <sha>`) is emitted BYTE-FOR-BYTE (regression anchor). Pure +
 * exported so the argv contract is unit-testable without a live git run.
 * @param {{ worktree: string, sha: string, avenueMode?: boolean, branchName?: string }} args
 * @returns {string[]}
 */
export function buildWorktreeAddArgs({ worktree, sha, avenueMode, branchName } = {}) {
  if (avenueMode === true && typeof branchName === 'string' && branchName.length > 0) {
    return ['worktree', 'add', '-b', branchName, worktree, sha];
  }
  return ['worktree', 'add', '--detach', worktree, sha];
}

/**
 * Materialize the sandbox as an INDEPENDENT repository rather than a linked worktree.
 *
 * WHY THIS EXISTS (measured 2026-08-23). A `git worktree` keeps `--git-common-dir` pointing at
 * the ORIGIN repo's `.git`, and Claude Code derives a session's project identity from that — so
 * a cell running in a worktree of this repo is handed THIS repo's project memory index in its
 * system prompt. Measured directly with a no-tools probe ("name your memory dir from the system
 * prompt alone"): a worktree answered
 *   /Users/…/.claude/projects/-Users-…-Agentic-coding/memory/  + real MEMORY.md filenames
 * and kept answering that after (a) every repo-naming env var was scrubbed and (b) the worktree
 * was moved outside the repo tree. Neither of the two fixes proposed from the 2026-08-22 run
 * touches the actual channel. An independent clone at the same SHA answers with its OWN path and
 * no index — project identity follows `.git`, so the only way to repoint it is to give the
 * sandbox a `.git` of its own.
 *
 * The clone is `--local`, so objects are hardlinked (≈4 s, near-zero new disk). The origin's
 * `.git/modules` is copied in FIRST so `submodule update --init` resolves every submodule from
 * local object stores instead of re-cloning them over the network (≈8 s total; a network fetch
 * here would make cells fail offline and behind the corporate proxy).
 *
 * @param {object} args
 * @param {string} args.repoRoot origin repo to clone from
 * @param {string} args.worktree destination sandbox path
 * @param {string} args.sha commit to check out detached
 * @returns {{ ok: boolean, stderr: string }}
 */
function materializeIndependentRepo({ repoRoot, worktree, sha }) {
  const cloned = git(['clone', '--local', '--no-checkout', repoRoot, worktree], repoRoot);
  if (!cloned.ok) return { ok: false, stderr: `clone failed: ${cloned.stderr.trim()}` };

  // Seed the module store BEFORE checkout so `submodule update --init` (run by
  // reconstructWorkingTree) never reaches the network. Best-effort: a repo with no submodules
  // has no modules dir, and a copy failure degrades to the network path rather than aborting.
  const srcModules = path.join(repoRoot, '.git', 'modules');
  if (fs.existsSync(srcModules)) {
    try {
      fs.cpSync(srcModules, path.join(worktree, '.git', 'modules'), { recursive: true });
    } catch (err) {
      process.stderr.write(
        `[restore-snapshot] module-store seed failed (submodules will fetch over the network): ${err?.message || err}\n`,
      );
    }
  }

  const co = git(['-C', worktree, 'checkout', '--detach', sha], worktree);
  if (!co.ok) return { ok: false, stderr: `checkout ${sha} failed: ${co.stderr.trim()}` };
  return { ok: true, stderr: '' };
}

/** Best-effort read of a snapshot text artifact (trimmed). Returns '' when absent. */
function readTextIfExists(file) {
  try {
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  } catch {
    return '';
  }
}

/** Best-effort parse of a snapshot JSON artifact. Returns `fallback` on any failure. */
function readJsonIfExists(file, fallback) {
  try {
    if (!fs.existsSync(file)) return fallback;
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

/**
 * Reconstruct the git working tree of a snapshot INTO `worktree` (already `git worktree add`ed
 * at the captured SHA). Submodules → per-submodule patches + SHA reset → dirty patch →
 * untracked. Each step is best-effort with stderr logging; returns a per-step status map so a
 * partial failure is visible in the return value (never silently "done").
 */
function reconstructWorkingTree(snapDir, repoRoot, worktree) {
  const steps = { submodules: false, dirtyPatch: false, untracked: false };

  // 2) Submodules — a worktree does NOT auto-populate them (A2). Init+update, then reset each
  //    to its captured SHA and apply its captured dirty patch.
  try {
    const sub = git(['-C', worktree, 'submodule', 'update', '--init', '--recursive'], worktree);
    const submodules = readJsonIfExists(path.join(snapDir, 'submodules.json'), []);
    let allSubOk = sub.ok;
    for (const entry of Array.isArray(submodules) ? submodules : []) {
      if (!entry || typeof entry.path !== 'string') continue;
      const subDir = path.join(worktree, entry.path);
      if (entry.sha) {
        const co = git(['-C', subDir, 'checkout', '--quiet', entry.sha], subDir);
        if (!co.ok) {
          allSubOk = false;
          process.stderr.write(`[restore-snapshot] submodule ${entry.path} checkout ${entry.sha} failed: ${co.stderr.trim()}\n`);
        }
      }
      if (entry.dirtyPatch && entry.dirtyPatch.length > 0) {
        const ap = git(['-C', subDir, 'apply', '--binary'], subDir, entry.dirtyPatch);
        if (!ap.ok) {
          allSubOk = false;
          process.stderr.write(`[restore-snapshot] submodule ${entry.path} patch apply failed: ${ap.stderr.trim()}\n`);
        }
      }
    }
    steps.submodules = allSubOk;
  } catch (err) {
    process.stderr.write(`[restore-snapshot] submodule reconstruction failed: ${err?.message || err}\n`);
  }

  // 3) Tracked dirty patch (staged+unstaged, binary-safe). Empty patch → nothing to apply (ok).
  try {
    const patch = readTextIfExists(path.join(snapDir, 'dirty.patch'));
    if (patch && patch.trim().length > 0) {
      const ap = git(['-C', worktree, 'apply', '--binary'], worktree, patch);
      steps.dirtyPatch = ap.ok;
      if (!ap.ok) process.stderr.write(`[restore-snapshot] dirty.patch apply failed: ${ap.stderr.trim()}\n`);
    } else {
      steps.dirtyPatch = true; // clean snapshot — nothing to apply
    }
  } catch (err) {
    process.stderr.write(`[restore-snapshot] dirty.patch apply threw: ${err?.message || err}\n`);
  }

  // 4) Untracked files (the patch omits their content — copy each from untracked/<rel>).
  try {
    const untrackedDir = path.join(snapDir, 'untracked');
    const listFile = path.join(untrackedDir, 'list.txt');
    const rels = readTextIfExists(listFile)
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean);
    let allCopied = true;
    for (const rel of rels) {
      // Guard against a `../escape` path in the snapshot list (defense-in-depth).
      const dst = path.resolve(worktree, rel);
      if (!dst.startsWith(path.resolve(worktree) + path.sep)) {
        allCopied = false;
        process.stderr.write(`[restore-snapshot] untracked path escapes worktree, skipped: ${rel}\n`);
        continue;
      }
      try {
        const src = path.join(untrackedDir, rel);
        if (!fs.existsSync(src)) continue;
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.copyFileSync(src, dst);
      } catch (err) {
        allCopied = false;
        process.stderr.write(`[restore-snapshot] untracked copy ${rel} failed: ${err?.message || err}\n`);
      }
    }
    steps.untracked = allCopied;
  } catch (err) {
    process.stderr.write(`[restore-snapshot] untracked restore failed: ${err?.message || err}\n`);
  }

  return steps;
}

/**
 * Restore the RunSnapshot `snapshotId` into an isolated sandbox (default, D-04) or — gated by
 * an auto-backup + explicit confirm — over the live checkout (`inPlace`, D-05).
 *
 * @param {string} snapshotId run/task identifier (sanitized to the snapshot dir name)
 * @param {object} [opts]
 * @param {boolean} [opts.inPlace=false] overwrite the LIVE checkout + KB (D-05, destructive)
 * @param {boolean} [opts.confirm=false] MUST be strictly `true` to proceed with `inPlace`
 * @param {string}  [opts.repoRoot] repo working-tree root (default: cwd)
 * @param {string}  [opts.dataDir] live LLM_PROXY_DATA_DIR (default: `<repoRoot>/.data`)
 * @param {string}  [opts.restoreRoot] where sandbox worktrees live (default: runRestoresRoot(repoRoot))
 * @param {boolean} [opts.independentRepo=false] materialize the sandbox as its OWN clone instead of
 *                  a linked worktree, so its project identity does not resolve back to `repoRoot`
 *                  (2026-08-23 isolation fix — see materializeIndependentRepo). Rejects avenueMode.
 * @param {string}  [opts.ontologyDir] ontology dir for the sandbox KB hydrate (kb-capture default applies)
 * @param {boolean} [opts.avenueMode=false] create a NAMED `branchName` worktree (Phase 87, AVN-05)
 *                  instead of the detached default. Requires a non-empty `branchName` to take effect.
 * @param {string}  [opts.branchName] the `avenue/<task_id>` branch ref to create (avenueMode only).
 * @returns {Promise<{ worktree: string, sandboxDataDir: string, replayArmed: boolean, inPlace: boolean, steps: object }>}
 */
export async function restoreSnapshot(snapshotId, opts = {}) {
  const inPlace = opts.inPlace === true;
  const repoRoot = opts.repoRoot || process.cwd();
  const dataDir = opts.dataDir || path.join(repoRoot, '.data');
  const cleanId = sanitizeTaskId(snapshotId);
  // Off `dataDir` to match captureSnapshot — see the note there.
  const snapDir = path.join(dataDir, 'run-snapshots', cleanId);

  // Snapshot must exist before we do anything (clear error, not an obscure ENOENT stack).
  if (!fs.existsSync(snapDir) || !fs.statSync(snapDir).isDirectory()) {
    throw new Error(`restore aborted: snapshot not found at ${snapDir}`);
  }

  // ── --in-place (D-05): auto-backup FIRST, then confirm gate, then (only if confirmed) write live ──
  if (inPlace) {
    // 1) Automatic backup of the CURRENT live state BEFORE any destructive write. This is the
    //    only write performed when unconfirmed, and it targets `.data/run-snapshots/`, not live.
    const backupId = `_backup-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    let backupDir = null;
    try {
      const backup = captureSnapshot(backupId, { repoRoot, dataDir });
      backupDir = backup.dir;
    } catch (err) {
      process.stderr.write(`[restore-snapshot] in-place auto-backup failed: ${err?.message || err}\n`);
      throw new Error(`restore aborted: could not take the mandatory pre-overwrite backup (${err?.message || err})`);
    }

    // 2) Confirm gate — MUST be strictly true. Abort BEFORE writing any live path.
    if (opts.confirm !== true) {
      throw new Error(
        `in-place restore aborted: explicit confirmation required (opts.confirm must be === true). ` +
        `No live path was written. A backup of the current live state was saved at ${backupDir}.`,
      );
    }

    // 3) Confirmed — overwrite the live checkout + hydrate the live KB in place.
    const steps = reconstructWorkingTree(snapDir, repoRoot, repoRoot);
    let kbHydrated = false;
    try {
      const exportPath = path.join(snapDir, 'kb', 'exports', 'general.json');
      if (fs.existsSync(exportPath)) {
        await hydrateSandbox(exportPath, dataDir, opts.ontologyDir ? { ontologyDir: opts.ontologyDir } : {});
        kbHydrated = true;
      }
    } catch (err) {
      process.stderr.write(`[restore-snapshot] in-place KB hydrate failed: ${err?.message || err}\n`);
    }
    return {
      worktree: repoRoot,
      sandboxDataDir: dataDir,
      replayArmed: fs.existsSync(path.join(snapDir, 'fixtures', 'llm')),
      inPlace: true,
      backupDir,
      steps: { ...steps, kb: kbHydrated },
    };
  }

  // ── Default (D-04): isolated sandbox worktree + sandbox LLM_PROXY_DATA_DIR ──
  const restoreRoot = opts.restoreRoot || runRestoresRoot(repoRoot);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const worktree = path.join(restoreRoot, `${cleanId}-${stamp}`);
  const sandboxDataDir = path.join(worktree, '.data');
  fs.mkdirSync(restoreRoot, { recursive: true });

  // 1) Worktree at the captured SHA — the ONE fatal step (no SHA → nothing to restore onto).
  const sha = readTextIfExists(path.join(snapDir, 'git-sha.txt')).trim();
  if (!sha) {
    throw new Error(`restore aborted: snapshot ${cleanId} has no captured git SHA (git-sha.txt missing/empty)`);
  }
  // avenueMode (Phase 87, AVN-05): create a NAMED `avenue/<task_id>` branch worktree instead of
  // the detached default so the avenue's edits persist as commits on a real branch (Plan 03/05).
  // When avenueMode is NOT requested, the `--detach` argv below is preserved BYTE-FOR-BYTE — the
  // regression-critical default that cells + repro-restore depend on (RESEARCH §4: the ONE change).
  const avenueMode = opts.avenueMode === true && typeof opts.branchName === 'string' && opts.branchName.length > 0;
  // `independentRepo` (2026-08-23) repoints the sandbox's project identity by giving it its own
  // `.git` — see materializeIndependentRepo for the measurement that motivates it. It is
  // incompatible with avenueMode, whose whole purpose is a NAMED branch in the ORIGIN repo that
  // outlives the sandbox: a clone's branch would be unreachable from here. Fail loudly rather
  // than silently picking one, so a caller asking for both learns it cannot have both.
  const independentRepo = opts.independentRepo === true;
  if (independentRepo && avenueMode) {
    throw new Error(
      'restore aborted: independentRepo and avenueMode are mutually exclusive — an avenue branch ' +
        'must live in the origin repo, but an independent clone has its own object store',
    );
  }
  if (independentRepo) {
    const made = materializeIndependentRepo({ repoRoot, worktree, sha });
    if (!made.ok) {
      throw new Error(`restore aborted: independent clone of ${repoRoot} at ${sha}: ${made.stderr}`);
    }
  } else {
    const wtArgs = buildWorktreeAddArgs({ worktree, sha, avenueMode, branchName: opts.branchName });
    const wt = git(wtArgs, repoRoot);
    if (!wt.ok) {
      throw new Error(`restore aborted: 'git worktree add ${worktree} ${sha}' failed: ${wt.stderr.trim()}`);
    }
  }

  // 2-4) Submodules → dirty patch → untracked (best-effort, per-step status).
  const steps = reconstructWorkingTree(snapDir, repoRoot, worktree);

  // 5) KB → SANDBOX database ONLY (hydrateSandbox imports into sbx_<hash(sandboxDataDir)>, never live).
  //    Best-effort: km-core may be absent (kb-capture lazy-imports it) — a hydrate failure
  //    leaves the sandbox obviously incomplete rather than crashing the whole restore.
  let kbHydrated = false;
  try {
    const exportPath = path.join(snapDir, 'kb', 'exports', 'general.json');
    if (fs.existsSync(exportPath)) {
      await hydrateSandbox(exportPath, sandboxDataDir, opts.ontologyDir ? { ontologyDir: opts.ontologyDir } : {});
      kbHydrated = true;
    } else {
      process.stderr.write(`[restore-snapshot] no KB export at ${exportPath}; sandbox KB left empty\n`);
    }
  } catch (err) {
    process.stderr.write(`[restore-snapshot] sandbox KB hydrate failed: ${err?.message || err}\n`);
  }

  // 6) Env/config into the sandbox + arm replay (LLM_PROXY_DATA_DIR=<sandbox>/.data).
  let configWritten = false;
  try {
    fs.mkdirSync(sandboxDataDir, { recursive: true });
    for (const name of ['env-allowlist.json', 'llm-settings.json']) {
      const src = path.join(snapDir, name);
      if (fs.existsSync(src)) fs.copyFileSync(src, path.join(sandboxDataDir, name));
    }
    // Record/replay fixtures convention (Plan 06): <snap>/fixtures, replay reads <dir>/llm/.
    const fixturesDir = path.join(snapDir, 'fixtures');
    const replayArmed = fs.existsSync(path.join(fixturesDir, 'llm'));
    // Arm the sandbox: the replay run points LLM_PROXY_DATA_DIR at the sandbox and reads
    // fixtures from the snapshot. Written as a sidecar the operator/CLI can `source`/read.
    fs.writeFileSync(
      path.join(sandboxDataDir, 'repro-replay.json'),
      JSON.stringify(
        {
          snapshot_id: cleanId,
          LLM_PROXY_DATA_DIR: sandboxDataDir,
          replay_from: replayArmed ? path.join(fixturesDir, 'llm') : null,
          replay_armed: replayArmed,
        },
        null,
        2,
      ),
    );
    configWritten = true;

    return {
      worktree,
      sandboxDataDir,
      replayArmed,
      inPlace: false,
      // avenueMode records the created branch for observability; null on the detached default.
      steps: { worktree: true, branch: avenueMode ? opts.branchName : null, ...steps, kb: kbHydrated, config: configWritten },
    };
  } catch (err) {
    process.stderr.write(`[restore-snapshot] env/config arm failed: ${err?.message || err}\n`);
    return {
      worktree,
      sandboxDataDir,
      replayArmed: false,
      inPlace: false,
      steps: { worktree: true, branch: avenueMode ? opts.branchName : null, ...steps, kb: kbHydrated, config: configWritten },
    };
  }
}
