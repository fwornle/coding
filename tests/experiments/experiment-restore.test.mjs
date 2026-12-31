// tests/experiments/experiment-restore.test.mjs
// RUN-01 / SC#4 proof for lib/experiments/experiment-restore.mjs.
//
// Task 1: digestRestoredState determinism + order-invariance + one-byte sensitivity,
//         and restoreForCell wiring the shipped rig with inPlace:false (D-10 sandbox).
// Task 2: assertRepeatsIdentical byte-identical-or-abort (D-11/D-12) + the operator CLI
//         (scripts/experiment-restore.mjs) match/divergence exit-code contract.
//
// Pure unit suite for the digest/assert logic — no real snapshot, no real git worktree:
// the restore seam is an injected stub. The CLI behaviours are driven end-to-end via
// spawnSync of the script under an EXPERIMENT_RESTORE_FAKE seam so no live restore runs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  digestRestoredState,
  restoreForCell,
  assertRepeatsIdentical,
  runVariantRepeats,
  neutralizeSandboxRules,
  neutralizeSandboxKnowledge,
} from '../../lib/experiments/experiment-restore.mjs';
import { buildWorktreeAddArgs } from '../../lib/repro/restore-snapshot.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.resolve(__dirname, '..', '..', 'scripts', 'experiment-restore.mjs');
const HEX64 = /^[0-9a-f]{64}$/;

/** Make a throwaway sandbox `.data` tree with a KB dir + llm-settings.json. */
function makeSandbox({ kbFiles = {}, settings = '{}' } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'exp-restore-test-'));
  const dataDir = path.join(root, '.data');
  const kbDir = path.join(dataDir, 'knowledge-graph');
  fs.mkdirSync(kbDir, { recursive: true });
  for (const [rel, content] of Object.entries(kbFiles)) {
    const dst = path.join(kbDir, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.writeFileSync(dst, content);
  }
  if (settings !== null) fs.writeFileSync(path.join(dataDir, 'llm-settings.json'), settings);
  return { root, dataDir, kbDir, settingsPath: path.join(dataDir, 'llm-settings.json') };
}

// ---------------------------------------------------------------------------
// neutralizeSandboxRules — strip restored project-rules files (sandbox-escape fix, 2026-07-23)
// ---------------------------------------------------------------------------

test('neutralizeSandboxRules: removes CLAUDE.md / AGENTS.md / copilot-instructions and returns them', () => {
  const wt = fs.mkdtempSync(path.join(os.tmpdir(), 'exp-rules-test-'));
  fs.writeFileSync(path.join(wt, 'CLAUDE.md'), 'Primary working directory: /Users/x/coding');
  fs.writeFileSync(path.join(wt, 'AGENTS.md'), 'rules');
  fs.mkdirSync(path.join(wt, '.github'), { recursive: true });
  fs.writeFileSync(path.join(wt, '.github', 'copilot-instructions.md'), 'copilot rules');
  // A non-rules file must be left untouched.
  fs.writeFileSync(path.join(wt, 'README.md'), 'keep me');

  const removed = neutralizeSandboxRules(wt);

  assert.ok(removed.includes('CLAUDE.md'));
  assert.ok(removed.includes('AGENTS.md'));
  assert.ok(removed.includes(path.join('.github', 'copilot-instructions.md')));
  assert.equal(fs.existsSync(path.join(wt, 'CLAUDE.md')), false);
  assert.equal(fs.existsSync(path.join(wt, 'AGENTS.md')), false);
  assert.equal(fs.existsSync(path.join(wt, '.github', 'copilot-instructions.md')), false);
  assert.equal(fs.existsSync(path.join(wt, 'README.md')), true, 'non-rules files are untouched');
});

test('neutralizeSandboxRules: fail-soft — no rules files present is a no-op returning []', () => {
  const wt = fs.mkdtempSync(path.join(os.tmpdir(), 'exp-rules-empty-'));
  assert.deepEqual(neutralizeSandboxRules(wt), []);
});

test('neutralizeSandboxRules: an empty/undefined worktree returns [] (never throws)', () => {
  assert.deepEqual(neutralizeSandboxRules(''), []);
  assert.deepEqual(neutralizeSandboxRules(undefined), []);
});

// ---------------------------------------------------------------------------
// neutralizeSandboxKnowledge — strip the restored KB corpus + the agent-memory pointer
// (kb-off leak audit, 2026-08-23)
// ---------------------------------------------------------------------------
//
// WHY. `kb-off` sets CODING_KNOWLEDGE_INJECTION=0, which suppresses the injection SEAM but not
// the knowledge: a restored snapshot still ships the 45 MB graph export, 989 insight files, and
// a `.claude/settings.local.json` allow-list naming the host's agent-memory directory by
// absolute path. Auditing all 18 cells of the 2026-08-22 A/B from their own transcripts, 13
// followed that pointer — for one it was the FIRST tool call, straight to the file stating the
// graded answer. Both arms then scored 3/3 and the comparison carried no information.

test('neutralizeSandboxKnowledge: removes the KB corpus and the agent-memory pointer', () => {
  const wt = fs.mkdtempSync(path.join(os.tmpdir(), 'exp-kb-test-'));
  fs.mkdirSync(path.join(wt, '.data', 'knowledge-graph', 'exports'), { recursive: true });
  fs.writeFileSync(path.join(wt, '.data', 'knowledge-graph', 'exports', 'general.json'), '{"nodes":[]}');
  fs.mkdirSync(path.join(wt, '.data', 'observation-export'), { recursive: true });
  fs.writeFileSync(path.join(wt, '.data', 'observation-export', 'insights.json'), '[]');
  // The sampler's derived output: fact sets are the ANSWER KEY for the graded conjunctions, and
  // the frozen insight population is the treatment corpus. Tracking these for reproducibility
  // must not put them in reach of kb-off.
  fs.mkdirSync(path.join(wt, '.data', 'kb-ab-sampler', 'facts'), { recursive: true });
  for (const f of ['kb-ab-sampler/specs/s.yaml', 'kb-eval/coding.json']) {
    fs.mkdirSync(path.dirname(path.join(wt, 'config', f)), { recursive: true });
    fs.writeFileSync(path.join(wt, 'config', f), 'answers');
  }
  fs.writeFileSync(
    path.join(wt, '.data', 'kb-ab-sampler', 'facts', 'kbm-x.json'),
    '{"facts":[{"source":"node_modules/@fwornle/km-core","why":"the root cause"}]}',
  );
  fs.mkdirSync(path.join(wt, 'knowledge-management', 'insights'), { recursive: true });
  fs.writeFileSync(path.join(wt, 'knowledge-management', 'insights', 'a.md'), 'the fix is persistOnClose false');
  fs.mkdirSync(path.join(wt, '.planning'), { recursive: true });
  fs.writeFileSync(path.join(wt, '.planning', 'STATE.md'), 'state');
  fs.mkdirSync(path.join(wt, '.specstory'), { recursive: true });
  // The learning checkout: verbatim transcripts of the sessions that solved the task, and the KB.
  fs.mkdirSync(path.join(wt, '.coding', 'history', '2026', '10'), { recursive: true });
  fs.writeFileSync(path.join(wt, '.coding', 'history', '2026', '10', 's.jsonl'), '{"text":"the fix is persistOnClose false"}');
  fs.mkdirSync(path.join(wt, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(wt, '.claude', 'settings.local.json'), '{"permissions":{"allow":["Bash(ls ~/.claude/projects/-x/memory/foo.md)"]}}');
  // Ordinary source must survive — this strips knowledge, not the repo.
  fs.mkdirSync(path.join(wt, 'src'), { recursive: true });
  fs.writeFileSync(path.join(wt, 'src', 'index.js'), 'export const x = 1;');

  const removed = neutralizeSandboxKnowledge(wt);

  assert.ok(removed.includes(path.join('.claude', 'settings.local.json')), 'the memory pointer must go');
  assert.ok(removed.includes(path.join('.data', 'knowledge-graph')));
  assert.ok(removed.includes('knowledge-management'));
  assert.equal(fs.existsSync(path.join(wt, '.claude', 'settings.local.json')), false);
  assert.equal(
    fs.existsSync(path.join(wt, '.data', 'knowledge-graph', 'exports', 'general.json')), false,
    'the KB export is the corpus kb-on injects — kb-off must not be able to grep it',
  );
  assert.equal(fs.existsSync(path.join(wt, 'knowledge-management', 'insights', 'a.md')), false);
  assert.ok(removed.includes('.coding'), 'the learning checkout must go');
  assert.equal(
    fs.existsSync(path.join(wt, '.coding', 'history', '2026', '10', 's.jsonl')), false,
    'a session transcript records the solution — kb-off must not be able to grep it',
  );
  assert.ok(removed.includes(path.join('.data', 'kb-ab-sampler')));
  for (const dir of ['kb-ab-sampler', 'kb-eval']) {
    assert.ok(removed.includes(path.join('config', dir)));
    assert.deepEqual(fs.readdirSync(path.join(wt, 'config', dir)), [], 'the answers are gone');
  }
  assert.equal(
    fs.existsSync(path.join(wt, '.data', 'kb-ab-sampler', 'facts', 'kbm-x.json')), false,
    'a fact set is the graded answer key — kb-off must not be able to read it out of the sandbox',
  );
  assert.equal(fs.existsSync(path.join(wt, 'src', 'index.js')), true, 'ordinary source is untouched');
});

test('neutralizeSandboxKnowledge: stripped directories are recreated EMPTY, not deleted', () => {
  // A consumer that opens `.data/knowledge-graph` should find an empty dir, not an ENOENT that
  // surfaces as a cell crash and gets misread as a harness failure.
  const wt = fs.mkdtempSync(path.join(os.tmpdir(), 'exp-kb-empty-'));
  fs.mkdirSync(path.join(wt, '.data', 'knowledge-graph'), { recursive: true });
  fs.writeFileSync(path.join(wt, '.data', 'knowledge-graph', 'g.json'), '{}');

  neutralizeSandboxKnowledge(wt);

  const dir = path.join(wt, '.data', 'knowledge-graph');
  assert.equal(fs.existsSync(dir), true, 'the directory must still exist');
  assert.deepEqual(fs.readdirSync(dir), [], 'but be empty');
});

test('neutralizeSandboxKnowledge: fail-soft on absent paths and empty/undefined worktree', () => {
  const wt = fs.mkdtempSync(path.join(os.tmpdir(), 'exp-kb-none-'));
  assert.deepEqual(neutralizeSandboxKnowledge(wt), []);
  assert.deepEqual(neutralizeSandboxKnowledge(''), []);
  assert.deepEqual(neutralizeSandboxKnowledge(undefined), []);
});

// ---------------------------------------------------------------------------
// Task 1: digestRestoredState
// ---------------------------------------------------------------------------

test('digestRestoredState returns a stable 64-char hex sha256 over identical bytes', () => {
  const s = makeSandbox({ kbFiles: { 'a.json': '{"n":1}', 'b.json': '{"n":2}' } });
  const d1 = digestRestoredState({ gitSha: 'abc', kbDir: s.kbDir, settingsPath: s.settingsPath });
  const d2 = digestRestoredState({ gitSha: 'abc', kbDir: s.kbDir, settingsPath: s.settingsPath });
  assert.match(d1, HEX64);
  assert.equal(d1, d2);
});

test('digestRestoredState is invariant to file creation/read order (sorted manifest)', () => {
  // Two sandboxes with the SAME file contents written in a DIFFERENT sequence.
  const a = makeSandbox({ kbFiles: {} });
  fs.writeFileSync(path.join(a.kbDir, 'a.json'), '{"n":1}');
  fs.writeFileSync(path.join(a.kbDir, 'z.json'), '{"n":26}');
  const b = makeSandbox({ kbFiles: {} });
  fs.writeFileSync(path.join(b.kbDir, 'z.json'), '{"n":26}');
  fs.writeFileSync(path.join(b.kbDir, 'a.json'), '{"n":1}');

  const da = digestRestoredState({ gitSha: 'abc', kbDir: a.kbDir, settingsPath: a.settingsPath });
  const db = digestRestoredState({ gitSha: 'abc', kbDir: b.kbDir, settingsPath: b.settingsPath });
  assert.equal(da, db);
});

test('digestRestoredState changes when a single KB byte changes', () => {
  const base = makeSandbox({ kbFiles: { 'a.json': '{"n":1}' } });
  const d0 = digestRestoredState({ gitSha: 'abc', kbDir: base.kbDir, settingsPath: base.settingsPath });
  fs.writeFileSync(path.join(base.kbDir, 'a.json'), '{"n":2}'); // one byte differs
  const d1 = digestRestoredState({ gitSha: 'abc', kbDir: base.kbDir, settingsPath: base.settingsPath });
  assert.notEqual(d0, d1);
});

test('CR-01: digestRestoredState IGNORES the per-sandbox dolt-database marker', () => {
  // hydrateSandbox writes knowledge-graph/dolt-database naming the sandbox's Dolt database,
  // derived from the sandbox PATH, so two identical restores into two sandboxes carry
  // different names. The proof MUST digest only the canonical exports/, so the marker must
  // NOT flip the digest — else a correct restore aborts.
  const s = makeSandbox({ kbFiles: { 'exports/general.json': '{"nodes":1}' } });
  fs.writeFileSync(path.join(s.kbDir, 'dolt-database'), 'sbx_0000000000000001\n');
  const d0 = digestRestoredState({ gitSha: 'abc', kbDir: s.kbDir, settingsPath: s.settingsPath });

  // A second restore into another sandbox: a different database name.
  fs.writeFileSync(path.join(s.kbDir, 'dolt-database'), 'sbx_00000000000000ff\n');
  const d1 = digestRestoredState({ gitSha: 'abc', kbDir: s.kbDir, settingsPath: s.settingsPath });
  assert.equal(d1, d0, 'the dolt-database marker must not change the digest (CR-01)');

  // But the canonical export IS still part of the proof — a one-byte change there flips it.
  fs.writeFileSync(path.join(s.kbDir, 'exports', 'general.json'), '{"nodes":2}');
  const d2 = digestRestoredState({ gitSha: 'abc', kbDir: s.kbDir, settingsPath: s.settingsPath });
  assert.notEqual(d2, d0, 'canonical exports/general.json must still be digested');
});

test('digestRestoredState changes when the git_sha changes', () => {
  const s = makeSandbox({ kbFiles: { 'a.json': '{"n":1}' } });
  const d0 = digestRestoredState({ gitSha: 'abc', kbDir: s.kbDir, settingsPath: s.settingsPath });
  const d1 = digestRestoredState({ gitSha: 'def', kbDir: s.kbDir, settingsPath: s.settingsPath });
  assert.notEqual(d0, d1);
});

test('digestRestoredState changes when the routing config changes', () => {
  const s = makeSandbox({ kbFiles: { 'a.json': '{"n":1}' }, settings: '{"a":1}' });
  const d0 = digestRestoredState({ gitSha: 'abc', kbDir: s.kbDir, settingsPath: s.settingsPath });
  fs.writeFileSync(s.settingsPath, '{"a":2}');
  const d1 = digestRestoredState({ gitSha: 'abc', kbDir: s.kbDir, settingsPath: s.settingsPath });
  assert.notEqual(d0, d1);
});

test('digestRestoredState does not throw on an absent kbDir or settingsPath', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'exp-restore-absent-'));
  const d = digestRestoredState({
    gitSha: 'abc',
    kbDir: path.join(root, 'no-such-kb'),
    settingsPath: path.join(root, 'no-such-settings.json'),
  });
  assert.match(d, HEX64);
});

// ---------------------------------------------------------------------------
// Task 1: restoreForCell wires the rig with inPlace:false (D-10)
// ---------------------------------------------------------------------------

test('restoreForCell invokes the injected restore with inPlace:false and returns a digest', async () => {
  const s = makeSandbox({ kbFiles: { 'a.json': '{"n":1}' } });
  let capturedOpts = null;
  const stubRestore = async (snapshotId, opts) => {
    capturedOpts = opts;
    return {
      worktree: s.root, // not a git repo → git_sha resolves to '' fail-soft
      sandboxDataDir: s.dataDir,
      replayArmed: false,
      inPlace: false,
      steps: {},
    };
  };

  const r = await restoreForCell('snap-1', {
    repoRoot: '/repo',
    dataDir: '/repo/.data',
    restore: stubRestore,
  });

  assert.equal(capturedOpts.inPlace, false);
  assert.notEqual(capturedOpts.inPlace, true);
  assert.equal(r.sandboxDataDir, s.dataDir);
  assert.equal(r.worktree, s.root);
  assert.match(r.digest, HEX64);
});

// ---------------------------------------------------------------------------
// Task 2: assertRepeatsIdentical (byte-identical or abort — D-11/D-12)
// ---------------------------------------------------------------------------

test('assertRepeatsIdentical returns the shared digest when all repeats match', () => {
  const shared = 'a'.repeat(64);
  const out = assertRepeatsIdentical([{ digest: shared }, { digest: shared }], { variantName: 'A' });
  assert.equal(out, shared);
});

test('assertRepeatsIdentical throws with BOTH divergent digests on mismatch', () => {
  const d1 = 'a'.repeat(64);
  const d2 = 'b'.repeat(64);
  assert.throws(
    () => assertRepeatsIdentical([{ digest: d1 }, { digest: d2 }], { variantName: 'A' }),
    (err) => err.message.includes(d1) && err.message.includes(d2),
  );
});

test('runVariantRepeats pipes matching restores through the assert and returns the digest', async () => {
  const s = makeSandbox({ kbFiles: { 'a.json': '{"n":1}' } });
  const stubRestore = async () => ({
    worktree: s.root,
    sandboxDataDir: s.dataDir,
    replayArmed: false,
    inPlace: false,
    steps: {},
  });
  const { digest, sandboxes } = await runVariantRepeats('snap-1', 2, {
    repoRoot: '/repo',
    dataDir: '/repo/.data',
    variantName: 'A',
    restore: stubRestore,
  });
  assert.match(digest, HEX64);
  assert.equal(sandboxes.length, 2);
});

test('WR-03: runVariantRepeats rejects repeats < 2 (a determinism proof needs two restores)', async () => {
  const stubRestore = async () => ({
    worktree: '/x', sandboxDataDir: '/x/.data', replayArmed: false, inPlace: false, steps: {},
  });
  await assert.rejects(
    () => runVariantRepeats('snap-1', 1, { restore: stubRestore }),
    /repeats must be an integer >= 2/,
  );
});

// ---------------------------------------------------------------------------
// Task 2: operator CLI exit-code + digest contract (EXPERIMENT_RESTORE_FAKE seam)
// ---------------------------------------------------------------------------

test('CLI exits 0 and prints the shared digest + byte-identical notice for a matching double-restore', () => {
  const res = spawnSync(process.execPath, [CLI, '--snapshot', 'fake-snap', '--repeats', '2'], {
    encoding: 'utf8',
    env: { ...process.env, EXPERIMENT_RESTORE_FAKE: 'match' },
  });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stderr, /[0-9a-f]{64}/);
  assert.match(res.stderr, /byte-identical/);
});

test('CLI exits non-zero and prints both digests for a forced divergence', () => {
  const res = spawnSync(process.execPath, [CLI, '--snapshot', 'fake-snap', '--repeats', '2'], {
    encoding: 'utf8',
    env: { ...process.env, EXPERIMENT_RESTORE_FAKE: 'diverge' },
  });
  assert.notEqual(res.status, 0);
  const digests = res.stderr.match(/[0-9a-f]{64}/g) || [];
  assert.ok(new Set(digests).size >= 2, `expected >=2 distinct digests in stderr, got: ${res.stderr}`);
});

test('CLI exits 2 when --snapshot is missing', () => {
  const res = spawnSync(process.execPath, [CLI, '--repeats', '2'], {
    encoding: 'utf8',
    env: { ...process.env },
  });
  assert.equal(res.status, 2);
});

test('WR-03: CLI exits 2 on --repeats 1 (vacuous determinism proof rejected)', () => {
  const res = spawnSync(process.execPath, [CLI, '--snapshot', 'fake-snap', '--repeats', '1'], {
    encoding: 'utf8',
    env: { ...process.env, EXPERIMENT_RESTORE_FAKE: 'match' },
  });
  assert.equal(res.status, 2, res.stderr);
  assert.match(res.stderr, /at least two restores/);
});

// ── Phase 87 (AVN-05): avenueMode branch option threaded through the rig (hermetic — argv only) ──

test('AVN-05: buildWorktreeAddArgs emits --detach by default (regression anchor)', () => {
  const args = buildWorktreeAddArgs({ worktree: '/wt', sha: 'abc123' });
  assert.deepEqual(args, ['worktree', 'add', '--detach', '/wt', 'abc123']);
});

test('AVN-05: buildWorktreeAddArgs emits -b <branch> when avenueMode requested', () => {
  const args = buildWorktreeAddArgs({ worktree: '/wt', sha: 'abc123', avenueMode: true, branchName: 'avenue/task-9' });
  assert.deepEqual(args, ['worktree', 'add', '-b', 'avenue/task-9', '/wt', 'abc123']);
});

test('AVN-05: avenueMode without a branchName falls back to the detached default', () => {
  const args = buildWorktreeAddArgs({ worktree: '/wt', sha: 'abc123', avenueMode: true, branchName: '' });
  assert.deepEqual(args, ['worktree', 'add', '--detach', '/wt', 'abc123']);
});

test('AVN-05: restoreForCell threads avenueMode+branchName into the rig call', async () => {
  let seen = null;
  const restoreStub = async (id, o) => {
    seen = o;
    // Minimal shape restoreForCell needs: a non-git worktree so gitHead → '' (no .git → no throw).
    return { worktree: fs.mkdtempSync(path.join(os.tmpdir(), 'avn-cell-')), sandboxDataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'avn-sb-')) };
  };
  await restoreForCell('snap-1', { avenueMode: true, branchName: 'avenue/task-7', restore: restoreStub });
  assert.equal(seen.avenueMode, true);
  assert.equal(seen.branchName, 'avenue/task-7');
  assert.equal(seen.inPlace, false, 'restoreForCell must never select the destructive in-place path');
});

test('AVN-05: restoreForCell omits avenue opts when not requested (detached default preserved)', async () => {
  let seen = null;
  const restoreStub = async (id, o) => {
    seen = o;
    return { worktree: fs.mkdtempSync(path.join(os.tmpdir(), 'avn-cell-')), sandboxDataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'avn-sb-')) };
  };
  await restoreForCell('snap-1', { restore: restoreStub });
  assert.equal(seen.avenueMode, undefined, 'no avenueMode leaks onto the default restore call');
  assert.equal(seen.branchName, undefined, 'no branchName leaks onto the default restore call');
});
