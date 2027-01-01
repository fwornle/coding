#!/usr/bin/env node

/**
 * Fast-path wrapper for combined-status-line.js
 * 
 * Reads cached rendered output first (<30s old). Only falls back to full
 * generation when cache is stale. This avoids the 18+s ES module resolution
 * penalty under system load that causes tmux status bar to blank.
 *
 * The cache is keyed per-project so each tmux window gets its own underline.
 * TMUX_PANE_PATH is set by tmux via #{pane_current_path} expansion in .tmux.conf.
 */

import { readFileSync, statSync, existsSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';

const __dirname = dirname(fileURLToPath(import.meta.url));
const codingRepo = process.env.CODING_REPO || join(__dirname, '..');

// The cache key comes from the shared builder, exactly as the writer
// (combined-status-line.js) and the other reader (status-line-fast.cjs) do.
//
// This file used to rebuild the suffix from its own copy of the rule — the
// precise drift lib/statusline/pane-cache-key.cjs was written to prevent, and
// it had already fallen behind: it never learned the `agent` component, so a
// claude pane and an opencode pane on one project read each other's cached
// line. Adding a feature component would have widened that gap to two, with
// the failure mode "the toggle did not work" rather than a visible error.
const require = createRequire(import.meta.url);
const { paneIdentity } = require(join(codingRepo, 'lib', 'statusline', 'pane-cache-key.cjs'));
const { suffix: cacheSuffix } = paneIdentity();
const { statusLineDir } = require(join(codingRepo, 'lib', 'paths', 'data-home.cjs'));
const cacheFile = join(statusLineDir(), `combined-status-line-cache${cacheSuffix}.txt`);

// The `statusline` feature, off: print nothing and exit 0 before touching the
// cache. Exit 0 matters — tmux's status-right is wrapped in
// `#(... || echo '[Status Offline]')`, and a non-zero exit would replace the
// deliberately-empty line with an outage banner. See lib/statusline/feature-gate.cjs.
const { statuslineEnabled } = require(join(codingRepo, 'lib', 'statusline', 'feature-gate.cjs'));
if (!statuslineEnabled()) {
  process.stdout.write('');
  process.exit(0);
}

// Invalidation flag — `px` toggle writes this to force immediate re-render
const invalidateFlag = join(statusLineDir(), 'statusline-invalidate');
let cacheInvalidated = false;
try {
  if (existsSync(invalidateFlag)) {
    const flagAge = Date.now() - statSync(invalidateFlag).mtimeMs;
    if (flagAge < 10000) cacheInvalidated = true;
    // Remove flag after reading (one-shot)
    try { (await import('fs')).unlinkSync(invalidateFlag); } catch {}
  }
} catch {}

// Fast path: serve from cache if fresh (<10s) and not invalidated
try {
  if (!cacheInvalidated && existsSync(cacheFile)) {
    const stat = statSync(cacheFile);
    const ageMs = Date.now() - stat.mtimeMs;
    if (ageMs < 10000) {
      // CRITICAL: do NOT .trim() here — the producer LEFT-pads with spaces to
      // a stable cell count so tmux repaints the full status-right area every
      // render (tmux does not auto-clear cells when content shrinks). Trim
      // would strip those leading spaces and re-introduce the residue bug
      // (the "12:411" / "07:407" leftover-digit artifacts and the SYS:ERR-
      // overlay residue). Strip the line terminator only.
      const cached = readFileSync(cacheFile, 'utf8').replace(/\r?\n$/, '');
      if (cached.trimEnd()) {
        process.stdout.write(cached + '\n');
        process.exit(0);
      }
    }
  }
} catch {
  // Cache read failed — fall through to full generation
}

// Slow path: run full combined-status-line.js
const { spawn } = await import('child_process');
const env = { ...process.env, CODING_REPO: codingRepo };

const child = spawn('node', [join(__dirname, 'combined-status-line.js')], {
  env,
  stdio: 'inherit'
});

child.on('exit', (code) => {
  process.exit(code || 0);
});