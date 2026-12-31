#!/usr/bin/env node

/**
 * Combined Status Line: Constraint Monitor + Semantic Analysis
 * 
 * Shows status of both live guardrails and semantic analysis services
 */

import fs, { readFileSync, writeFileSync, existsSync } from 'fs';
import path, { join, dirname, basename } from 'path';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
import { execSync } from 'child_process';
import { getTimeWindow, getShortTimeWindow } from './timezone-utils.js';
import { lslListAll } from './lsl-paths.js';
import { UKBProcessManager } from './ukb-process-manager.js';
// CommonJS on purpose — status-line-fast.cjs requires the same file, so the
// gauge has exactly one implementation instead of the duplicate-and-keep-in-sync
// arrangement that LIFECYCLE_ICONS and _lastContentTimestampMs live with.
import contextGauge from '../lib/statusline/context-gauge.cjs';
import { networkBadge, networkBadgeTmux } from '../lib/network/location-probe.mjs';
import paneCacheKey from '../lib/statusline/pane-cache-key.cjs';
import featureGate from '../lib/statusline/feature-gate.cjs';
import { visibleCellWidth } from '../lib/statusline/visible-cell-width.cjs';
import { markClickable, buildProjectTag, decorate as decorateClickable } from '../lib/statusline/clickable.cjs';
import { loadFeatures } from '../lib/features/index.mjs';
import { stateDir } from '../lib/paths/index.mjs';
import { isToolsRepo } from '../lib/scope/index.mjs';
import { restartingServices } from '../lib/health/deliberate-restart.mjs';
import { OK_SERVICE_STATUSES } from '../lib/health/violations.mjs';
import { repoHistoryDir } from '../lib/history/paths.cjs';
import { readState as readReleaseState } from '../lib/install/release-check.mjs';

const { statusLeftReserveCells } = paneCacheKey;

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = process.env.CODING_REPO || join(__dirname, '..');

/**
 * The active feature set, as a plain {id: boolean} map.
 *
 * Reads the resolver directly (mtime-cached, so a render costs a stat()) and
 * falls back to all-on if anything goes wrong. Fail-OPEN is the right default
 * here and only here: a status line that silently drops half its badges because
 * a config file was briefly unreadable looks exactly like a broken system, and
 * would send the reader hunting for an outage that does not exist. Everything
 * that STARTS a process fails closed instead.
 */
function readFeatures() {
  try {
    const resolved = loadFeatures();
    return Object.fromEntries(
      Object.entries(resolved.features).map(([id, f]) => [id, f.enabled]),
    );
  } catch {
    return new Proxy({}, { get: () => true });
  }
}

// Phase 51 Plan 10: Sub-agent freshness sourced from heartbeat files written
// by lib/lsl/live/* daemons, NOT a re-walk of <parent>/subagents/. Cached
// after first dynamic import so per-tick overhead is one property lookup.
let _registryReader = null;
async function getRegistryReader() {
  if (_registryReader) return _registryReader;
  _registryReader = await import('../lib/lsl/registry-reader.mjs');
  return _registryReader;
}

// Identity passthrough. tmux right-aligns status-right against the pane's
// actual right edge on its own; any trailing characters we add (spaces,
// NBSP, anything) become the right-most cells and push our content left.
// Verified empirically by appending NBSPs and watching the time string
// shift one cell leftward per NBSP added.
//
// Earlier versions of this function did codepoint-targeted padding and
// added an "anti-strip" NBSP terminator. Both were attempts to mask a
// separate bug -- residue from previous wider renders persisting in the
// status-right area when content shrank between renders. The actual fix
// for that residue is the per-pane cache key
// (combined-status-line-cache-<project>-w<paneWidth>.txt) plus stopping
// from emitting trailing whitespace; once those landed, the padding became
// unnecessary and actually counter-productive.
//
// A residual 1-2 cell gap between the visible content and the pane's
// actual right edge remains. Mechanism unidentified -- not status-right-length,
// not status-justify, not window-status-separator. Likely tmux's internal
// margin around `#[range=right]`. The cells are empty (no stale text).
function padStatusLine(str) {
  return String(str);
}

// Visible-cell width lives in its own module so the tests measure with the
// exact function the padder targets, instead of a second copy that drifts.
// See lib/statusline/visible-cell-width.cjs.

// Activity-lifecycle ramp for the per-project bubbles and the [📚] observation
// badge: one glyph, five shades, monotonically darker as the signal ages.
//
// Why a coloured glyph and not emoji: Unicode has exactly ONE green circle
// (🟢 U+1F7E2), so a green fade is impossible with emoji — which is why the
// ladder used to detour through 🟠 (orange) and 🟤 (brown) for its middle rungs.
// Those read as different *states*, not as a fading green, and the hue swing
// carried no meaning. A 1-cell ● tinted through a green ramp is a real
// luminance scale, so "older" is legible without a legend.
//
// Width: ● is U+25CF, EAW=Ambiguous ⇒ 1 cell in both tmux and xterm.js under a
// non-East-Asian locale (measured: tmux cursor advance = 1). visibleCellWidth()
// already lands on 1 for it via the narrow fallthrough, and already strips
// #[...] markers as zero-width, so neither needs changing. Unlike the emoji it
// replaces, ● needs no `codepoint-widths` entry in ~/.tmux.conf to stay aligned.
//
// 256-colour indices, not #RRGGBB: this string is emitted through a tmux
// `#(...)` shell substitution, and tmux re-parses that output for formats where
// `#` is itself the escape introducer. Indices keep the payload free of `#`
// outside the `#[...]` markers. Hex equivalents noted for reference.
const LIFECYCLE_ICONS = {
  ACTIVE:   '#[fg=colour41]●#[fg=default]',   // #00d75f  bright green
  COOLING:  '#[fg=colour34]●#[fg=default]',   // #00af00  mid green
  FADING:   '#[fg=colour28]●#[fg=default]',   // #008700  dark green
  INACTIVE: '#[fg=colour22]●#[fg=default]',   // #005f00  very dark green
  SLEEPING: '#[fg=colour238]●#[fg=default]',  // #444444  grey — off the green scale
};

// Severity dots for the badge states ([🏥] health, [🔒] constraints, [📚]
// knowledge pipeline, [🧠] online learning).
//
// Same principle as LIFECYCLE_ICONS, applied to the other half of the bar: the
// LABEL stays an emoji because it identifies *what* the badge is about, while
// the STATE becomes a tinted dot because it only ever encodes *how bad it is*.
// Before this split the bar mixed two dot idioms side by side — coloured ●
// project bubbles next to a 🟡 emoji dot in [🔒78%🟡5] — which read as two
// unrelated scales. OK deliberately reuses the ramp's Active green so "green
// means fine" is one language across the whole line.
//
// Deliberately NOT converted: ⏰ (stale), ⏳ (pending), 🔇 (suppressed),
// ❓ (unknown), 🚫 (blocked). Those are not severities — they say *why* a badge
// is not green, and collapsing them into one amber dot would destroy that. A
// dot scale can only express "how bad", never "what happened".
const STATE_DOTS = {
  OK:   '#[fg=colour41]●#[fg=default]',   // #00d75f  healthy      (was ✅)
  WARN: '#[fg=colour214]●#[fg=default]',  // #ffaf00  warning      (was 🟡)
  CRIT: '#[fg=colour196]●#[fg=default]',  // #ff0000  critical     (was ❌ / 🔴)
  IDLE: '#[fg=colour238]●#[fg=default]',  // #444444  idle/offline (was ⚫ / 💤)
};

// Alarm dots — same 1-cell ● as everything else, but BOLD on the brightest
// hue. These replace the 🟡 / 🔴 emoji that were kept deliberately so an alarm
// would "break the pattern to catch the eye" rather than read as one more point
// on the green fade ramp. That intent is preserved here without the emoji: on a
// line of dim, un-bolded green and grey dots, a bold pure-red ● is the only
// high-intensity mark, so it still breaks the pattern — it just does it in one
// cell instead of two, and needs no codepoint-widths override in ~/.tmux.conf.
//
// Kept SEPARATE from STATE_DOTS.WARN/CRIT on purpose: those mark a badge's own
// severity ([🔒], [🏥]) where there is exactly one dot and nothing to compete
// with. ALARM_DOTS are for dots that sit INSIDE a row of other dots — the
// per-project session list — where salience has to be won, not assumed.
const ALARM_DOTS = {
  WARN: '#[fg=colour214,bold]●#[fg=default,nobold]',  // #ffaf00 bold  (was 🟡)
  CRIT: '#[fg=colour196,bold]●#[fg=default,nobold]',  // #ff0000 bold  (was 🔴)
};

// How long a just-opened tmux session may show no LSL heartbeat before the
// badge treats it as a fault rather than as start-up.
//
// Sized against what actually has to happen in that window: the launcher POSTs
// etm_ensure, the coordinator spawns the ETM, and the ETM heartbeats on its
// first poll. That is normally a second or two. 60s is generous on purpose —
// the cost of being generous is a slightly late alarm on a genuinely broken
// launch, while the cost of being tight is the false red badge on every single
// session open, which is the bug being fixed.
const LSL_STARTUP_GRACE_MS = 60_000;

// Left-pad a status-line payload with regular spaces so tmux always allocates
// the same number of cells for status-right, regardless of payload length.
//
// Why this is needed: tmux does NOT auto-clear cells when status-right content
// shrinks render-to-render. If a previous render filled N cells and the next
// render fills N-K cells, the rightmost K cells of the previous render leak
// through. This is the mechanism behind the "shifted left + leftover
// characters" bug, observed acutely when a transient SYS:ERR / SYS:TIMEOUT
// fallback (~10 cells) replaced the normal ~100-130 cell render. tmux's known
// limitation, not a producer bug; the only way to suppress it without
// patching tmux is to keep the producer's output cell-count constant.
//
// Padding is LEADING because trailing whitespace in tmux #(...) substitutions
// is stripped (and any non-stripped trailing chars push our content one cell
// leftward — see padStatusLine commentary above).
//
// Target cells: TMUX_PANE_WIDTH if available, else 200 (the
// status-right-length cap configured by tmux-session-wrapper.sh:49). tmux
// truncates content longer than status-right-length from the LEFT, so an
// over-pad never eats into the visible right-anchored content.
// tmux draws status-left and status-right into the SAME window row. Padding
// status-right to the full pane width makes (status-left + status-right)
// exceed window_width at narrow widths — tmux then overlaps/overruns the two,
// and xterm.js (VS Code) leaks the rightmost cells of the previous frame as
// trailing residue (the "12:59)] 1" artifact). The residue is pane-width
// dependent: invisible when wide, visible once the pane is narrow enough that
// the 22-cell status-left no longer fits alongside a full-width status-right.
//
// Fix: reserve the cells status-left occupies so status-left + status-right
// exactly equals window_width at every size. status-left is `[#{session_name}] `
// (see ~/.tmux.conf), so its width is name.length + 3 (`[`, `]`, trailing
// space), capped at status-left-length. session name + cap are passed via env;
// when absent we reserve 0 and fall back to the prior full-width behavior.
// statusLeftReserveCells now lives in lib/statusline/pane-cache-key.cjs, because
// it is a CACHE KEY component: it decides the padded width, so two panes that
// disagree on it must not share a cache entry. Imported rather than mirrored —
// see that file's `reserve` note.

// Drop content from the LEFT until it fits `target` cells, keeping the right
// edge intact. status-right is right-anchored and the rightmost segments (clock,
// LSL tranche) are the ones worth preserving, so the leading badges are what go.
//
// Splitting has to be token-aware in two ways or it corrupts the payload:
//   • `#[...]` style markers are zero-width and must never be cut in half — half
//     a marker renders as literal text and desynchronises every following style.
//   • a base codepoint plus its VS16 / ZWJ / combining marks is ONE visible cell
//     group; slicing between them changes the rendered width.
// Both are handled by tokenising rather than slicing by code unit.
//
// A leading … marks the elision, so a narrow pane reads as "truncated" rather
// than as badges having silently vanished. The #[fg=default] reset in front of
// it matters: truncation can drop an opening `#[fg=colourN]` while keeping the
// `●#[fg=default]` that closed it, which would otherwise tint the ellipsis and
// the first surviving glyph with whatever style was left active.
function truncateFromLeftToCells(text, target) {
  const ELLIPSIS = '…';                 // U+2026, EAW=Ambiguous ⇒ 1 cell (measured in tmux)
  const budget = target - 1;            // reserve the ellipsis cell
  if (budget <= 0) return ELLIPSIS;
  // Escapes, not literals: VS16 / ZWJ / combining marks are invisible in source
  // and a stray edit could silently delete one.
  const tokens = text.match(/#\[[^\]]*\]|[\s\S][\uFE0F\u200D\u0300-\u036F]*/gu) || [];
  const kept = [];
  let w = 0;
  for (let i = tokens.length - 1; i >= 0; i--) {
    const tw = visibleCellWidth(tokens[i]);
    if (w + tw > budget) break;
    kept.push(tokens[i]);
    w += tw;
  }
  kept.reverse();
  return `#[fg=default]${ELLIPSIS}${kept.join('')}`;
}

// Returns a payload of EXACTLY `target` visible cells whenever target > 0.
//
// The exactness is the whole point: tmux does not clear status-right cells when
// the payload shrinks, so any render-to-render width change leaves the previous
// frame's rightmost cells on screen (the "15:322" trailing-digit artifact). This
// used to return `text` untouched when it already met or exceeded the target,
// which made the width content-dependent in exactly the case where content is
// biggest — narrow panes — and reintroduced the residue there. Over-long content
// is now truncated to the target instead of being emitted at its natural width.
function leftPadToStableCellWidth(text, paneWidth) {
  const target = (parseInt(paneWidth, 10) || 200) - statusLeftReserveCells();
  // Non-positive target means status-left alone already fills the row; there is
  // no sane payload, so emit the text unchanged rather than blanking the bar.
  if (target <= 0) return text;
  let body = text;
  let cur = visibleCellWidth(body);
  if (cur > target) {
    body = truncateFromLeftToCells(body, target);
    cur = visibleCellWidth(body);
  }
  if (cur >= target) return body;
  return ' '.repeat(target - cur) + body;
}

// Load configuration
let config = {};
try {
  const configPath = join(rootDir, 'config', 'live-logging-config.json');
  if (existsSync(configPath)) {
    config = JSON.parse(readFileSync(configPath, 'utf8'));
  }
} catch (error) {
  console.error('Warning: Could not load configuration, using defaults');
}

class CombinedStatusLine {
  constructor() {
    this.cacheTimeout = config.status_line?.cache_timeout || 5000;
    this.lastUpdate = 0;
    this.statusCache = null;
    this.currentSessionId = null;
    this.config = config;

    // Agent type display configuration: icon prefix and tmux color for each agent type
    // Used in session display to visually distinguish which agent is active per project
    this.agentDisplay = {
      claude:   { prefix: '',  color: '' },           // Default (no prefix for claude — most common)
      opencode: { prefix: 'oc:', color: '' },          // OpenCode sessions
      copilot:  { prefix: 'cp:', color: '' },          // Copilot sessions
      pi:       { prefix: '#[fg=colour13]pi#[fg=default]:', color: 'colour13' }  // pi: magenta
    };
  }

  async generateStatus() {
    try {
      const now = Date.now();
      if (this.statusCache && (now - this.lastUpdate) < this.cacheTimeout) {
        return this.statusCache;
      }

      // Per-step timing — stamped on `this` so the SYS:TIMEOUT handler can
      // dump it to .logs/csl-failures.jsonl. Without this, every timeout
      // was a black box ("why did it fire? no record anywhere").
      this._stepTimings = [];
      const timeStep = async (name, fn) => {
        const t0 = Date.now();
        this._lastStartedStep = name;
        try {
          const v = await fn();
          this._stepTimings.push({ name, ms: Date.now() - t0, ok: true });
          return v;
        } catch (e) {
          this._stepTimings.push({ name, ms: Date.now() - t0, ok: false, err: e.message });
          throw e;
        }
      };

      // Resolve once per render and hang it on `this`, so buildCombinedStatus
      // can gate the badges without re-reading. The resolver is mtime-cached,
      // so a render costs a stat() and nothing more.
      this.features = readFeatures();

      // A disabled feature must skip its COLLECTOR, not merely its badge.
      // Several of these poll HTTP endpoints or scan directories; leaving them
      // running for a switched-off feature would mean a pared-down install
      // paid the full cost of the status line to display less of it — and
      // would log timeouts against services the user deliberately stopped.
      const gated = (feature, name, fn, fallback = null) => (
        this.features[feature] ? timeStep(name, fn) : fallback
      );

      const constraintStatus      = await gated('constraints',  'constraint',    () => this.getConstraintStatus());
      const semanticStatus        = await gated('llm-proxy',    'semantic',      () => this.getSemanticStatus());
      const knowledgeStatus       = await gated('observations', 'knowledge',     () => this.getKnowledgeSystemStatus(), {});
      const proxyStatus           = await gated('llm-proxy',    'proxy',         () => this.getProxySystemStatus());
      const liveLogTarget         = await gated('lsl',          'liveLogTarget', () => this.getCurrentLiveLogTarget());
      // The badge follows its OWN feature, not 'lsl'. `lsl-redirect` requires
      // 'lsl', so the resolver already forces it off when logging is off — but
      // an install that logs sessions without redirecting them out of their
      // project is the normal case for everyone but this toolchain's developer,
      // and that install must not draw a redirect badge.
      const redirectStatus        = await gated('lsl-redirect', 'redirect',      () => this.getRedirectStatus());
      const globalHealthStatus    = await gated('health',       'globalHealth',  () => this.getGlobalHealthStatus());
      const healthVerifierStatus  = await gated('health',       'healthVerifier',() => this.getHealthVerifierStatus());
      const ukbStatus             = this.features.knowledge ? this.getUKBStatus() : null;
      const networkStatus         = await gated('health',       'network',       () => this.getNetworkStatus());

       // Phase 33 plan 07: launchd's com.coding.health-coordinator KeepAlive
       // is the authoritative supervisor for the host-side health stack;
       // combined-status-line is purely display-only post-cutover. The
       // legacy ensure*Running spawn paths and the GPS heartbeat probe were
       // removed along with the four legacy daemons.

       const status = await this.buildCombinedStatus(constraintStatus, semanticStatus, knowledgeStatus, proxyStatus, liveLogTarget, redirectStatus, globalHealthStatus, healthVerifierStatus, ukbStatus, networkStatus);

      this.statusCache = status;
      this.lastUpdate = now;

      return status;
    } catch (error) {
      // CRITICAL: Log the actual error so we can debug!
      console.error(`ERROR in generateStatus: ${error.message}`);
      console.error(error.stack);
      return this.getErrorStatus(error);
    }
  }

  calculateTimeRemaining(sessionTimeRange) {
    if (!sessionTimeRange) return null;
    
    const match = sessionTimeRange.match(/(\d{2})(\d{2})-(\d{2})(\d{2})/);
    if (!match) return null;
    
    const [, startHour, startMin, endHour, endMin] = match;
    const now = new Date();
    const currentHour = now.getHours();
    const currentMin = now.getMinutes();

    // Calculate end time for today
    const endTime = new Date();
    endTime.setHours(parseInt(endHour), parseInt(endMin), 0, 0);

    // Midnight-crossing tranche: the 23:00-24:00 window is formatted "2300-0000",
    // so the end "00:00" would land on THIS morning's midnight (already ~a day in
    // the past) and yield a large-negative remaining → a false "(ended)" red badge
    // for the whole 23:00 hour. When the end-of-window is at/before its own start,
    // the window spans midnight; roll the end forward one day so it is in the future.
    const startMinutes = parseInt(startHour) * 60 + parseInt(startMin);
    const endMinutes = parseInt(endHour) * 60 + parseInt(endMin);
    if (endMinutes <= startMinutes) {
      endTime.setDate(endTime.getDate() + 1);
    }

    // Calculate remaining minutes
    const currentTime = new Date();
    currentTime.setHours(currentHour, currentMin, 0, 0);

    const remainingMs = endTime.getTime() - currentTime.getTime();
    const remainingMinutes = Math.floor(remainingMs / (1000 * 60));
    
    return remainingMinutes;
  }

  async getCurrentLiveLogTarget() {
    try {
      // 1. Calculate current time tranche using the same timezone utilities as LSL
      const now = new Date();
      // JavaScript Date already returns local time when using getHours()
      const currentTranche = getShortTimeWindow(now); // Use short format for status line display
      
      if (process.env.DEBUG_STATUS) {
        console.error(`DEBUG: UTC time: ${now.getUTCHours()}:${now.getUTCMinutes()}`);
        console.error(`DEBUG: Local time (CEST): ${now.getHours()}:${now.getMinutes()}`);
        console.error(`DEBUG: Current tranche calculated: ${currentTranche}`);
      }
      
      // 2. Look for current tranche session files in BOTH coding and target project
      const today = new Date().toISOString().split('T')[0];
      const targetProject = process.env.TRANSCRIPT_SOURCE_PROJECT || process.cwd();
      const checkDirs = [
        repoHistoryDir(rootDir),           // Coding repo
        repoHistoryDir(targetProject)      // Target project
      ];
      
      // Look specifically for current tranche session files (recurse YYYY/MM)
      for (const historyDir of checkDirs) {
        if (existsSync(historyDir)) {
          // Convert short format back to full format for file matching
          const fullTranche = getTimeWindow(now);
          const allMatching = lslListAll(historyDir, (name) =>
            name.includes(today) && name.endsWith('.md')
          );

          if (process.env.DEBUG_STATUS) {
            console.error(`DEBUG: Checking directory: ${historyDir}`);
            console.error(`DEBUG: All files in ${historyDir} matching today:`, allMatching.map(p => path.basename(p)));
          }

          const currentTrancheFiles = allMatching.filter(p => {
            const name = path.basename(p);
            return name.includes(fullTranche) && name.includes('session');
          });
          
          if (process.env.DEBUG_STATUS) {
            console.error(`DEBUG: Looking for files with: ${today} AND ${fullTranche} AND session.md`);
            console.error(`DEBUG: Found current tranche files:`, currentTrancheFiles);
          }
          
          if (currentTrancheFiles.length > 0) {
            // Found current tranche session file - calculate time remaining
            const remainingMinutes = this.calculateTimeRemaining(fullTranche);
            
            if (process.env.DEBUG_STATUS) {
              console.error(`DEBUG: Found current tranche file, remaining minutes: ${remainingMinutes}`);
            }
            
            if (remainingMinutes !== null && remainingMinutes <= 5 && remainingMinutes > 0) {
              return `${ALARM_DOTS.WARN}${currentTranche}-session(${remainingMinutes}min)`;
            } else if (remainingMinutes !== null && remainingMinutes <= 0) {
              return `${ALARM_DOTS.CRIT}${currentTranche}-session(ended)`;
            } else {
              return `${currentTranche}-session`;
            }
          }
        }
      }
      
      // 3. No current tranche file found - show current time window with status
      // We should always show the current time window, not fall back to old sessions
      const fullTranche = getTimeWindow(now);
      const remainingMinutes = this.calculateTimeRemaining(fullTranche);
      
      if (process.env.DEBUG_STATUS) {
        console.error(`DEBUG: No session file for current tranche, showing time window with ${remainingMinutes} min remaining`);
      }
      
      if (remainingMinutes !== null && remainingMinutes <= 5 && remainingMinutes > 0) {
        return `${ALARM_DOTS.WARN}${currentTranche}(${remainingMinutes}min)`;
      } else if (remainingMinutes !== null && remainingMinutes <= 0) {
        return `${ALARM_DOTS.CRIT}${currentTranche}(ended)`;
      } else {
        return `${currentTranche}`;
      }
      
      // 2. Check current transcript to predict target filename
      const os = await import('os');
      const homeDir = os.homedir();
      // Create transcript directory path based on current coding repo location
      const codingRepo = process.env.CODING_TOOLS_PATH || process.env.CODING_REPO || rootDir;
      const transcriptDirName = `-${codingRepo.replace(/[^a-zA-Z0-9]/g, '-')}`;
      const transcriptDir = join(homeDir, '.claude', 'projects', transcriptDirName);
      
      if (existsSync(transcriptDir)) {
        const files = fs.readdirSync(transcriptDir)
          .filter(file => file.endsWith('.jsonl'))
          .map(file => {
            const filePath = join(transcriptDir, file);
            const stats = fs.statSync(filePath);
            return { file, mtime: stats.mtime, size: stats.size };
          })
          .sort((a, b) => b.mtime - a.mtime);
        
        if (files.length > 0) {
          const mostRecent = files[0];
          const timeDiff = Date.now() - mostRecent.mtime.getTime();
          
          if (timeDiff < 600000) { // 10 minutes = active session
            // Show what the target live log filename would be
            const uuid = mostRecent.file.replace('.jsonl', '');
            const shortUuid = uuid.substring(0, 8);
            const now = new Date();
            const time = `${String(now.getHours()).padStart(2, '0')}-${String(now.getMinutes()).padStart(2, '0')}-${String(now.getSeconds()).padStart(2, '0')}`;
            
            if (process.env.DEBUG_STATUS) {
              console.error(`Active transcript: ${mostRecent.file}, target: ${time}_${shortUuid}_live-session.md`);
            }
            
            return `${time}_${shortUuid}`;
          }
        }
      }
      
      // 3. Generate expected target filename based on current time
      const currentTime = new Date();
      const timeId = `${String(currentTime.getHours()).padStart(2, '0')}${String(currentTime.getMinutes()).padStart(2, '0')}`;
      return timeId + '_TBD';
      
    } catch (error) {
      return '----';
    }
  }

  /**
   * Shared coordinator state probe. Five badge checks all need
   * GET /health/state — without memoization they each fire their own
   * synchronous curl, which under load (or during a tmux probe storm)
   * each hits the 2s --max-time ceiling and adds up to a SYS:TIMEOUT.
   * Memoizing on the instance collapses 5 probes into 1 per render.
   * (A fresh CombinedStatusLine is constructed per CSL run, so the
   * memo never lives longer than one render.)
   *
   * Uses node's fetch (not execSync curl) to skip the subprocess-spawn
   * cost. One retry on failure (~200ms delay) so a single transient
   * slow response doesn't cascade every coordinator-derived badge to
   * its "unreachable" state — that cascade produced jarring visual
   * oscillations (🏥⚠️ LSL🔴 📚❌ 🧠❌ flipping back to all-green
   * between renders).
   */
  async getCoordinatorState() {
    if (this._coordStatePromise) return this._coordStatePromise;
    this._coordStatePromise = (async () => {
      const url = process.env.HEALTH_COORDINATOR_URL || 'http://localhost:3034';
      const PER_ATTEMPT_MS = 1500;
      const RETRY_DELAY_MS = 150;
      let lastErr;
      for (let attempt = 1; attempt <= 2; attempt++) {
        try {
          const r = await fetch(`${url}/health/state`, {
            signal: AbortSignal.timeout(PER_ATTEMPT_MS)
          });
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          return { ok: true, state: await r.json() };
        } catch (error) {
          lastErr = error;
          if (attempt < 2) {
            await new Promise(res => setTimeout(res, RETRY_DELAY_MS));
          }
        }
      }
      return { ok: false, error: lastErr?.message || 'unknown' };
    })();
    return this._coordStatePromise;
  }

  /**
   * Whether ANY tracked Claude session has a fresh LSL heartbeat (<5 min).
   * Used to discriminate "actually broken" from "user just walked away" so
   * coordinator-derived badges can show idle (⚫) instead of warning (⚠️/🔴)
   * when no observation activity is expected.
   */
  async isUserActive() {
    if (this._userActivePromise) return this._userActivePromise;
    this._userActivePromise = (async () => {
      const result = await this.getCoordinatorState();
      if (!result.ok) return false;
      const lsl = result.state.lsl || {};
      const FRESH_MS = 5 * 60 * 1000;
      const now = Date.now();
      // FIX (2026-06-25): do NOT key activity off entry.lastBeat. The ETM posts
      // an lsl_heartbeat on EVERY poll (enhanced-transcript-monitor.js:4329), so
      // lastBeat tracks "ETM daemon alive", not real activity, and stays fresh
      // 24/7 while the daemon runs. That made isUserActive() true around the
      // clock — defeating both the [📚]/[🧠] idle fade and (via the same flaw in
      // the coordinator's userActiveNow) the proxy-probe back-off. Use the
      // transcript .jsonl mtime, written by the CLI only on real tool calls / user
      // messages — the authentic activity clock.
      // Correction: the claim above that the .jsonl mtime is "written by the CLI
      // only on real tool calls / user messages" is FALSE. Claude Code also
      // rewrites four timestamp-less trailing records (last-prompt, ai-title,
      // mode, permission-mode) on a session that is merely open, so the mtime of
      // an abandoned session stays minutes-fresh indefinitely — which kept
      // userActiveNow() true, and background LLM work running, long after the
      // user walked away. Use the newest timestamped record instead; fall back to
      // mtime only when no timestamp is readable.
      return Object.values(lsl).some(entry => {
        if (!entry || entry.status === 'stopped' || !entry.transcriptPath) return false;
        let mt = CombinedStatusLine._lastContentTimestampMs(entry.transcriptPath);
        if (mt === 0) {
          try { mt = fs.statSync(entry.transcriptPath).mtimeMs; } catch { mt = 0; }
        }
        return mt > 0 && (now - mt) < FRESH_MS;
      });
    })();
    return this._userActivePromise;
  }

  /**
   * Newest `timestamp` (ms) among the real conversation records at the tail of a
   * transcript .jsonl, or 0 when none can be read.
   *
   * Why this exists: the file's mtime is NOT an activity signal. Claude Code
   * rewrites four trailing bookkeeping records — last-prompt, ai-title, mode,
   * permission-mode — on a session that is merely *open*, and none of them carry
   * a `timestamp`. A transcript last spoken to on Friday therefore has a mtime
   * from minutes ago. Only timestamped records mean somebody said something.
   *
   * Bounded on purpose: this runs on every status-line tick (multiple times a
   * second across panes), so it reads at most the last TAIL_BYTES and scans
   * backwards, stopping at the first timestamp it finds. Transcripts grow to
   * many MB; reading them whole here would be a per-tick cost regression.
   */
  static _lastContentTimestampMs(transcriptPath, tailBytes = 64 * 1024) {
    if (!transcriptPath || !transcriptPath.endsWith('.jsonl')) return 0;
    let fd = null;
    try {
      const size = fs.statSync(transcriptPath).size;
      if (size === 0) return 0;
      const readLen = Math.min(size, tailBytes);
      const buf = Buffer.allocUnsafe(readLen);
      fd = fs.openSync(transcriptPath, 'r');
      fs.readSync(fd, buf, 0, readLen, size - readLen);
      const lines = buf.toString('utf8').split('\n');
      // Scan backwards: the newest timestamped record wins. A truncated first
      // line (we started mid-record) simply fails to parse and is skipped.
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i].trim();
        if (!line || line[0] !== '{') continue;
        let rec;
        try { rec = JSON.parse(line); } catch { continue; }
        if (!rec || typeof rec.timestamp !== 'string') continue;
        const ts = Date.parse(rec.timestamp);
        if (Number.isFinite(ts)) return ts;
      }
      return 0;
    } catch {
      return 0;
    } finally {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch { /* fd already gone */ }
      }
    }
  }

  /**
   * Effective activity mtime for a transcript: max of the parent transcript's
   * own mtime and the freshest sub-agent heartbeat mtime for the project,
   * sourced from the Phase 51 sub-agent registry (heartbeat files written
   * by lib/lsl/live/* daemons).
   *
   * Claude Code spawns sub-agents (e.g. GSD wave-execute, Task tool) and
   * the parent transcript's mtime sits frozen during sub-agent work, so
   * every signal that keys off "parent transcript mtime" goes stale even
   * when the user is actively confirming prompts inside a sub-agent. This
   * helper folds sub-agent freshness back into the parent's representative
   * mtime so the lifecycle bubble and [📚] badge reflect actual activity.
   *
   * The 2026-05-24 interim mitigation (re-walking <parent>/subagents/ on
   * each tick) was replaced by Phase 51 Plan 10: the live daemons write
   * heartbeat files with deterministic schema, and getProjectSubMt() reads
   * those instead — bounded I/O and no Claude-specific path assumptions.
   *
   * Returns 0 when the parent can't be stat'd and no sub-agent heartbeat
   * is available. `registry` is the cached registry-reader module loaded
   * by getRegistryReader().
   */
  static _effectiveActivityMtime(parentTranscriptPath, projectName, registry) {
    let mt = 0;
    // Prefer the newest CONTENT timestamp over the raw file mtime. A live-but-idle
    // Claude session keeps rewriting timestamp-less trailing metadata records
    // (last-prompt / ai-title / mode / permission-mode), so the mtime of a
    // transcript nobody has touched for days still reads "minutes old". That made
    // every project bubble stick at Active: the mtime landed in the Cooling band
    // and the ETM-heartbeat promotion below then rounded it up to Active, so the
    // Fading / Inactive / Sleeping rungs were unreachable for any running session.
    // The last timestamped entry is the honest clock. Fall back to mtime only when
    // no timestamp can be read (non-Claude transcripts, unreadable file).
    const contentMt = CombinedStatusLine._lastContentTimestampMs(parentTranscriptPath);
    if (contentMt > 0) {
      mt = contentMt;
    } else {
      try { mt = fs.statSync(parentTranscriptPath).mtimeMs; } catch { /* ignore */ }
    }
    if (registry && projectName) {
      try {
        const subMt = registry.getProjectSubMt(projectName, { stateDir: stateDir() });
        if (subMt > mt) mt = subMt;
      } catch { /* defensive: never let the statusline crash on registry errors */ }
    }
    return mt;
  }

  /**
   * Freshest project-activity age (ms) across all tracked projects, derived
   * from the coordinator's `lsl[*].transcriptPath` mtime — the same signal
   * that drives the per-project activity bubbles. Used to map coordinator
   * "stale obs" verdicts onto the bubble lifecycle (🟢/🟠/🟤/⚫/💤) so a
   * cooling-down project doesn't fire a yellow alarm on the [📚] badge.
   *
   * Mirrors the bubble's ETM-heartbeat promotion (see
   * `updateActivityRollup()` ~line 1017): when a transcript is moderately
   * stale (5–45 min) but the ETM is heartbeating fresh (<5 min), treat
   * the project as active. This is the canonical "user/agent is here
   * right now" signal — it fires on every tool call and permission
   * response inside a long-running assistant turn that wouldn't
   * otherwise touch the transcript. Without this, the [📚] badge drifts
   * to 🟠 during phases the per-project bubble has already promoted to
   * 🟢, producing a visible inconsistency.
   *
   * Returns null when no project has any observable signal.
   */
  async _freshestProjectActivityAgeMs() {
    if (this._freshestActivityAgePromise) return this._freshestActivityAgePromise;
    this._freshestActivityAgePromise = (async () => {
      const result = await this.getCoordinatorState();
      if (!result.ok) return null;
      const lslEntries = Object.values(result.state.lsl || {});
      const now = Date.now();
      const heartbeatByProject = new Map();
      const contentByProject = new Map();
      for (const e of lslEntries) {
        if (!e?.projectName) continue;
        if (e.status === 'stopped') continue;
        const lb = e.lastBeat || 0;
        if (lb > (heartbeatByProject.get(e.projectName) || 0)) {
          heartbeatByProject.set(e.projectName, lb);
        }
        const ca = e.lastContentActivityTs || 0;
        if (ca > (contentByProject.get(e.projectName) || 0)) {
          contentByProject.set(e.projectName, ca);
        }
      }
      const registry = await getRegistryReader();
      let freshest = null;
      for (const entry of lslEntries) {
        if (!entry?.transcriptPath) continue;
        try {
          const effMt = CombinedStatusLine._effectiveActivityMtime(entry.transcriptPath, entry.projectName, registry);
          let age = effMt > 0 ? now - effMt : now - fs.statSync(entry.transcriptPath).mtimeMs;
          if (age >= 5 * 60_000 && age < 45 * 60_000 && entry.projectName) {
            // Same gate as the bubble's promotion (~line 1334) — these two must
            // agree or the [KB] badge and the project bubble contradict each
            // other. A heartbeat alone no longer counts as activity; see the
            // commentary there.
            const ca = contentByProject.get(entry.projectName) || 0;
            const isClaudeTranscript = !!(entry.transcriptPath && entry.transcriptPath.endsWith('.jsonl'));
            const activeEnough = ca > 0 ? (now - ca) < 45 * 60_000 : !isClaudeTranscript;
            const lb = activeEnough ? heartbeatByProject.get(entry.projectName) : null;
            if (lb) {
              const hbAge = now - lb;
              if (hbAge < 5 * 60_000) age = hbAge;
            }
          }
          if (freshest === null || age < freshest) freshest = age;
        } catch { /* skip unreadable paths */ }
      }
      return freshest;
    })();
    return this._freshestActivityAgePromise;
  }

  /**
   * Check LSL transcript monitor health for the CURRENT pane.
   *
   * Lookup precedence in coordinator state:
   *   1. (tmuxPane, project) — strongest, per-pane.
   *   2. (session_id, project) — when ETM and statusline share CLAUDE_SESSION_ID.
   *   3. (project) — any heartbeat for this project. Required because the
   *      ETM is a project-level singleton: when launched by a parent shell
   *      it tags heartbeats with its own session id (e.g. etm-PID-TS) and
   *      its own TMUX_PANE (or null), neither of which match a pane that
   *      attached later. Without this fallback the badge spuriously goes
   *      red even when the project is being monitored healthily.
   */
  async getLSLHealthStatus() {
    const sid = process.env.CLAUDE_SESSION_ID || process.env.SESSION_ID;
    const cwd = process.env.TRANSCRIPT_SOURCE_PROJECT
      || process.env.TMUX_PANE_PATH
      || process.cwd();
    const myProject = path.basename(cwd);
    const myTmuxPane = process.env.TMUX_PANE || null;
    const result = await this.getCoordinatorState();
    if (!result.ok) return 'down';
    const state = result.state;
    const evaluate = (entry) => {
      if (!entry) return null;
      if (entry.status === 'stopped') return 'down';
      // ETM emits status='degraded' when isSuspiciousActivity fires
      // (0 exchanges processed in >30 min uptime). The process is alive but
      // the pipeline is stalled — no LSL files, no observations. Surface
      // that as 'stale' so the badge actually warns instead of pretending
      // green just because the heartbeat is fresh.
      if (entry.status === 'degraded') return 'stale';
      const ageMs = Date.now() - (entry.lastBeat || 0);
      if (ageMs > 120_000) return 'stale';
      return 'healthy';
    };
    // Strongest signal: an entry pinned to THIS pane. If found, trust it
    // exclusively — pane-level distinctions matter (e.g. a dead pane
    // shouldn't go green just because a sibling pane is alive).
    //
    // FRESHEST match, not the first. Two entries can carry the same pane at
    // once: relaunching an agent in a pane makes agent-common-setup.sh pkill
    // the old ETM, the coordinator marks it 'stopped' 15s later, and it then
    // lingers for EVICT_AFTER_STOPPED_MS (5 min) beside the new ETM that is
    // already heartbeating from the same TMUX_PANE. Object.values() is
    // insertion-ordered, so .find() returned the CORPSE, and this branch
    // trusts its pick exclusively — a red badge for up to five minutes with a
    // perfectly healthy monitor running. Exactly the spurious-red failure the
    // project-level fallback below was written to stop, reintroduced above it.
    if (myTmuxPane && myProject) {
      const pinned = Object.values(state.lsl || {}).filter((x) =>
        x && x.tmuxPane === myTmuxPane && x.projectName === myProject
      );
      if (pinned.length) {
        const freshest = pinned.reduce((a, b) => ((b.lastBeat || 0) > (a.lastBeat || 0) ? b : a));
        return evaluate(freshest);
      }
    }
    // Otherwise aggregate across all entries for this project. A stopped
    // ghost (e.g. an old ETM that the coordinator marked stopped after >15s
    // silence) shouldn't drag the badge red when a fresh ETM is heartbeating
    // for the same project. Take the best verdict.
    if (myProject) {
      const verdicts = Object.values(state.lsl || {})
        .filter(x => x && x.projectName === myProject)
        .map(evaluate)
        .filter(Boolean);
      if (verdicts.includes('healthy')) return 'healthy';
      if (verdicts.includes('stale')) return 'stale';
      if (verdicts.length > 0) return 'down';
    }
    // No entry at all for this project. That means one of two very different
    // things, and collapsing them into 'down' is what made every freshly opened
    // session greet the user with a red [LSL] badge:
    //
    //   • the ETM is genuinely gone (crashed, reaped, never spawned)  → 'down'
    //   • this session is SECONDS old and its ETM is still coming up  → 'starting'
    //
    // Closing a session reaps its ETM within one 5s tick, so a relaunch always
    // starts from "no entry". The launcher now asks the coordinator to spawn one
    // immediately (etm_ensure), but that still takes a beat, and a red alarm for
    // a beat is a false alarm. Anything older than the window below is a real
    // problem and stays red.
    if (CombinedStatusLine._sessionAgeMs() < LSL_STARTUP_GRACE_MS) return 'starting';
    return 'down';
  }

  /**
   * Age of THIS tmux session in ms, from the launcher-written session map, or
   * Infinity when unknown.
   *
   * Infinity is the safe default on purpose: an unknown age must not suppress a
   * genuine alarm. Only a session we can positively show is newborn earns the
   * quieter 'starting' state.
   */
  static _learningReposAhead() {
    try {
      const dataHome = createRequire(import.meta.url)('../lib/paths/data-home.cjs');
      const doc = JSON.parse(readFileSync(join(dataHome.varDir(), 'sync-state.json'), 'utf8'));
      return Number(doc.ahead) || 0;
    } catch {
      return 0;
    }
  }

  static _sessionAgeMs() {
    const name = process.env.TMUX_SESSION_NAME;
    if (!name || /[/\\]|\.\./.test(name)) return Infinity;
    try {
      const { agentSessionsDir } = createRequire(import.meta.url)('../lib/paths/data-home.cjs');
      const f = join(agentSessionsDir(), `${name}.json`);
      const startedAt = Number(JSON.parse(readFileSync(f, 'utf8')).startedAt);
      return Number.isFinite(startedAt) && startedAt > 0 ? Date.now() - startedAt : Infinity;
    } catch {
      return Infinity;
    }
  }

  async getConstraintStatus() {
    try {
      // Check if constraint monitor is running
      const servicesPath = join(rootDir, '.services-running.json');
      if (!existsSync(servicesPath)) {
        return { status: 'offline', compliance: 0, violations: 0 };
      }

      const services = JSON.parse(readFileSync(servicesPath, 'utf8'));
      const cmStatus = services.constraint_monitor;

      // If services file shows degraded, verify with actual API
      if (!cmStatus || cmStatus.status !== '✅ FULLY OPERATIONAL') {
        try {
          // Direct API health check to see if service has recovered
          const apiCheck = execSync('curl -s http://localhost:3031/api/health 2>/dev/null', {
            timeout: 2000,
            encoding: 'utf8'
          });
          const apiHealth = JSON.parse(apiCheck);

          if (apiHealth.status === 'healthy' && apiHealth.enforcement?.healthy) {
            // Service recovered - update the stale file
            services.constraint_monitor = {
              status: '✅ FULLY OPERATIONAL',
              dashboard_port: 3030,
              api_port: 3031,
              health: 'healthy',
              last_check: new Date().toISOString()
            };
            writeFileSync(servicesPath, JSON.stringify(services, null, 2));
            // Continue to get detailed status below
          } else {
            return { status: 'degraded', compliance: 0, violations: 0 };
          }
        } catch (apiError) {
          return { status: 'degraded', compliance: 0, violations: 0 };
        }
      }

      // Get detailed constraint status
      const constraintScript = join(rootDir, 'integrations/constraint-monitor/src/status/constraint-status-line.js');
      const result = execSync(`node "${constraintScript}"`, { 
        timeout: 3000, 
        encoding: 'utf8' 
      });
      
      const constraintData = JSON.parse(result);
      
      // Extract actual compliance score from the text if possible
      let actualCompliance = 8.5;
      const complianceMatch = constraintData.text.match(/🔒\s*(\d+\.?\d*)/);
      if (complianceMatch) {
        actualCompliance = parseFloat(complianceMatch[1]);
      }
      
      return { 
        status: 'operational', 
        text: constraintData.text,
        compliance: actualCompliance,
        violations: (() => {
          const violationMatch = constraintData.text.match(/⚠️\s*(\d+)/);
          return violationMatch ? parseInt(violationMatch[1]) : 0;
        })(),
        rawData: constraintData
      };
    } catch (error) {
      return { status: 'offline', compliance: 0, violations: 0, error: error.message };
    }
  }

  async getSemanticStatus() {
    try {
      // Check MCP semantic analysis connection
      const servicesPath = join(rootDir, '.services-running.json');
      let services = null;
      let needsRegeneration = false;

      if (!existsSync(servicesPath)) {
        needsRegeneration = true;
      } else {
        try {
          services = JSON.parse(readFileSync(servicesPath, 'utf8'));
          // Check for required semantic_analysis field
          if (!services.semantic_analysis) {
            needsRegeneration = true;
          }
        } catch (parseError) {
          needsRegeneration = true;
        }
      }

      // Self-healing: Regenerate the file if missing or invalid
      if (needsRegeneration) {
        services = await this.regenerateServicesFile();
        if (!services) {
          return { status: 'offline' };
        }
      }

      // Check semantic_analysis object (not in services array because it uses stdio transport)
      const semanticAnalysis = services.semantic_analysis;

      if (semanticAnalysis && semanticAnalysis.health === 'healthy') {
        return { status: 'operational' };
      } else if (semanticAnalysis) {
        return { status: 'degraded' };
      } else {
        return { status: 'offline' };
      }
    } catch (error) {
      return { status: 'offline', error: error.message };
    }
  }

  /**
   * Self-healing: Regenerate .services-running.json from health checks
   * Called when the file is missing or invalid
   */
  async regenerateServicesFile() {
    try {
      const servicesPath = join(rootDir, '.services-running.json');

      // Check which services are healthy
      const constraintHealthy = await this.checkHttpHealth('http://localhost:3031/api/health');
      const healthApiHealthy = await this.checkHttpHealth('http://localhost:3033/api/health');

      const servicesRunning = [];
      if (constraintHealthy) servicesRunning.push('constraint-monitor');
      if (healthApiHealthy) servicesRunning.push('health-verifier');

      const status = {
        timestamp: new Date().toISOString(),
        services: servicesRunning,
        services_running: servicesRunning.length,
        constraint_monitor: {
          status: constraintHealthy ? '✅ FULLY OPERATIONAL' : '⚠️ DEGRADED MODE',
          dashboard_port: 3030,
          api_port: 3031,
          health: constraintHealthy ? 'healthy' : 'degraded',
          last_check: new Date().toISOString()
        },
        semantic_analysis: {
          status: '✅ OPERATIONAL',
          health: 'healthy'  // MCP via stdio - healthy if Claude session is active
        },
        system_health_dashboard: {
          status: healthApiHealthy ? '✅ OPERATIONAL' : '⚠️ DEGRADED',
          dashboard_port: 3032,
          api_port: 3033,
          health: healthApiHealthy ? 'healthy' : 'degraded',
          last_check: new Date().toISOString()
        }
      };

      writeFileSync(servicesPath, JSON.stringify(status, null, 2));
      return status;
    } catch (error) {
      return null;
    }
  }

  /**
   * Helper: Check HTTP health endpoint
   */
  async checkHttpHealth(url) {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 2000);

      const response = await fetch(url, {
        method: 'GET',
        signal: controller.signal
      });

      clearTimeout(timeout);
      return response.ok;
    } catch (error) {
      return false;
    }
  }

  async getKnowledgeSystemStatus() {
    // Phase A replacement (2026-05-09): the legacy
    // .health/<project>-transcript-monitor-health.json file stopped being
    // written at the Phase 33 cutover (the ETM POSTs heartbeats now), so
    // the [📚] badge had been frozen at ❌ for months. New source of truth
    // is the coordinator's `knowledge_pipeline` slice — observation /
    // digest / insight freshness derived from the obs_api consolidation
    // status endpoint. See health-coordinator.js:pollKnowledgePipeline.
    const result = await this.getCoordinatorState();
    if (!result.ok) return { status: 'unreachable', reason: result.error };
    const kp = result.state.knowledge_pipeline;
    if (!kp || !kp.status) {
      return { status: 'unreachable', reason: 'no knowledge_pipeline slice in /health/state' };
    }
    return {
      status: kp.status,
      lastObservationAt: kp.lastObservationAt,
      lastDigestAt: kp.lastDigestAt,
      lastInsightAt: kp.lastInsightAt,
      obsAgeMs: kp.obsAgeMs,
      digAgeMs: kp.digAgeMs,
      insAgeMs: kp.insAgeMs,
      totals: kp.totals,
      inflight: kp.inflight,
      reason: kp.reason
    };
  }

  async getProxySystemStatus() {
    // Phase 34 (D-12): the coordinator publishes proxy semantic-readiness +
    // networkMode + auto_heal_status under state.proxy. This drives the
    // [🧠] badge. See health-coordinator.js:pollProxySemantic +
    // evaluateAutoHealFSM (Plan 34-02 + 34-03).
    const result = await this.getCoordinatorState();
    if (!result.ok) return { status: 'unreachable', reason: result.error };
    const p = result.state.proxy;
    if (!p) {
      return { status: 'unreachable', reason: 'no proxy slice in /health/state' };
    }
    // Map (semantic_ok, semantic_strong_ok, auto_heal_status) → 7-state enum.
    // 3b: 'partial' is new — cheap haiku/copilot probe OK, but the configured
    // semantic pipeline (typically observation-writer's claude-code/sonnet)
    // is failing. Renders amber; cheap probe failure still shows red.
    let status;
    if (p.auto_heal_status === 'disabled') status = 'disabled';
    else if (p.auto_heal_status === 'cooldown') status = 'cooling';
    else if (p.semantic_ok === null) status = 'unknown';
    else if (p.semantic_ok !== true) status = 'degraded';
    else if (p.semantic_strong_ok === false) status = 'partial'; // 3b
    else status = 'healthy';
    return {
      status,
      semantic_ok: p.semantic_ok,
      semantic_strong_ok: p.semantic_strong_ok,
      networkMode: p.networkMode,
      auto_heal_status: p.auto_heal_status,
      kickstart_count: p.kickstart_count,
      reason: p.reason,
      semantic_strong_reason: p.semantic_strong_reason,
    };
  }

  /**
   * What the prompt classifier has DONE, from state.classifier at /health/state.
   *
   * Deliberately a cumulative count and not a "last call was downgraded" light.
   * A downgrade is an EVENT; a status line is a surface that redraws on its own
   * schedule, and an event indicator on it is stale the moment it renders and
   * flickers in between. A counter is monotonic between proxy restarts, so a
   * stale read UNDERCOUNTS — a completely different failure from showing the
   * wrong state, and a harmless one.
   *
   * Returns null when there is nothing worth a badge: no coordinator, no slice,
   * or a classifier that is switched off. The badge then disappears entirely
   * rather than rendering a permanent zero, which keeps the line's scarce width
   * for things that are actually happening.
   */
  async getClassifierStatus() {
    const result = await this.getCoordinatorState();
    if (!result.ok) return null;
    const c = result.state.classifier;
    if (!c || c.enabled !== true) return null;
    return {
      downgraded: Number(c.downgraded || 0),
      asked: Number(c.asked || 0),
      failed: Number(c.failed || 0),
      impl: c.impl,
    };
  }

  /**
   * Completions served on hardware we own, since the proxy started.
   *
   * No `enabled` gate, unlike getClassifierStatus: there is no switch for this.
   * A machine that never routes anything local simply reports zero forever, and
   * the caller hides the badge on zero.
   *
   * Reads the coordinator state the rest of this line already fetched, so it
   * costs no extra request.
   *
   * @returns {Promise<{local: number, completions: number}|null>} null if the
   *   coordinator is unreachable or has not polled the proxy yet.
   */
  async getExecutionStatus() {
    const result = await this.getCoordinatorState();
    if (!result.ok) return null;
    const e = result.state.execution;
    // last_poll null means the coordinator has never successfully read the
    // proxy's counters — zeroes then are an absence of data, not a measurement
    // of zero, and rendering them as one would be the same mistake [D:] was
    // fixed for.
    if (!e || !e.last_poll) return null;
    return { local: Number(e.local || 0), completions: Number(e.completions || 0) };
  }

  async getNetworkStatus() {
    // Network environment detection from health coordinator.
    // Drives [N:...] and [P:...] badges in the statusline.
    const result = await this.getCoordinatorState();
    if (!result.ok) return { location: 'unknown', proxy_running: false, proxy_functional: false, internet_reachable: false };
    const n = result.state.network;
    if (!n) return { location: 'unknown', proxy_running: false, proxy_functional: false, internet_reachable: false };
    return n;
  }

  async getHealthVerifierStatus() {
    // Plan 33-04 retired host-side daemon writes to .health/verification-status.json;
    // the coordinator at :3034 is now the SoT. Read from there and synthesize
    // the verifier-shape fields the badge logic expects.
    const result = await this.getCoordinatorState();
    if (!result.ok) return { status: 'error', error: result.error };
    const state = result.state;

    const generatedAt = state.generated_at ? new Date(state.generated_at).getTime() : 0;
    const age = generatedAt ? (Date.now() - generatedAt) : Infinity;
    if (age > 180_000) {
      return { status: 'stale', lastUpdate: state.generated_at };
    }

    const services = state.services || [];
    // A service the coordinator is restarting on purpose is a transition, not
    // an outage (lib/health/deliberate-restart.mjs) — it shows as a warning.
    const restarting = restartingServices(state);
    // 'busy' (obs_api blocked by consolidation, alive) is OK — the same set the
    // dashboard and prompt hook use (lib/health/violations.mjs). Counting it
    // here turned [🏥] red for every consolidation run.
    const notRunning = services.filter(s =>
      s && s.status && !OK_SERVICE_STATUSES.has(s.status) && s.status !== 'unknown'
    );
    const downServices = notRunning.filter(s => !restarting.has(s.name));
    const restartingCount = notRunning.length - downServices.length;
    const dbStatus = state.databases?.status;
    const containerOk = !state.container?.healthcheck
      || state.container.healthcheck === 'healthy';

    const criticalCount = downServices.length
      + (dbStatus && dbStatus !== 'healthy' && dbStatus !== 'unknown' ? 1 : 0)
      + (containerOk ? 0 : 1);
    const overallStatus = criticalCount === 0 ? 'healthy' : 'degraded';

    return {
      status: 'operational',
      overallStatus,
      criticalCount,
      violationCount: 0,
      autoHealingActive: restartingCount > 0,
      restartingCount,
      lastUpdate: state.generated_at
    };
  }

  /**
   * Get UKB (Update Knowledge Base) process status
   * Shows running/stale/frozen 13-agent workflows
   */
  getUKBStatus() {
    try {
      const ukbManager = new UKBProcessManager();
      const summary = ukbManager.getStatusSummary();

      return {
        status: summary.total > 0 ? 'active' : 'idle',
        running: summary.running,
        stale: summary.stale,
        frozen: summary.frozen,
        total: summary.total
      };
    } catch (error) {
      if (process.env.DEBUG_STATUS) {
        console.error(`DEBUG: UKB status check failed: ${error.message}`);
      }
      return { status: 'error', running: 0, stale: 0, frozen: 0, total: 0 };
    }
  }

  async getGlobalHealthStatus() {
    try {
      // Phase 33: source of truth for sessions/GCM is the coordinator
      // (`http://localhost:3034/health/state`), replacing the legacy
      // `.logs/statusline-health-status.txt` written by a host daemon that
      // no longer exists. Output shape is preserved unchanged so the
      // downstream Sessions Display rendering (per-project labels with
      // active-pane underline) works as before.
      const coord = await this.getCoordinatorState();
      if (!coord.ok) {
        return {
          status: 'error',
          gcm: { icon: '❌', status: 'error' },
          sessions: {},
          guards: { icon: '❌', status: 'error' }
        };
      }
      const state = coord.state;

      const result = {
        status: 'operational',
        gcm: { icon: '✅', status: 'healthy' },
        sessions: {},
        guards: { icon: '✅', status: 'healthy' }
      };

      // Map coordinator's lsl_by_project rollup → sessions map keyed by
      // full project name. For healthy ETMs, surface the graduated session
      // lifecycle icons (🟢🟠🟤⚫💤) by stat-ing each entry's transcript
      // file and bucketing the age. The Phase 33 coordinator only exposes
      // a 3-state rollup (healthy/degraded/stopped); the per-project
      // user-activity age (the signal cooling-down depends on) is computed
      // here client-side from `lsl[*].transcriptPath` mtime.
      //
      // Lifecycle thresholds (5 bands; match docs/health-system/status-line.md):
      //   <5m   🟢  Active   (bright green)
      //   <30m  🟠  Cooling  (orange)
      //   <6h   🟤  Fading   (brown)
      //   <24h  ⚫  Inactive (black)
      //   ≥24h  💤  Sleeping
      // Earlier 🌲/🫒/🪨 icons were retired: 🫒 (U+1FAD2) and 🪨 (U+1FAA8)
      // are Unicode 13.0 (2020) — too new for most tmux wcwidth tables, so
      // tmux counted them as 1 cell while VS Code's xterm.js / iTerm2
      // rendered them as 2 cells, leaving recurring trailing residue at
      // the right edge of status-right. The replacement set sticks to
      // colored circles (U+1F7E0-U+1F7E4, Unicode 12.0) paired with
      // explicit codepoint-widths overrides in ~/.tmux.conf so tmux and
      // the terminal renderer agree on 2 cells per icon. 🟡 and 🔴 are
      // intentionally OMITTED from this lifecycle ladder — they are
      // reserved for unhealthy ETM states (warning / critical) which
      // bypass the lifecycle path entirely.
      const rollup = state.lsl_by_project || {};
      const lslEntries = Object.values(state.lsl || {});
      const agenticDir = dirname(process.env.CODING_TOOLS_PATH || process.env.CODING_REPO || rootDir);
      const claudeProjectsDir = process.env.HOME ? join(process.env.HOME, '.claude', 'projects') : null;
      // Phase 51 Plan 10: pre-load the sub-agent registry-reader so the
      // sync transcriptAgeMs closure below can call getProjectSubMt() at
      // each per-project tick without re-awaiting an import.
      const registry = await getRegistryReader();
      const transcriptAgeMs = (projectName) => {
        // Preferred: state.lsl carries explicit transcriptPaths from ETM
        // heartbeats. When multiple sessions target the same project
        // (e.g. Claude + OpenCode), pick the FRESHEST transcript — the
        // most recently active session should drive the project icon.
        let freshestAge = null;
        for (const entry of lslEntries) {
          if (entry?.projectName !== projectName || !entry?.transcriptPath) continue;
          try {
            const effMt = CombinedStatusLine._effectiveActivityMtime(entry.transcriptPath, projectName, registry);
            const mtime = effMt > 0 ? effMt : fs.statSync(entry.transcriptPath).mtimeMs;
            const age = Date.now() - mtime;
            if (freshestAge === null || age < freshestAge) freshestAge = age;
          } catch { /* skip unreadable paths */ }
        }
        // Fallback: scan the project's Claude transcript dir and specstory
        // history directly. Some ETMs heartbeat without a transcriptPath
        // (e.g. before any session activity has been observed). Without
        // this fallback, the age is null → ⚫ for sessions with no signal.
        //
        // Path encoding: forward-encode (`/` and `_` → `-`), mirroring
        // health-coordinator.js's encodeClaudeProjectDir.
        if (claudeProjectsDir && agenticDir) {
          const candidates = [
            join(agenticDir, projectName),
            join(agenticDir, '_work', projectName),
          ];
          // Claude .jsonl transcripts
          for (const projectPath of candidates) {
            const encoded = projectPath.replace(/[\/_]/g, '-');
            const dir = join(claudeProjectsDir, encoded);
            if (!existsSync(dir)) continue;
            try {
              const jsonls = fs.readdirSync(dir).filter(f => f.endsWith('.jsonl'));
              for (const f of jsonls) {
                // Content timestamp, not mtime — same reason as
                // _lastContentTimestampMs: idle sessions churn their trailing
                // metadata records and would otherwise all read as minutes-fresh.
                // Because freshestAge takes the MINIMUM across every source, one
                // mtime-derived reading here is enough to outvote an accurate
                // multi-day age from the specstory scan below, so this path has to
                // be content-derived too or the fix does nothing.
                const full = join(dir, f);
                const contentMt = CombinedStatusLine._lastContentTimestampMs(full);
                const mt = contentMt > 0 ? contentMt : fs.statSync(full).mtimeMs;
                const age = Date.now() - mt;
                if (freshestAge === null || age < freshestAge) freshestAge = age;
              }
            } catch { /* try next candidate */ }
          }
          // OpenCode / specstory transcripts — these live in the project's
          // history dir (.coding/history/<YYYY>/<MM>/) as .md files, written in
          // real time by OpenCode sessions.
          for (const projectPath of candidates) {
            const specstoryDir = repoHistoryDir(projectPath);
            if (!existsSync(specstoryDir)) continue;
            try {
              const now = new Date();
              const yearMonth = join(String(now.getFullYear()), String(now.getMonth() + 1).padStart(2, '0'));
              const monthDir = join(specstoryDir, yearMonth);
              if (!existsSync(monthDir)) continue;
              const mds = fs.readdirSync(monthDir).filter(f => f.endsWith('.md'));
              for (const f of mds) {
                const age = Date.now() - fs.statSync(join(monthDir, f)).mtimeMs;
                if (freshestAge === null || age < freshestAge) freshestAge = age;
              }
            } catch { /* skip */ }
          }
        }
        return freshestAge;
      };
      const ageToActivityIcon = (ageMs) => {
        // null age (no transcript anywhere on disk) is genuinely unknown.
        // Treat it as Inactive ⚫ rather than Active 🟢 — better to
        // under-promise activity than to over-promise it, and the user
        // can tell at a glance that this session has no observable signal.
        if (ageMs === null) return LIFECYCLE_ICONS.INACTIVE;
        if (ageMs < 5 * 60_000) return LIFECYCLE_ICONS.ACTIVE;
        if (ageMs < 30 * 60_000) return LIFECYCLE_ICONS.COOLING;
        if (ageMs < 6 * 60 * 60_000) return LIFECYCLE_ICONS.FADING;
        if (ageMs < 24 * 60 * 60_000) return LIFECYCLE_ICONS.INACTIVE;
        return LIFECYCLE_ICONS.SLEEPING;
      };
      // Freshest ETM heartbeat age for a project. Used to promote the
      // transcript-derived icon to 🟢 when the ETM is actively observing
      // activity that doesn't manifest as new .jsonl writes — e.g. a
      // long-running agent turn (one prompt that takes 25 min to complete)
      // or a non-Claude session (OpenCode/Copilot) whose transcript path
      // isn't a real file. Returns null if no running heartbeat is present.
      const heartbeatAgeMs = (projectName) => {
        let latestBeat = 0;
        for (const e of lslEntries) {
          if (e?.projectName !== projectName) continue;
          if (e.status === 'stopped') continue;
          if (e.lastBeat && e.lastBeat > latestBeat) latestBeat = e.lastBeat;
        }
        return latestBeat > 0 ? Date.now() - latestBeat : null;
      };
      // Age of the ETM's real-time content-activity signal — set only on
      // observed transcript growth (message-count / file-size increase), NOT
      // on spawn or laptop wake. This is the authoritative "the agent is
      // genuinely working right now" clock, immune to the sparse hourly-
      // bucketed specstory mtime that lags far behind a long OpenCode turn.
      const contentActivityAgeMs = (projectName) => {
        let latest = 0;
        for (const e of lslEntries) {
          if (e?.projectName !== projectName) continue;
          if (e.status === 'stopped') continue;
          if (e.lastContentActivityTs && e.lastContentActivityTs > latest) latest = e.lastContentActivityTs;
        }
        return latest > 0 ? Date.now() - latest : null;
      };
      // Does this project have a readable Claude .jsonl transcript? Only such a
      // project is EXPECTED to publish lastContentActivityTs, so it is the only
      // one for which a MISSING content clock is informative rather than normal.
      // Gates the promotion fallback below.
      const hasClaudeTranscript = (projectName) => {
        for (const e of lslEntries) {
          if (e?.projectName !== projectName) continue;
          if (e.status === 'stopped') continue;
          if (!e.transcriptPath || !e.transcriptPath.endsWith('.jsonl')) continue;
          try { if (fs.statSync(e.transcriptPath).size > 0) return true; } catch { /* unreadable */ }
        }
        return false;
      };
      for (const [projectName, status] of Object.entries(rollup)) {
        let icon;
        let activityAgeMs = null;
        if (status === 'healthy') {
          activityAgeMs = transcriptAgeMs(projectName);
          icon = ageToActivityIcon(activityAgeMs);
          // Heartbeat promotion: if the transcript-derived icon is not
          // already Active but the ETM is heartbeating fresh (<5min),
          // override to Active. The transcript advances only at prompt
          // boundaries, so a session in the middle of a long agent turn
          // looks idle by timestamp but is actually in full swing. The
          // heartbeat is the canonical "monitor is alive" signal, but on
          // its own it also fires after laptop wake — so we gate promotion
          // on genuine recent activity. Prefer the ETM's real-time
          // content-activity clock; fall back to the transcript age only
          // when it's unavailable. Both are now content-derived (the
          // fallback used to be raw mtime, which an idle session's metadata
          // rewrites kept minutes-fresh — that made this promotion
          // unconditional and pinned every live session at Active).
          if (icon !== LIFECYCLE_ICONS.ACTIVE) {
            const hbAge = heartbeatAgeMs(projectName);
            const contentAge = contentActivityAgeMs(projectName);
            // A fresh heartbeat proves the MONITOR is alive, not that anyone is
            // working. Those came apart once an ETM could outlive its session:
            // the coordinator's spawner has no reaper, so a closed session's ETM
            // keeps beating and this promotion painted the project bright green —
            // "actively working" — for as long as it survived.
            //
            // The content-activity clock is the honest signal (set only on
            // observed transcript growth, never on spawn or wake). Measured on a
            // closed session vs a live one: NULL vs 2s.
            //
            // So the fallback to transcript age is allowed ONLY where a missing
            // content clock is normal rather than evidence of absence — a
            // non-Claude session (OpenCode/Copilot) whose transcript path is not
            // a readable .jsonl and which therefore never publishes one. For a
            // real Claude transcript, no content clock now means no promotion.
            const activeEnough = contentAge !== null
              ? contentAge < 45 * 60_000
              : (!hasClaudeTranscript(projectName)
                 && activityAgeMs !== null && activityAgeMs < 45 * 60_000);
            if (hbAge !== null && hbAge < 5 * 60_000 && activeEnough) {
              icon = LIFECYCLE_ICONS.ACTIVE;
            }
          }

        } else if (status === 'degraded' || status === 'stale' || status === 'warning') {
          icon = ALARM_DOTS.WARN;
        } else {
          icon = ALARM_DOTS.CRIT;
        }
        // All five ramp shades (see LIFECYCLE_ICONS) reflect a healthy ETM with
        // varying user-activity age; ALARM_DOTS are the two unhealthy states.
        //
        // sessionStatus is derived from `status` — the value we branched on
        // three lines up — NOT by comparing `icon` back against a literal. The
        // old form (`icon === '🟡' ? 'warning' : ...`) made the icon the source
        // of truth for the status, so changing a glyph silently reclassified
        // every session as 'healthy'. Deriving forward makes the glyph a pure
        // presentation choice.
        const sessionStatus = status === 'healthy' ? 'healthy'
                            : (status === 'degraded' || status === 'stale' || status === 'warning') ? 'warning'
                            : 'unhealthy';
        result.sessions[projectName] = { icon, status: sessionStatus, activityAgeMs };
      }

      // Sidecar: { projectName: transcriptPath } so status-line-fast.cjs can
      // patch lifecycle icons inline using fresh transcript mtimes — without
      // having to wait for the next async CSL refresh. This is what makes the
      // lifecycle icons snap on the very next tmux tick after user activity,
      // instead of lagging up to ~30s for the cache regen cycle to run.
      //
      // For projects whose coordinator entry lacks a transcriptPath
      // (e.g. an ETM spawned for an idle tmux session that hasn't sent
      // a prompt in this ETM's lifetime), fall back to scanning the
      // project's Claude transcript dir directly and recording the
      // freshest .jsonl. Without this, idle-but-tracked projects fall
      // out of the fast-path patch set and their icon freezes at
      // whatever the cache says.
      try {
        const projectsFile = join(rootDir, '.logs', 'combined-status-line-projects.json');
        const mapping = {};
        const seen = new Set();
        // Freshest lastBeat per project, used by the fast-path patcher to
        // mirror the heartbeat-promotion logic without having to re-poll
        // the coordinator on every tmux tick.
        const freshestBeat = new Map();
        // Freshest real content-activity ts per project (ETM-reported), so the
        // fast-path can gate 🟢 promotion on genuine activity, not the sparse
        // specstory mtime.
        const freshestAct = new Map();
        for (const e of lslEntries) {
          if (!e?.projectName) continue;
          if (e.lastBeat && e.lastBeat > (freshestBeat.get(e.projectName) || 0)) {
            freshestBeat.set(e.projectName, e.lastBeat);
          }
          if (e.lastContentActivityTs && e.lastContentActivityTs > (freshestAct.get(e.projectName) || 0)) {
            freshestAct.set(e.projectName, e.lastContentActivityTs);
          }
        }
        // When multiple sessions target the same project (e.g. Claude +
        // OpenCode), pick the FRESHEST transcript so the most recently
        // active session drives the project icon in the fast-path patcher.
        for (const entry of lslEntries) {
          if (!entry?.projectName || !entry?.transcriptPath) continue;
          let parentMt = 0;
          try { parentMt = fs.statSync(entry.transcriptPath).mtimeMs; } catch { continue; }
          // Sub-agent freshness: folded in so the fast-path can promote
          // the bubble when work is happening inside a sub-agent and the
          // parent transcript file is frozen. Phase 51 sourced from the
          // sub-agent registry-reader (heartbeat files from live daemons)
          // — replaces the 2026-05-24 mitigation that walked subagents/.
          const effMt = CombinedStatusLine._effectiveActivityMtime(entry.transcriptPath, entry.projectName, registry);
          const subMt = effMt > parentMt ? effMt : 0;
          const mt = effMt > parentMt ? effMt : parentMt;
          const prev = mapping[entry.projectName];
          if (!prev || mt > prev._mt) {
            mapping[entry.projectName] = {
              tp: entry.transcriptPath,
              hbTs: freshestBeat.get(entry.projectName) || 0,
              caTs: freshestAct.get(entry.projectName) || 0,
              subMt,            // fast-path uses max(stat(tp).mtimeMs, subMt)
              _mt: mt,          // internal; stripped before write
            };
          }
          seen.add(entry.projectName);
        }
        // Strip internal _mt before persisting (subMt is part of the on-disk shape)
        for (const v of Object.values(mapping)) delete v._mt;
        // Fallback: for projects in rollup but with no transcriptPath,
        // look up via the same forward-encoded dir scan as transcriptAgeMs.
        for (const projectName of Object.keys(rollup)) {
          if (seen.has(projectName)) continue;
          if (!claudeProjectsDir || !agenticDir) continue;
          const candidates = [
            join(agenticDir, projectName),
            join(agenticDir, '_work', projectName),
          ];
          let bestPath = null;
          let bestMtime = 0;
          // Claude .jsonl transcripts
          for (const projectPath of candidates) {
            const encoded = projectPath.replace(/[\/_]/g, '-');
            const dir = join(claudeProjectsDir, encoded);
            if (!existsSync(dir)) continue;
            try {
              for (const f of fs.readdirSync(dir).filter(f => f.endsWith('.jsonl'))) {
                const p = join(dir, f);
                const m = fs.statSync(p).mtimeMs;
                if (m > bestMtime) { bestMtime = m; bestPath = p; }
              }
            } catch { /* try next candidate */ }
          }
          // OpenCode .specstory transcripts
          for (const projectPath of candidates) {
            const specDir = repoHistoryDir(projectPath);
            if (!existsSync(specDir)) continue;
            try {
              const now = new Date();
              const monthDir = join(specDir, String(now.getFullYear()), String(now.getMonth() + 1).padStart(2, '0'));
              if (!existsSync(monthDir)) continue;
              for (const f of fs.readdirSync(monthDir).filter(f => f.endsWith('.md'))) {
                const p = join(monthDir, f);
                const m = fs.statSync(p).mtimeMs;
                if (m > bestMtime) { bestMtime = m; bestPath = p; }
              }
            } catch { /* skip */ }
          }
          if (bestPath) {
            mapping[projectName] = {
              tp: bestPath,
              hbTs: freshestBeat.get(projectName) || 0,
              caTs: freshestAct.get(projectName) || 0,
            };
          }
        }
        writeFileSync(projectsFile, JSON.stringify(mapping), 'utf8');
      } catch { /* best effort */ }

      return result;
    } catch (error) {
      return { 
        status: 'error',
        error: error.message,
        gcm: { icon: '❌', status: 'error' },
        sessions: {},
        guards: { icon: '❌', status: 'error' }
      };
    }
  }

  async getRedirectStatus() {
    try {
      // Only show the redirect indicator when working OUTSIDE the tools repo.
      const targetProject = process.env.TRANSCRIPT_SOURCE_PROJECT;

      // If the target IS the tools repo, no redirect is happening.
      //
      // Was `targetProject.includes(codingPath)` — a substring test that also
      // matched any path merely PREFIXED by the tools checkout, so a sibling
      // like `<repo>-history` or a nested worktree read as "no redirect" and
      // the badge silently vanished. isToolsRepo() is the realpath comparison.
      if (!targetProject || isToolsRepo(targetProject)) {
        if (process.env.DEBUG_STATUS) {
          console.error(`DEBUG: Target is the tools repo (${targetProject}), no redirect needed`);
        }
        return { active: false };
      }
      
      // Check if current conversation involves coding by reading stdin JSON input
      const input = await this.readStdinInput();
      if (input && input.transcript_path) {
        return await this.analyzeConversationForCoding(input.transcript_path);
      }
      
      if (process.env.DEBUG_STATUS) {
        console.error(`DEBUG: No transcript path available for conversation analysis`);
      }
      
      return { active: false };
    } catch (error) {
      if (process.env.DEBUG_STATUS) {
        console.error(`DEBUG: Redirect analysis failed: ${error.message}`);
      }
      return { active: false };
    }
  }

  async readStdinInput() {
    try {
      // Read JSON input from stdin if available.
      // TTY: no stdin payload expected when invoked directly by a human.
      if (process.stdin.isTTY) return null;

      // Piped stdin without an explicit EOF (e.g. fast.cjs forgetting to
      // close the pipe) used to hang here for the full 8s SYS:TIMEOUT
      // window. Guard with a short race so this code path can NEVER be
      // the reason the statusline times out — at worst we miss a single
      // stdin payload and getRedirectStatus returns { active: false }.
      const STDIN_DEADLINE_MS = 200;
      const readPromise = (async () => {
        let data = '';
        for await (const chunk of process.stdin) {
          data += chunk;
        }
        return data;
      })();
      const timeoutPromise = new Promise(resolve =>
        setTimeout(() => resolve(null), STDIN_DEADLINE_MS)
      );
      const data = await Promise.race([readPromise, timeoutPromise]);
      if (data == null) return null; // deadline hit — no stdin payload
      return data.trim() ? JSON.parse(data) : null;
    } catch (error) {
      return null;
    }
  }

  resolveRelativePaths(input, workingDir) {
    // Helper to resolve relative paths in tool inputs using working directory context
    const resolved = { ...input };
    
    // Common file path fields in tool inputs
    const pathFields = ['file_path', 'path', 'command', 'glob'];
    
    for (const field of pathFields) {
      if (resolved[field] && typeof resolved[field] === 'string') {
        const value = resolved[field];
        // If it's a relative path and we have a working directory, resolve it
        if (!value.startsWith('/') && workingDir) {
          resolved[field] = `${workingDir}/${value}`;
        }
      }
    }
    
    return resolved;
  }

  async analyzeConversationForCoding(transcriptPath) {
    try {
      if (!existsSync(transcriptPath)) {
        return { active: false };
      }

      const transcript = readFileSync(transcriptPath, 'utf8');
      const lines = transcript.trim().split('\n').filter(line => line.trim());
      
      const codingPath = process.env.CODING_TOOLS_PATH || process.env.CODING_REPO || rootDir;
      const codingIndicators = [
        codingPath.toLowerCase(),
        '/coding/',
        'coding/',
        'combined-status-line',
        'transcript-monitor',
        'enhanced-transcript',
        'scripts/',
        '.js"',
        '.ts"',
        'status line',
        'statusline'
      ];

      // Find the most recent complete exchange (user prompt + assistant responses)
      let currentExchangeLines = [];
      let lastUserMessageIndex = -1;
      
      // First, find the last user message
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i];
        if (!line.trim()) continue;
        
        try {
          const entry = JSON.parse(line);
          if (entry.type === 'user' && !entry.isMeta) {
            lastUserMessageIndex = i;
            break;
          }
        } catch (parseError) {
          continue;
        }
      }
      
      if (lastUserMessageIndex === -1) {
        return { active: false }; // No user messages found
      }
      
      // Collect the exchange: last user message + subsequent assistant responses
      for (let i = lastUserMessageIndex; i < lines.length; i++) {
        const line = lines[i];
        if (!line.trim()) continue;
        
        try {
          const entry = JSON.parse(line);
          // Include the user message and any assistant responses that follow
          if (entry.type === 'user' || entry.type === 'assistant') {
            // Stop if we hit a new user message (unless it's the first one we found)
            if (entry.type === 'user' && i > lastUserMessageIndex) {
              break;
            }
            currentExchangeLines.push(line);
          }
        } catch (parseError) {
          continue;
        }
      }
      
      // Analyze the current exchange for coding activity with working directory context
      let currentWorkingDir = null;
      let foundCodingActivity = false;
      
      // Process entries to track working directory changes and detect coding activity
      for (const line of currentExchangeLines) {
        try {
          const entry = JSON.parse(line);
          
          // Update working directory context from transcript metadata
          if (entry.cwd) {
            currentWorkingDir = entry.cwd;
          }
          
          // Check both USER and ASSISTANT messages for redirect detection
          // Skip system messages (hooks, internal operations)
          if (entry.type === 'system') continue;
          
          // Only check user and assistant messages
          if (entry.type !== 'user' && entry.type !== 'assistant') continue;
          
          // Extract message content based on entry type
          let actualContent = '';
          if (entry.message && entry.message.content) {
            // Handle different content formats
            if (typeof entry.message.content === 'string') {
              actualContent = entry.message.content.toLowerCase();
            } else if (Array.isArray(entry.message.content)) {
              for (const item of entry.message.content) {
                if (item.type === 'text' && item.text) {
                  actualContent += item.text.toLowerCase() + ' ';
                } else if (entry.type === 'user' && item.type === 'tool_result') {
                  // Skip tool results for user messages (they contain previous outputs)
                  continue;
                } else if (entry.type === 'assistant' && item.type === 'tool_use') {
                  // Include tool usage from assistant messages for coding detection
                  let toolContent = JSON.stringify(item.input).toLowerCase();
                  
                  // Resolve relative paths using working directory context
                  if (currentWorkingDir && item.input && typeof item.input === 'object') {
                    const resolvedInput = this.resolveRelativePaths(item.input, currentWorkingDir);
                    toolContent = JSON.stringify(resolvedInput).toLowerCase();
                  }
                  
                  actualContent += toolContent + ' ';
                }
              }
            }
          } else if (entry.content && typeof entry.content === 'string') {
            actualContent = entry.content.toLowerCase();
          }
          
          // Skip if no actual content
          if (!actualContent) continue;
          
          // Check for coding indicators
          for (const indicator of codingIndicators) {
            if (actualContent.includes(indicator)) {
              if (process.env.DEBUG_STATUS) {
                console.error(`DEBUG: Found coding indicator "${indicator}" in ${entry.type} message`);
                console.error(`DEBUG: Working directory context: ${currentWorkingDir}`);
              }
              foundCodingActivity = true;
              break;
            }
          }
          
          // Also check whether the turn was made from inside the tools repo.
          //
          // Was `currentWorkingDir.includes('/coding')` — true for any path with
          // that word in it (`~/Agentic/coding-history`, `~/src/decoding`), which
          // lit the badge for turns that had nothing to do with the toolchain.
          if (isToolsRepo(currentWorkingDir)) {
            if (process.env.DEBUG_STATUS) {
              console.error(`DEBUG: Working in coding directory: ${currentWorkingDir}`);
            }
            foundCodingActivity = true;
          }
          
          if (foundCodingActivity) break;
          
        } catch (parseError) {
          // Skip malformed JSON lines
          continue;
        }
      }
      
      if (foundCodingActivity) {
        return {
          active: true,
          target: 'coding',
          source: 'current_exchange',
          workingDir: currentWorkingDir
        };
      }
      
      return { active: false };
    } catch (error) {
      if (process.env.DEBUG_STATUS) {
        console.error(`DEBUG: Conversation analysis failed: ${error.message}`);
      }
      return { active: false };
    }
  }

  async ensureTranscriptMonitorRunning() {
    try {
      const projectPath = process.env.TRANSCRIPT_SOURCE_PROJECT;
      if (!projectPath) {
        return;
      }

      const ProcessStateManager = (await import('./process-state-manager.js')).default;
      const psm = new ProcessStateManager();
      await psm.initialize();

      try {
        if (await psm.isProjectStopped(projectPath)) {
          if (process.env.DEBUG_STATUS) {
            console.error('DEBUG: Project intentionally stopped, not restarting monitor');
          }
          return;
        }
      } catch {
        // Fail-open: if isProjectStopped check fails, continue.
      }

      const existingMonitor = await psm.getService('enhanced-transcript-monitor', 'per-project', { projectPath });

      if (existingMonitor && psm.isProcessAlive(existingMonitor.pid)) {
        if (process.env.DEBUG_STATUS) {
          console.error('DEBUG: Transcript monitor already running (PID:', existingMonitor.pid, ')');
        }
        return;
      }

      if (existingMonitor) {
        if (process.env.DEBUG_STATUS) {
          console.error('DEBUG: Registered monitor PID', existingMonitor.pid, 'is dead, cleaning up...');
        }
        await psm.unregisterService('enhanced-transcript-monitor', 'per-project', { projectPath });
      }

      if (process.env.DEBUG_STATUS) {
        console.error('DEBUG: Transcript monitor not running, starting...');
      }
      await this.startTranscriptMonitor();
    } catch (error) {
      if (process.env.DEBUG_STATUS) {
        console.error('DEBUG: Error checking transcript monitor:', error.message);
      }
    }
  }

  async startTranscriptMonitor() {
    try {
      const codingPath = process.env.CODING_TOOLS_PATH || process.env.CODING_REPO || rootDir;
      const monitorScript = join(codingPath, 'scripts', 'enhanced-transcript-monitor.js');

      if (!existsSync(monitorScript)) {
        return; // Script not found, skip auto-start
      }

      // Determine project path - MUST be explicit
      const projectPath = process.env.TRANSCRIPT_SOURCE_PROJECT;
      if (!projectPath) {
        if (process.env.DEBUG_STATUS) {
          console.error('DEBUG: Cannot start transcript monitor - no TRANSCRIPT_SOURCE_PROJECT set');
        }
        return; // Don't start without explicit project path
      }

      const { spawn } = await import('child_process');

      // Start monitor in background with proper environment
      const env = {
        ...process.env,
        CODING_TOOLS_PATH: codingPath,
        TRANSCRIPT_SOURCE_PROJECT: projectPath
      };

      // CRITICAL: Pass project path as argument, not just environment
      const monitor = spawn('node', [monitorScript, projectPath], {
        detached: true,
        stdio: 'ignore',
        env
      });

      monitor.unref(); // Allow parent to exit without waiting

      if (process.env.DEBUG_STATUS) {
        console.error('DEBUG: Started integrated transcript monitor with PID:', monitor.pid);
      }

      // CRITICAL: Register spawned process with PSM
      try {
        const ProcessStateManager = (await import('./process-state-manager.js')).default;
        const psm = new ProcessStateManager();
        await psm.initialize();

        await psm.registerService({
          name: 'enhanced-transcript-monitor',
          pid: monitor.pid,
          type: 'per-project',
          script: 'enhanced-transcript-monitor.js',
          projectPath: projectPath,
          metadata: {
            spawnedBy: 'combined-status-line',
            autoStarted: true
          }
        });

        if (process.env.DEBUG_STATUS) {
          console.error('DEBUG: Registered monitor with PSM');
        }
      } catch (psmError) {
        console.error('Failed to register monitor with PSM:', psmError.message);
        // Continue anyway - process is running even if registration failed
      }
    } catch (error) {
      if (process.env.DEBUG_STATUS) {
        console.error('DEBUG: Failed to start transcript monitor:', error.message);
      }
    }
  }

  /**
   * Ensure ALL transcript monitors are running for all discovered projects
   * This is a safety net in addition to the global supervisor
   */
  async ensureAllTranscriptMonitorsRunning() {
    try {
      const codingPath = process.env.CODING_TOOLS_PATH || process.env.CODING_REPO || rootDir;

      // Dynamic path computation - no hardcoded user paths
      const agenticDir = dirname(codingPath);
      const homeDir = process.env.HOME;
      const escapedAgenticPath = agenticDir.replace(/\//g, '-').replace(/^-/, '');
      const claudeProjectPrefix = `-${escapedAgenticPath}-`;

      // Rate limit: Only check every 60 seconds to avoid spawning storms
      const now = Date.now();
      if (this._lastAllMonitorCheck && now - this._lastAllMonitorCheck < 60000) {
        return;
      }
      this._lastAllMonitorCheck = now;

      const ProcessStateManager = (await import('./process-state-manager.js')).default;
      const psm = new ProcessStateManager({ codingRoot: codingPath });
      await psm.initialize();

      // Discover projects from multiple sources
      const projects = new Set();

      // Source 1: PSM registry
      try {
        const registry = await psm.getAllServices();
        const projectServices = registry.services?.projects || {};
        for (const projectPath of Object.keys(projectServices)) {
          if (projectPath.includes('/Agentic/')) {
            projects.add(projectPath);
          }
        }
      } catch {
        // Ignore PSM errors
      }

      // Source 2: Health files
      try {
        const healthDir = join(codingPath, '.health');
        if (existsSync(healthDir)) {
          const files = fs.readdirSync(healthDir);
          for (const file of files) {
            const match = file.match(/^(.+)-transcript-monitor-health\.json$/);
            if (match) {
              const projectPath = join(agenticDir, match[1]);
              if (existsSync(projectPath)) {
                projects.add(projectPath);
              }
            }
          }
        }
      } catch {
        // Ignore health file errors
      }

      // Source 3: Claude transcript directories with ACTIVE sessions only
      // Only spawn monitors for projects with actively-written transcripts (< 2 min)
      // This prevents orphaned monitors for sessions that closed without explicit stop
      try {
        if (!homeDir) throw new Error('HOME not set');
        const claudeProjectsDir = join(homeDir, '.claude', 'projects');
        if (existsSync(claudeProjectsDir)) {
          const dirs = fs.readdirSync(claudeProjectsDir);
          for (const dir of dirs) {
            if (!dir.startsWith(claudeProjectPrefix)) continue;
            const projectName = dir.slice(claudeProjectPrefix.length);
            if (projectName) {
              const projectPath = join(agenticDir, projectName);
              if (existsSync(projectPath)) {
                const transcriptDir = join(claudeProjectsDir, dir);
                const jsonlFiles = fs.readdirSync(transcriptDir).filter(f => f.endsWith('.jsonl'));
                if (jsonlFiles.length > 0) {
                  const latestMtime = Math.max(
                    ...jsonlFiles.map(f => fs.statSync(join(transcriptDir, f)).mtime.getTime())
                  );
                  // Active session: transcript written in last 2 minutes
                  if (Date.now() - latestMtime < 120000) {
                    projects.add(projectPath);
                  }
                }
              }
            }
          }
        }
      } catch {
        // Ignore Claude dir errors
      }

      // Check each project's monitor health
      for (const projectPath of projects) {
        // Skip projects that were intentionally stopped (prevents restart loops)
        try {
          if (await psm.isProjectStopped(projectPath)) {
            if (process.env.DEBUG_STATUS) {
              console.error(`DEBUG: Skipping ${basename(projectPath)}: intentionally stopped`);
            }
            continue;
          }
        } catch {
          // Fail-open: if check fails, continue with normal flow
        }

        const projectName = basename(projectPath);

        let needsRestart = false;
        let reason = '';

        const existingMonitor = await psm.getService('enhanced-transcript-monitor', 'per-project', { projectPath });
        if (!existingMonitor) {
          needsRestart = true;
          reason = 'no PSM entry';
        } else if (!psm.isProcessAlive(existingMonitor.pid)) {
          needsRestart = true;
          reason = `PID ${existingMonitor.pid} is dead`;
        }

        if (needsRestart) {
          if (process.env.DEBUG_STATUS) {
            console.error(`DEBUG: Restarting monitor for ${projectName}: ${reason}`);
          }

          // Use existing startTranscriptMonitor logic but with explicit project
          try {
            const monitorScript = join(codingPath, 'scripts', 'enhanced-transcript-monitor.js');
            if (existsSync(monitorScript)) {
              // Clean up dead PSM entry
              await psm.unregisterService('enhanced-transcript-monitor', 'per-project', { projectPath });

              const { spawn } = await import('child_process');
              const monitor = spawn('node', [monitorScript, projectPath], {
                detached: true,
                stdio: 'ignore',
                env: { ...process.env, CODING_REPO: codingPath, TRANSCRIPT_SOURCE_PROJECT: projectPath },
                cwd: codingPath
              });
              monitor.unref();

              await psm.registerService({
                name: 'enhanced-transcript-monitor',
                pid: monitor.pid,
                type: 'per-project',
                script: 'enhanced-transcript-monitor.js',
                projectPath,
                metadata: { spawnedBy: 'combined-status-line-all', restartedAt: new Date().toISOString() }
              });

              if (process.env.DEBUG_STATUS) {
                console.error(`DEBUG: Started monitor for ${projectName} (PID: ${monitor.pid})`);
              }
            }
          } catch (spawnError) {
            if (process.env.DEBUG_STATUS) {
              console.error(`DEBUG: Failed to restart monitor for ${projectName}: ${spawnError.message}`);
            }
          }
        }
      }
    } catch (error) {
      if (process.env.DEBUG_STATUS) {
        console.error('DEBUG: Error in ensureAllTranscriptMonitorsRunning:', error.message);
      }
    }
  }

  /**
   * Ensure statusline health monitor daemon is running (global singleton via PSM)
   * This is the "watcher of the watcher" - auto-restarts the health monitor if it dies
   */
  async ensureStatuslineHealthMonitorRunning() {
    try {
      const codingPath = process.env.CODING_TOOLS_PATH || process.env.CODING_REPO || rootDir;

      // Check PSM for existing healthy instance
      try {
        const ProcessStateManager = (await import('./process-state-manager.js')).default;
        const psm = new ProcessStateManager();
        await psm.initialize();

        // Clean up dead processes first
        await psm.cleanupDeadProcesses();

        // Check if statusline-health-monitor is running
        const isRunning = await psm.isServiceRunning('statusline-health-monitor', 'global');

        if (isRunning) {
          // Already running, nothing to do
          if (process.env.DEBUG_STATUS) {
            console.error('DEBUG: Statusline health monitor already running via PSM');
          }
          return;
        }
      } catch (psmError) {
        if (process.env.DEBUG_STATUS) {
          console.error('DEBUG: PSM check failed:', psmError.message);
        }
        // Fall through to status file check
      }

      // Fallback: Check status file freshness
      const statusFile = join(codingPath, '.logs', 'statusline-health-status.txt');

      if (existsSync(statusFile)) {
        const stats = fs.statSync(statusFile);
        const age = Date.now() - stats.mtime.getTime();

        // If status file updated in last 30 seconds, monitor is likely running
        if (age < 30000) {
          if (process.env.DEBUG_STATUS) {
            console.error('DEBUG: Status file fresh, monitor likely running');
          }
          return;
        }
      }

      // Monitor not running or stale - start it
      if (process.env.DEBUG_STATUS) {
        console.error('DEBUG: Statusline health monitor not detected, starting...');
      }
      await this.startStatuslineHealthMonitor();
    } catch (error) {
      if (process.env.DEBUG_STATUS) {
        console.error('DEBUG: Error checking statusline health monitor:', error.message);
      }
    }
  }

  /**
   * Start the statusline health monitor daemon
   */
  async startStatuslineHealthMonitor() {
    try {
      const codingPath = process.env.CODING_TOOLS_PATH || process.env.CODING_REPO || rootDir;
      const monitorScript = join(codingPath, 'scripts', 'statusline-health-monitor.js');

      if (!existsSync(monitorScript)) {
        console.error('DEBUG: Statusline health monitor script not found');
        return;
      }

      const { spawn } = await import('child_process');

      // Start monitor in daemon mode with auto-heal enabled
      const monitor = spawn('node', [monitorScript, '--daemon', '--auto-heal'], {
        detached: true,
        stdio: 'ignore',
        cwd: codingPath,
        env: {
          ...process.env,
          CODING_REPO: codingPath
        }
      });

      monitor.unref(); // Allow parent to exit without waiting

      if (process.env.DEBUG_STATUS) {
        console.error('DEBUG: Started statusline health monitor with PID:', monitor.pid);
      }

      // Note: The monitor will register itself with PSM on startup
      // We don't need to register it here since it has its own PSM integration

    } catch (error) {
      if (process.env.DEBUG_STATUS) {
        console.error('DEBUG: Failed to start statusline health monitor:', error.message);
      }
    }
  }


  // Phase 33 plan 07: the legacy host process-supervisor daemon is gone
  // (deleted in plan 33-07 cutover); launchd's com.coding.health-coordinator
  // KeepAlive is the authoritative supervisor for the host-side health
  // stack. The methods that used to probe the legacy supervisor's
  // heartbeat file and spawn it on demand were removed along with their
  // `.health/supervisor-heartbeat.json` dependency. combined-status-line
  // is now display-only.

  async buildCombinedStatus(constraint, semantic, knowledge, proxy, liveLogTarget, redirectStatus, globalHealth, healthVerifier, ukbStatus, network) {
    const parts = [];
    let overallColor = 'green';

    // Resolved feature set. Set by generateStatus(); defaulted to all-on so
    // that calling this method directly (tests, bin/status) behaves as before.
    const f = this.features || new Proxy({}, { get: () => true });

    // Whether ANY Claude session has a fresh heartbeat. When the user is idle,
    // we suppress the "warning" verdict on coordinator-derived badges and show
    // ⚫ idle instead — "no recent activity" is expected during idle and
    // shouldn't paint the line yellow/red.
    const userActive = await this.isUserActive();

    // Store GCM status for health indicator (calculated first since health is first in display)
    const gcmIcon = globalHealth?.gcm?.icon || '🟡';
    const gcmHealthy = gcmIcon === '✅';


    // Unified Health Status - FIRST in status line
    // Merges GCM + Health Verifier into single indicator showing overall system health
    //
    // Feature gating from here down is OMISSION, never greying: the status line
    // is a fixed-width budget shared with the context gauge and the clock, and a
    // greyed placeholder for something the user switched off would cost cells
    // that the badges they DO want get truncated from. The dashboard is where
    // "off" is shown; here it is simply absent.
    if (!f.health) {
      // no badge
    } else if (healthVerifier && healthVerifier.status === 'operational') {
      const criticalCount = healthVerifier.criticalCount || 0;
      const violationCount = healthVerifier.violationCount || 0;
      // Trust the verifier's verdict: when it has classified the run as
      // healthy (and isn't currently auto-healing), accepted/non-critical
      // violations should not flip the badge to yellow. Same fix pattern
      // as health-prompt-hook.js outputHealthContext().
      const verifierHealthy = healthVerifier.overallStatus === 'healthy'
        && !healthVerifier.autoHealingActive;

      if (criticalCount > 0) {
        parts.push(`[🏥${STATE_DOTS.CRIT}]`); // Critical - check dashboard
        overallColor = 'red';
      } else if (!gcmHealthy) {
        parts.push(`[🏥${STATE_DOTS.WARN}]`); // GCM unhealthy (independent of verifier)
        if (overallColor === 'green') overallColor = 'yellow';
      } else if (healthVerifier.restartingCount > 0) {
        parts.push(`[🏥${STATE_DOTS.WARN}]`); // The coordinator is restarting a service
        if (overallColor === 'green') overallColor = 'yellow';
      } else if (verifierHealthy || violationCount === 0) {
        parts.push(`[🏥${STATE_DOTS.OK}]`); // All healthy (GCM + services)
      } else {
        parts.push(`[🏥${STATE_DOTS.WARN}]`); // Non-accepted violations
        if (overallColor === 'green') overallColor = 'yellow';
      }
    } else if (healthVerifier && healthVerifier.status === 'stale') {
      parts.push('[🏥⏰]'); // Stale
      if (overallColor === 'green') overallColor = 'yellow';
    } else if (!gcmHealthy) {
      parts.push(`[🏥${STATE_DOTS.WARN}]`); // GCM unhealthy
      if (overallColor === 'green') overallColor = 'yellow';
    } else if (healthVerifier && healthVerifier.status === 'error') {
      parts.push(`[🏥${STATE_DOTS.CRIT}]`); // Error
      if (overallColor === 'green') overallColor = 'yellow';
    } else {
      parts.push(`[🏥${STATE_DOTS.IDLE}]`); // Offline
    }

    // Sessions Display (without separate GCM indicator - merged into 🏥)
    // Show all sessions - inactive ones display with dark icons (💤/⚫)
    // Only remove sessions when the Claude session is actually closed/exited
    if (f.lsl && globalHealth && globalHealth.status !== 'error') {
      const sessionEntries = Object.entries(globalHealth.sessions || {});

      if (sessionEntries.length > 0) {
        // TMUX_PANE_PATH is expanded per-window by tmux (#{pane_current_path})
        // so each window's statusbar underlines its own project.
        const currentProject = process.env.TMUX_PANE_PATH
          || process.env.TRANSCRIPT_SOURCE_PROJECT
          || process.cwd();
        const currentProjectName = currentProject.split('/').pop();
        const currentAbbrev = this.getProjectAbbreviation(currentProjectName);

        const sessionStatuses = sessionEntries
          .map(([project, health]) => {
            const abbrev = this.getProjectAbbreviation(project);
            const isCurrentProject = abbrev === currentAbbrev;
            const displayAbbrev = isCurrentProject ? `#[underscore]${abbrev}#[nounderscore]` : abbrev;
            // Add agent type prefix for non-Claude agents (pi, opencode, copilot)
            const agentType = health.details ? this.extractAgentType(health.details) : null;
            const agentPrefix = agentType && this.agentDisplay[agentType] ? this.agentDisplay[agentType].prefix : '';
            // Each bubble is its own mouse target: the range wraps ONE project,
            // so a click resolves to the project under the pointer instead of
            // whichever one happens to be underlined. The range markers sit
            // OUTSIDE the abbrev+icon pair that status-line-fast.cjs rewrites
            // (underline re-application, lifecycle repaint), leaving both of
            // its regexes looking at exactly the text they looked at before.
            if ((health.status === 'warning' || health.status === 'unhealthy') && health.reason) {
              return markClickable(buildProjectTag(project), `${agentPrefix}${displayAbbrev}${health.icon}(${health.reason})`);
            }
            return markClickable(buildProjectTag(project), `${agentPrefix}${displayAbbrev}${health.icon}`);
          })
          .join('');

        parts.push(`[${sessionStatuses}]`);

        // Read the STATUS field, never the rendered string. `sessionStatuses`
        // is display output containing tmux format sequences; substring-matching
        // it for a glyph coupled the overall line colour to the exact bytes of a
        // presentation choice.
        const hasUnhealthy = sessionEntries.some(([, h]) => h.status === 'unhealthy');
        const hasWarning = sessionEntries.some(([, h]) => h.status === 'warning');
        if (hasUnhealthy) overallColor = 'red';
        else if (hasWarning && overallColor === 'green') overallColor = 'yellow';
      }
    }

    // LSL (Live Session Logging) — compact per-pane health badge.
    // Hidden when healthy to keep the line tight; the per-project labels
    // (rendered above as Sessions Display) already show per-project status.
    // Session logging switched off for THIS pane's project (`projects: { <id>:
    // { lsl: off } }`): a grey dot, not the red "ETM missing" alarm.
    const paneProjectLsl = (() => {
      try {
        const paneDir = process.env.TMUX_PANE_PATH || process.env.TRANSCRIPT_SOURCE_PROJECT || process.cwd();
        const req = createRequire(import.meta.url);
        const id = req('../lib/teams/config.cjs').projectIdFor(paneDir);
        return req('../lib/features/resolve.cjs').isEnabledFor('lsl', id);
      } catch {
        return true; // a display surface fails open
      }
    })();
    const lslStatus = !f.lsl ? 'healthy' : (paneProjectLsl ? await this.getLSLHealthStatus() : 'project-off');
    if (lslStatus === 'project-off') {
      parts.push(`[LSL${STATE_DOTS.IDLE}]`);
    } else if (lslStatus === 'down') {
      parts.push(`[LSL${ALARM_DOTS.CRIT}]`);
      overallColor = 'red';
    } else if (lslStatus === 'stale') {
      parts.push(`[LSL${ALARM_DOTS.WARN}]`);
      if (overallColor === 'green') overallColor = 'yellow';
    } else if (lslStatus === 'starting') {
      // Visible, but not an alarm: the badge says "not logging yet", and
      // deliberately does NOT drag overallColor, because a session that is
      // three seconds old is not a degraded system.
      parts.push(`[LSL${STATE_DOTS.IDLE}]`);
    }

    // Constraint Monitor Status
    if (!f.constraints) {
      // no badge
    } else if (constraint.status === 'operational') {
      // Convert compliance to percentage (0-10 scale to 0-100%)
      const compliancePercent = constraint.compliance <= 10 ?
        Math.round(constraint.compliance * 10) :
        Math.round(constraint.compliance);
      const score = `${compliancePercent}%`;
      const violationsCount = constraint.violations || 0;

      // Build constraint section: shield + score + optional violations. The
      // violation count carries an amber severity dot rather than a 🟡 emoji —
      // see STATE_DOTS. Historical note, because it keeps getting rediscovered:
      // the spaces that used to bracket that indicator were anti-overlap
      // workarounds from when ⚠️ (U+26A0) had a cell-width mismatch between
      // tmux's wcwidth and xterm.js's rendered glyph, and the 1-cell drift
      // visually clobbered adjacent characters. No padding is needed now —
      // ● (U+25CF) is unambiguously one cell in both, so unlike every emoji it
      // replaces it needs no codepoint-widths override in ~/.tmux.conf at all.
      let constraintPart = `[🔒${score}`;
      if (violationsCount > 0) {
        constraintPart += `${STATE_DOTS.WARN}${violationsCount}`;
        overallColor = 'yellow';
      }
      constraintPart += `]`;
      parts.push(constraintPart);
    } else if (constraint.status === 'degraded') {
      parts.push(`[🔒 ${STATE_DOTS.WARN}]`);
      overallColor = 'yellow';
    } else {
      parts.push(`[🔒 ${STATE_DOTS.CRIT}]`);
      overallColor = 'red';
    }

    // Knowledge pipeline (observation/digest/insight freshness via coordinator).
    // Source: state.knowledge_pipeline at /health/state.
    //
    // ObservationWriter fires on prompt-set completion, not continuously.
     // Observation age drives a smooth fading gradient:
     //   < 15 min  → 📚✅  (healthy/fresh)
     //   15m – 1h  → 📚🟢  (recent, normal async gap)
     //   1h – 3h   → 📚🟠  (aging — long session or idle)
     //   3h – 6h   → 📚🟤  (stale — cooling down)
     //   6h – 24h  → 📚⚫  (dormant — user likely away)
     //   > 24h     → 📚💤  (sleeping)
     //
     // 🔴 is NEVER triggered by time alone. Reserved for confirmed pipeline
     // failure: obs_api unreachable while the user is actively typing.
     // This avoids false alarms during long continuous sessions where
     // prompt-sets complete infrequently.
     const obsAgeMs = knowledge.obsAgeMs;
     const obsIcon = (() => {
       if (obsAgeMs == null) return '❓';
       if (obsAgeMs < 15 * 60_000) return LIFECYCLE_ICONS.ACTIVE;
       if (obsAgeMs < 60 * 60_000) return LIFECYCLE_ICONS.ACTIVE;
       if (obsAgeMs < 3 * 60 * 60_000) return LIFECYCLE_ICONS.COOLING;
       if (obsAgeMs < 6 * 60 * 60_000) return LIFECYCLE_ICONS.FADING;
       if (obsAgeMs < 24 * 60 * 60_000) return LIFECYCLE_ICONS.INACTIVE;
       return LIFECYCLE_ICONS.SLEEPING;
     })();
     // Learning switched off for THIS pane's project (~/.coding/features.yaml
     // `projects: { <id>: { observations: off } }`): a grey dot, whatever the
     // pipeline is doing for other projects — nothing typed here is learned.
     const paneProjectLearning = (() => {
       try {
         const paneDir = process.env.TMUX_PANE_PATH || process.env.TRANSCRIPT_SOURCE_PROJECT || process.cwd();
         const req = createRequire(import.meta.url);
         const id = req('../lib/teams/config.cjs').projectIdFor(paneDir);
         return req('../lib/features/resolve.cjs').isEnabledFor('observations', id) || !f.observations;
       } catch {
         return true; // a display surface fails open
       }
     })();
     switch (!f.observations ? '__disabled__' : (paneProjectLearning ? knowledge.status : '__project_off__')) {
       case '__project_off__':
         parts.push(`[📚${STATE_DOTS.IDLE}]`);
         break;
       case '__disabled__':
         break;
       case 'healthy':
         parts.push(`[📚${STATE_DOTS.OK}]`);
         break;
       case 'stale':
       case 'stalled':
         // Pure fading — no red alarm. The pipeline isn't broken,
         // it just hasn't had a prompt-set complete recently.
         //
         // LIVENESS-SIGNAL FIX (2026-06-25): observations are WRITTEN only at
         // prompt-set boundaries (the next user prompt closes an exchange) —
         // never continuously (see note above line ~2024). So during a long
         // ACTIVE exchange (a /gsd run or any long turn where the agent works
         // but no new user prompt lands), zero observations are written for
         // hours even though the ETM is actively buffering and the pipeline is
         // healthy. Keying the badge purely on obsAge then false-alarms 🟠→🟤→⚫
         // ("dead") while work is in flight (root cause of the 8pm-orange /
         // overnight-black confusion). When the user/agent is actively working
         // (fresh ETM heartbeat), a high obsAge means "observation pending
         // until the exchange closes" — NOT a stale/dead pipeline — so render
         // healthy. Genuine in-session breakage still surfaces via the
         // 'unreachable' case below (red dot). Only fade when truly idle.
         parts.push(userActive ? `[📚${STATE_DOTS.OK}]` : `[📚${obsIcon}]`);
         break;
       case 'busy':
         // Consolidation is blocking obs_api's event loop. The pipeline is
         // working — in fact working hard — so this must not go red. It is
         // also transient (bounded by OBS_API_BUSY_GRACE_MS), hence its own
         // icon rather than borrowing ✅: the operator can see why the [📚]
         // detail view is briefly showing stale totals.
         parts.push('[📚⏳]');
         break;
       case 'disabled':
         parts.push('[📚🔇]');
         break;
       case 'unknown':
         parts.push('[📚❓]');
         break;
       case 'unreachable':
         // obs_api service itself is down — this IS broken.
         parts.push(`[📚${STATE_DOTS.CRIT}]`);
         if (overallColor === 'green') overallColor = 'red';
         break;
       default:
         // A status this switch does not know is NOT evidence of failure, and
         // must not be drawn as one. The status line is a DISPLAY surface, so
         // it fails open (CLAUDE.md): show "I don't know", not "it's broken".
         // Folding the unknown into `unreachable` meant any new status the
         // coordinator learns to emit would light a red alarm here until this
         // file caught up — a false failure caused purely by version skew.
         parts.push('[📚❓]');
         break;
     }

    // Network badge: [N:CN P:ON] / [N:OPEN P:AUTO] / [N:?? P:OFF] …
    //
    // ONE bracket for the pair, not two. They answer halves of a single
    // question — where this machine is, and how it is getting out — and they
    // are read together every time; two brackets spent four cells on saying
    // twice what one delimiter says once. Both are ASCII-only, to avoid the
    // emoji-width fights this line has lost before.
    //
    //   N:  CN / VPN / OPEN / ??      where we are
    //   P:  ON / AUTO / OFF           how we get out
    //
    // Since the 2026-07-25 always-on redesign the proxydetox daemon on :3128
    // stays loaded regardless of the `px` toggle (sessions are pinned to it;
    // --direct-fallback makes it adaptive), so daemon-up alone would render a
    // near-constant ON. Three states keep the P half informative:
    //   ON   — daemon up+functional AND user toggled px on (env vars exported)
    //   AUTO — daemon up+functional, px toggle off (adaptive/direct-fallback;
    //          pinned sessions still routed — today's normal off-CN state)
    //   OFF  — daemon down or not functional (the only genuinely broken state)
    // Labels and the warn rule: lib/network/location-probe.mjs networkBadge(),
    // shared with glass's status line. On OPEN the P half is greyed out: traffic
    // leaves directly there, so it shows the daemon's state without mattering.
    if (f.health) {
      const badge = networkBadge(network);
      parts.push(networkBadgeTmux(badge));
      // On CN/VPN without a working local proxy — external APIs unreachable
      if (badge.warn && overallColor === 'green') overallColor = 'yellow';
    }

    // Prompt classifier: how many turns it has moved to a cheaper band since
    // the proxy started. Absent entirely when the classifier is off, so this
    // costs nothing on a machine that does not use it.
    //
    // `D` for downgrades. NOT `L` for "local": the two are different sets, and
    // labelling this one `L` would state something false. Off VPN with the
    // laptop target switched off — the current default — a downgraded turn goes
    // to gh-copilot/claude-haiku-4.5, a cheaper METERED model, and nothing runs
    // locally at all. In the other direction, the background services that do
    // reach qwen-local (observation-writer, health-coordinator) were never
    // classified — their band is fixed in config — so they are absent from this
    // count entirely. "How much ran on our own hardware" is a real and
    // different question, and it has its own counter and its own badge — [L:],
    // added below off the provider that actually answered.
    //
    // Not `C` either — the project-letter badge already opens `[C` on this
    // machine, and two badges that start the same way are two badges nobody
    // reads. ASCII for the same reason [N:] and [P:] are: the arrow that would
    // read better here is ambiguous-width and this line has lost a fight with
    // wcwidth before.
    //
    // Never colours the line. A classifier that has downgraded nothing is not a
    // fault — it may simply have seen no eligible traffic — and a badge that
    // could turn the line yellow on an absence would cry wolf every quiet hour.
    //
    // Hidden at zero, like [L:] below and for the same reason: on a machine
    // whose eligible traffic is rare, [D:0] is a line of noise on every render.
    // Be clear about what that trades. getClassifierStatus() already returns
    // null for "no data", so [D:0] was a genuine MEASUREMENT of zero, and
    // hiding it collapses "the classifier is alive and has downgraded nothing"
    // into the same absence as "no classifier". Acceptable only because
    // liveness is already carried next door: [🧠] is the proxy's semantic
    // readiness, and a dead classifier shows up there.
    if (f['llm-proxy']) {
      const cls = await this.getClassifierStatus();
      if (cls && cls.downgraded > 0) parts.push(`[D:${cls.downgraded}]`);
    }

    // Local execution: how many completions since the proxy started were served
    // by hardware we run ourselves — qwen-laptop (this Mac, under llama.cpp) or
    // qwen-local (the on-prem cluster). Both are unmetered and neither sends the
    // prompt off our network, which is the property being counted; that one is
    // this machine and the other a rack on the corporate LAN is not the
    // distinction [L:] is drawing.
    //
    // This is the counter [D:] deliberately is not. It is read off the provider
    // that ANSWERED, so an offload that timed out at 20s and fell back to
    // gh-copilot does not appear here — the work ran on a paid account, whatever
    // the route intended.
    //
    // Hidden at zero rather than shown as [L:0]. Off VPN with the laptop target
    // off — the default — zero is the correct and permanent answer, and a badge
    // that is always [L:0] is a line of noise on every render. When it is
    // non-zero it is telling you something happened.
    //
    // Never colours the line, for the same reason [D:] does not: no local
    // execution is not a fault. It usually means no eligible traffic.
    if (f['llm-proxy']) {
      const ex = await this.getExecutionStatus();
      if (ex && ex.local > 0) parts.push(`[L:${ex.local}]`);
    }

    // Learning repos with local commits nobody has pushed yet (T4, D3: the
    // push is always the user's call — `coding sync --push`). n = number of
    // checkouts ahead of their remote, read from the sync cache the
    // coordinator refreshes every 30 min; never runs git here. Hidden at zero
    // like [D:]/[L:], and never colours the line: unpushed is a reminder, not
    // a fault.
    if (f.lsl) {
      const ahead = CombinedStatusLine._learningReposAhead();
      if (ahead > 0) parts.push(`[P:${ahead}]`);
    }

    // Phase 34 (D-12): proxy semantic readiness drives [🧠] badge.
    // Source: state.proxy at /health/state (set by pollProxySemantic +
    // evaluateAutoHealFSM in health-coordinator.js).
    //
    // COLLISION NOTE (PATTERNS.md anomaly #1): the UKB workflow indicator
    // below ALSO opens with `[🧠`. We coexist by suffix shape — proxy
    // emits a single status emoji ([🧠✅] / [🧠🟡] / [🧠🚫] / [🧠🔇] /
    // [🧠❓] / [🧠❌]); UKB emits an N+icon counter form ([🧠1⏳2🟡]).
    // Visually distinguishable.
    //
    // Gated rather than left to `proxy?.status` being undefined: the default
    // arm of this switch renders [🧠❌] and paints the line red, so a switched-off
    // proxy would have reported a permanent outage of a service that is not
    // supposed to be running.
    switch (f['llm-proxy'] ? proxy?.status : '__disabled__') {
      case '__disabled__':
        break;
      case 'healthy':
        parts.push(`[🧠${STATE_DOTS.OK}]`);
        break;
      case 'partial':
        // 3b: cheap haiku probe OK, configured semantic pipeline failing
        // (typically observation-writer's claude-code/sonnet hitting an
        // Anthropic 429 with no in-bucket fallback). Always rendered amber
        // — this is real silent breakage, not a probe-window artifact, so
        // idle suppression doesn't apply. Uses 🟡 (not ⚠️) to avoid the
        // tmux/terminal cell-width mismatch on U+26A0+VS16 documented at
        // lines 60-61 / 1912 of this file, which leaks trailing chars
        // past the visible-drift threshold.
        parts.push(`[🧠${STATE_DOTS.WARN}]`);
        if (overallColor === 'green') overallColor = 'yellow';
        break;
      case 'degraded':
        // Idle suppression: a degraded proxy semantic-probe during idle is
        // typically the probe-window missing rather than a real outage.
        if (!userActive) {
          parts.push(`[🧠${STATE_DOTS.IDLE}]`);
        } else {
          parts.push(`[🧠${STATE_DOTS.WARN}]`);
          if (overallColor === 'green') overallColor = 'yellow';
        }
        break;
      case 'cooling':
        // The auto-heal cooldown state is transient; during idle it's not
        // a user-actionable problem — show idle instead of red.
        if (!userActive) {
          parts.push(`[🧠${STATE_DOTS.IDLE}]`);
        } else {
          parts.push('[🧠🚫]');
          overallColor = 'red';
        }
        break;
      case 'disabled':
        parts.push('[🧠🔇]');
        break;
      case 'unknown':
        parts.push('[🧠❓]');
        break;
      case 'unreachable':
      default:
        parts.push(`[🧠${STATE_DOTS.CRIT}]`);
        if (overallColor === 'green') overallColor = 'yellow';
        break;
    }

    // UKB (Update Knowledge Base) Process Status - shows 13-agent workflow activity
    if (f.knowledge && ukbStatus && ukbStatus.total > 0) {
      // Active workflows running
      let ukbPart = `[🧠`;
      if (ukbStatus.running > 0) {
        ukbPart += `${ukbStatus.running}⏳`;
      }
      if (ukbStatus.stale > 0) {
        ukbPart += `${ukbStatus.stale}${ALARM_DOTS.WARN}`;
        if (overallColor === 'green') overallColor = 'yellow';
      }
      if (ukbStatus.frozen > 0) {
        ukbPart += `${ukbStatus.frozen}${ALARM_DOTS.CRIT}`;
        overallColor = 'red';
      }
      ukbPart += ']';
      parts.push(markClickable('ukb', ukbPart));
    }
    // Don't show anything when no UKB processes are running (cleaner status line)

    // Context-window gauge for whichever agent owns this pane.
    //
    // Placed here, late in `parts`, deliberately: truncateFromLeftToCells()
    // drops content from the LEFT, so a narrow pane sheds the leading badges
    // first and the gauge survives alongside the clock and the log tranche.
    //
    // Absent when the agent's context store cannot be read AT ALL — a gauge
    // showing 0% and a gauge that cannot see its source must not look the same.
    //
    // "Cannot be read" means no reader for this agent (hasContextReader), not
    // "the reader found nothing this tick". A supported agent that has not
    // reported yet renders the zero position instead: on a fresh session the
    // bridge file does not exist until the agent first draws its own status
    // line, and omitting the segment for that window left a black hole in the
    // bar that read as a fault rather than as a new session. See GAUGE_ZERO.
    try {
      const paneAgent = process.env.CODING_AGENT;
      if (paneAgent) {
        const projectPath = process.env.TRANSCRIPT_SOURCE_PROJECT
          || process.env.TMUX_PANE_PATH
          || process.cwd();
        // Claude's bridge file is keyed on Claude Code's own session id, which
        // only the transcript path reveals — see sessionIdFromTranscriptPath.
        let sessionId = null;
        if (paneAgent === 'claude') {
          // This tmux session's OWN Claude session id, as Claude Code reported
          // it to scripts/claude-statusline.cjs. Authoritative and per session,
          // so it is tried first; the coordinator lookup below is a
          // project-level guess that names the wrong session whenever a project
          // has had more than one (the case that rendered a fresh session at the
          // previous one's 66%). It stays as the fallback for panes with no
          // record: an unwrapped `claude`, or a tick before the first render.
          sessionId = contextGauge.claudeSessionForTmuxSession(
            process.env.TMUX_SESSION_NAME
          );
        }
        if (paneAgent === 'claude' && !sessionId) {
          const coordResult = await this.getCoordinatorState();
          if (coordResult.ok) {
            const myProject = basename(projectPath);
            const myPane = process.env.TMUX_PANE || null;
            const entries = Object.values(coordResult.state.lsl || {})
              .filter(e => e && e.projectName === myProject && e.transcriptPath);
            // Freshest among the pane-pinned, for the same reason as
            // getLSLHealthStatus(): relaunching in a pane leaves a 'stopped'
            // ETM carrying that same TMUX_PANE for EVICT_AFTER_STOPPED_MS
            // (5 min) beside the live one. `.find()` is insertion-ordered and
            // returns the corpse, and `pinned` outranks the freshest sort
            // below — so the gauge would read the PREVIOUS session's
            // transcript. That is precisely the wrong-session render this
            // block's own comment describes.
            const pinned = myPane
              ? entries
                .filter(e => e.tmuxPane === myPane)
                .sort((a, b) => (b.lastBeat || 0) - (a.lastBeat || 0))[0]
              : null;
            const chosen = pinned
              || entries.sort((a, b) => (b.lastBeat || 0) - (a.lastBeat || 0))[0];
            sessionId = contextGauge.sessionIdFromTranscriptPath(chosen?.transcriptPath);
          }
        }
        const usage = contextGauge.readContextUsage({
          agent: paneAgent, projectPath, sessionId,
          // Dates this pane's launch, so opencode never reports the context of
          // the session that was running here BEFORE the last restart.
          tmuxSession: process.env.TMUX_SESSION_NAME,
        });
        if (usage) parts.push(markClickable('ctx', contextGauge.renderGauge(usage.usedPct)));
        else if (contextGauge.hasContextReader(paneAgent)) parts.push(markClickable('ctx', contextGauge.GAUGE_ZERO));
      }
    } catch {
      // A status line must never fail because a context store was unreadable.
    }

    // Add live log target with optional redirect indicator
    if (liveLogTarget && liveLogTarget !== '----') {
      let compactTarget = liveLogTarget
        .replace('-session', '')
        .replace('(ended)', '')
        .trim();

      // Include redirect target inside the log block if active
      let redirectSuffix = '';
      if (redirectStatus && redirectStatus.active) {
        const target = redirectStatus.target
          .replace('coding', 'cod')
          .replace('nano-degree', 'nano');
        redirectSuffix = `→${target}`;
      }

      parts.push(`[📋${compactTarget}${redirectSuffix}]`);
    } else if (redirectStatus && redirectStatus.active) {
      // Show redirect even without live log
      const target = redirectStatus.target
        .replace('coding', 'cod')
        .replace('nano-degree', 'nano');
      parts.push(`[→${target}]`);
    }
    
    // A newer release (P5): written by the coordinator's release check, read
    // here from ~/.coding/release-check.json only — the status line never
    // touches the network. Click -> `coding update` in a popup.
    const release = readReleaseState();
    if (release?.available && release.enabled !== false) {
      parts.push(`[⬆ ${release.available}]`);
    }

    // Append current time (HH:MM) so tmux doesn't need a separate %H:%M token
    // which would misalign due to emoji width miscalculation
    const now = new Date();
    const timeStr = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
    parts.push(timeStr);

    // Mouse targets are applied here, once, rather than at ~30 push sites: the
    // rule table in clickable.cjs keys off each field's leading badge glyph,
    // and parts that already carry a range (the per-project bubbles) pass
    // through untouched. Range markers are zero-width to visibleCellWidth(),
    // so padStatusLine below measures exactly what it measured before.
    const joined = parts.map(decorateClickable).join(' ');
    const statusText = padStatusLine(joined);

    // Since Claude Code doesn't support tooltips/clicks natively,
    // we'll provide the text and have users run ./bin/status for details
    return {
      text: statusText,
      color: overallColor,
      helpCommand: './bin/status'
    };
  }

  /**
   * Extract agent type from health details string
   * Details format: "opencode (capture 5min)" or "mastra running (no capture)" etc.
   */
  extractAgentType(details) {
    if (!details) return null;
    const detailsLower = details.toLowerCase();
    // Order matters: 'pi' is a two-letter substring and would match inside other words,
    // so the longer, more specific ids are tested first and 'pi' is the last resort.
    for (const agentType of ['opencode', 'copilot', 'pi']) {
      if (detailsLower.startsWith(agentType) || detailsLower.includes(agentType)) {
        return agentType;
      }
    }
    return null;
  }

  /**
   * Generate smart abbreviations for project names (shared with health monitor)
   */
  getProjectAbbreviation(projectName) {
    // Handle common patterns and generate readable abbreviations
    const name = projectName.toLowerCase();
    
    // Known project mappings
    const knownMappings = {
      'coding': 'C',
      'curriculum-alignment': 'CA',
      'nano-degree': 'ND',
      'curriculum': 'CU',
      'alignment': 'AL',
      'nano': 'N',
      'ui-template': 'UT',
      'balance': 'BL'
    };
    
    // Check for exact match first
    if (knownMappings[name]) {
      return knownMappings[name];
    }
    
    // Smart abbreviation generation
    if (name.includes('-')) {
      // Multi-word projects: take first letter of each word
      const parts = name.split('-');
      return parts.map(part => part.charAt(0).toUpperCase()).join('');
    } else if (name.includes('_')) {
      // Underscore separated: take first letter of each word  
      const parts = name.split('_');
      return parts.map(part => part.charAt(0).toUpperCase()).join('');
    } else if (name.length <= 3) {
      // Short names: just uppercase
      return name.toUpperCase();
    } else {
      // Long single words: take first 2-3 characters intelligently
      if (name.length <= 6) {
        return name.substring(0, 2).toUpperCase();
      } else {
        // For longer words, try to find vowels/consonants pattern
        const consonants = name.match(/[bcdfghjklmnpqrstvwxyz]/g) || [];
        if (consonants.length >= 2) {
          return consonants.slice(0, 2).join('').toUpperCase();
        } else {
          return name.substring(0, 3).toUpperCase();
        }
      }
    }
  }

  /**
   * Reverse mapping from abbreviation back to project name
   * Used for validating sessions against running monitors
   */
  getProjectNameFromAbbrev(abbrev) {
    // Reverse mapping of known abbreviations
    const reverseMapping = {
      'C': 'coding',
      'CA': 'curriculum-alignment',
      'ND': 'nano-degree',
      'CU': 'curriculum',
      'AL': 'alignment',
      'N': 'nano',
      'UT': 'ui-template',
      'BL': 'balance'
    };

    const upperAbbrev = abbrev.toUpperCase();
    return reverseMapping[upperAbbrev] || abbrev.toLowerCase();
  }

  /**
   * Synchronous check for running transcript monitors
   * Used for auto-correction when status file is stale
   */
  getRunningTranscriptMonitorsSync() {
    const runningProjects = new Set();

    try {
      // Use pgrep to find running enhanced-transcript-monitor processes
      // NOTE: On macOS, -lf shows full command; -af only shows PIDs (different from Linux)
      const psOutput = execSync('pgrep -lf "enhanced-transcript-monitor.js" 2>/dev/null || true', {
        encoding: 'utf8',
        timeout: 5000
      });

      if (psOutput && psOutput.trim()) {
        for (const line of psOutput.trim().split('\n')) {
          // Extract the LAST path argument (basename) as the project name
          // This handles nested projects like /Agentic/_work/pofo → pofo
          const argMatch = line.match(/enhanced-transcript-monitor\.js\s+(\S+)/);
          if (argMatch) {
            const projectName = basename(argMatch[1]);
            if (projectName && projectName !== 'enhanced-transcript-monitor.js') {
              runningProjects.add(projectName);
              continue;
            }
          }

          // Fallback patterns for edge cases
          const fallbackPatterns = [
            /\/Agentic\/(?:[^/\s]+\/)*([^\s/]+)\s*$/,
            /PROJECT_PATH=\S*\/([^\s/]+)\s*$/
          ];

          for (const pattern of fallbackPatterns) {
            const match = line.match(pattern);
            if (match) {
              runningProjects.add(match[1]);
              break;
            }
          }
        }
      }

      // Fallback: Check health files if pgrep found nothing
      // Health files updated in last 30 seconds indicate running monitor
      if (runningProjects.size === 0) {
        const healthDir = join(rootDir, '.health');
        if (existsSync(healthDir)) {
          const healthFiles = fs.readdirSync(healthDir)
            .filter(f => f.endsWith('-transcript-monitor-health.json'));

          for (const file of healthFiles) {
            const filePath = join(healthDir, file);
            const fileStats = fs.statSync(filePath);
            const fileAge = Date.now() - fileStats.mtime.getTime();

            // If health file updated in last 30 seconds, monitor is running
            if (fileAge < 30000) {
              const projectName = file.replace('-transcript-monitor-health.json', '');
              runningProjects.add(projectName);
            }
          }
        }
      }

    } catch (error) {
      if (process.env.DEBUG_STATUS) {
        console.error(`DEBUG: getRunningTranscriptMonitorsSync error: ${error.message}`);
      }
    }

    return runningProjects;
  }

  buildCombinedTooltip(constraint, semantic, knowledge) {
    const lines = ['⚙️ System Status Dashboard'];
    lines.push('━'.repeat(30));

    // Constraint Monitor Section
    lines.push('🔒  CONSTRAINT MONITOR');
    if (constraint.status === 'operational') {
      lines.push(`   ✅ Status: Operational`);
      lines.push(`   📊 Compliance: ${constraint.compliance}/10.0`);
      if (constraint.violations === 0) {
        lines.push(`   🟢 Violations: None active`);
      } else {
        lines.push(`   ⚠️  Violations: ${constraint.violations} active`);
      }
    } else if (constraint.status === 'degraded') {
      lines.push(`   ⚠️  Status: Degraded`);
      lines.push(`   📊 Compliance: Checking...`);
    } else {
      lines.push(`   ❌ Status: Offline`);
      lines.push(`   📊 Compliance: N/A`);
    }

    lines.push('');

    // Semantic Analysis Section
    lines.push('🧠 SEMANTIC ANALYSIS');
    if (semantic.status === 'operational') {
      lines.push(`   ✅ Status: Operational`);
      lines.push(`   🔍 Analysis: Ready`);
      lines.push(`   📈 Insights: Available`);
    } else if (semantic.status === 'degraded') {
      lines.push(`   ⚠️  Status: Degraded`);
      lines.push(`   🔍 Analysis: Limited`);
    } else {
      lines.push(`   ❌ Status: Offline`);
      lines.push(`   🔍 Analysis: Unavailable`);
    }

    lines.push('');

    // Knowledge Pipeline Section (observations / digests / insights)
    lines.push('📚 KNOWLEDGE PIPELINE');
    const fmtAge = (ms) => {
      if (ms == null) return 'never';
      const sec = Math.round(ms / 1000);
      if (sec < 60) return `${sec}s ago`;
      const min = Math.round(sec / 60);
      if (min < 60) return `${min}m ago`;
      const hr = Math.round(min / 60);
      if (hr < 48) return `${hr}h ago`;
      return `${Math.round(hr / 24)}d ago`;
    };
    const verdictIcon = ({
      healthy: '✅',
      busy: '⏳',
      stale: '⚠️',
      stalled: '🔴',
      unreachable: '❌',
      disabled: '🔇',
      unknown: '❓'
    })[knowledge.status] || '❌';
    lines.push(`   ${verdictIcon} Status: ${knowledge.status || 'unknown'}`);
    if (knowledge.totals) {
      lines.push(`   📦 Totals: obs=${knowledge.totals.observations} digests=${knowledge.totals.digests} insights=${knowledge.totals.insights}`);
      if (knowledge.totals.undigested != null) {
        lines.push(`   ⏸  Undigested: ${knowledge.totals.undigested} (past=${knowledge.totals.pendingPast}, today=${knowledge.totals.pendingToday})`);
      }
    }
    if (knowledge.obsAgeMs != null) {
      lines.push(`   📝 Last observation: ${fmtAge(knowledge.obsAgeMs)}`);
    }
    if (knowledge.digAgeMs != null) {
      lines.push(`   🧮 Last digest: ${fmtAge(knowledge.digAgeMs)}`);
    }
    if (knowledge.insAgeMs != null) {
      lines.push(`   💡 Last insight: ${fmtAge(knowledge.insAgeMs)}`);
    }
    if (knowledge.inflight) {
      lines.push(`   🔄 In-flight consolidation: ${JSON.stringify(knowledge.inflight)}`);
    }
    if (knowledge.reason) {
      lines.push(`   ℹ  ${knowledge.reason}`);
    }

    lines.push('');
    lines.push('━'.repeat(30));
    lines.push('🖱️  Click to open constraint dashboard');
    lines.push('🔄 Updates every 5 seconds');

    return lines.join('\n');
  }

  // REMOVED: Duplicate buggy ensureTranscriptMonitorRunning() method
  // The correct version is at line 962 which properly passes project path
  // This duplicate was spawning monitors WITHOUT project path arguments,
  // causing orphaned processes to create files in wrong directories

  getErrorStatus(error) {
    return {
      text: `${ALARM_DOTS.CRIT} SYS:ERR`,
      color: 'red',
      tooltip: `System error: ${error.message || 'Unknown error'}`,
      onClick: 'open-dashboard'
    };
  }
}

// Main execution
async function main() {
  try {
    // The whole feature, off. Emit nothing and exit 0 — tmux renders an empty
    // status-right, and `#(... || echo '[Status Offline]')` must NOT fire,
    // because the line is absent by request, not broken.
    //
    // This is checked before the cache read on purpose. A line rendered while
    // the feature was on is still sitting in .logs under a DIFFERENT key (the
    // fingerprint is part of the filename), and the borrow path in
    // status-line-fast.cjs would happily adopt it otherwise.
    if (!featureGate.statuslineEnabled()) {
      process.stdout.write('', () => process.exit(0));
      return;
    }

    // FAST PATH: If a recent cached render exists, output it immediately.
    // The full generateStatus() does heavy imports, PSM init, ensure* checks, and
    // API calls which can take >4s under load (especially with many Node processes).
    // The statusline-health-monitor daemon keeps the underlying data fresh every 15s,
    // so a 30s cache is safe. This ensures tmux always gets output within milliseconds.
    // TMUX_PANE_PATH or TRANSCRIPT_SOURCE_PROJECT identifies which project
    // this status render is for; cache is keyed per-project.
    // Cache key (project + agent + pane width) comes from the shared builder so
    // this writer and status-line-fast.cjs's reader cannot drift apart — see
    // lib/statusline/pane-cache-key.cjs for why each component is in the key.
    const { paneWidth, suffix: cacheSuffix } = paneCacheKey.paneIdentity();
    const cacheFile = join(rootDir, '.logs', `combined-status-line-cache${cacheSuffix}.txt`);
    try {
      if (existsSync(cacheFile)) {
        const stat = fs.statSync(cacheFile);
        const ageMs = Date.now() - stat.mtimeMs;
        if (ageMs < 30000) {
          // CRITICAL: do NOT .trim() — the producer pads to a fixed visual
          // cell count and ends with a non-ASCII NBSP terminator (so tmux's
          // `#(...)` substitution can't strip the trailing pad). Trimming
          // here strips the NBSP and the padding, dropping the line below
          // tmux's status-right-length and re-introducing the cell-drift
          // residue (the "07:407" / "12:411" leftover-digit bug). Strip the
          // line terminator only — same as combined-status-line-wrapper.js.
          const cached = readFileSync(cacheFile, 'utf8').replace(/\r?\n$/, '');
          if (cached.trimEnd()) {
            process.stdout.write(cached + '\n', () => process.exit(0));
            return;
          }
        }
      }
    } catch {
      // Cache read failed — fall through to full generation
    }

    const statusLine = new CombinedStatusLine();

    const timeout = setTimeout(() => {
      // Foolproof debug: append a JSON record of WHY the timeout fired so
      // we can see which sub-step blocked. Without this, the user sees
      // "SYS:TIMEOUT" and has no log to trace the root cause from.
      try {
        const entry = {
          ts: new Date().toISOString(),
          kind: 'csl-timeout',
          elapsedMs: 8000,
          lastStartedStep: statusLine._lastStartedStep || null,
          steps: statusLine._stepTimings || [],
          paneWidth,
          transcriptSourceProject: process.env.TRANSCRIPT_SOURCE_PROJECT || null,
          codingRepo: process.env.CODING_REPO || rootDir,
        };
        const logPath = join(rootDir, '.logs', 'csl-failures.jsonl');
        // Use appendFileSync to ensure the record lands even if the
        // process is about to exit(1). `fs` is the ESM default-import
        // namespace at the top of this file.
        fs.appendFileSync(logPath, JSON.stringify(entry) + '\n');
      } catch { /* logging must never throw */ }
      console.error('⚠️ SYS:TIMEOUT - Status line generation took >8s');
      // Pad short marker output so it overwrites the previous render's cells.
      const timeoutText = leftPadToStableCellWidth(`${ALARM_DOTS.CRIT} SYS:TIMEOUT`, paneWidth);
      process.stdout.write(timeoutText + '\n', () => process.exit(1));
    }, 8000);

    const status = await statusLine.generateStatus();

    clearTimeout(timeout);

    // Pad to a stable cell count so tmux repaints the full status-right area
    // every render — see leftPadToStableCellWidth() commentary at top of file.
    // Caching the padded form means readers (status-line-fast.cjs,
    // combined-status-line-wrapper.js) emit padded output too, with no
    // re-padding logic required on their side.
    const paddedText = leftPadToStableCellWidth(status.text, paneWidth);

    // Write cache for fast-path on subsequent invocations (keyed per-project)
    try { writeFileSync(cacheFile, paddedText, 'utf8'); } catch { /* best effort */ }

    // Claude Code status line expects plain text output
    // Rich features like tooltips may need different configuration
    // Use explicit stdout.write with callback to ensure complete flush before exit
    process.stdout.write(paddedText + '\n', () => {
      process.exit(0);
    });
  } catch (error) {
    // CRITICAL: Log actual error to stderr so we can debug, not silent failure!
    console.error(`⚠️ FATAL ERROR in status line generation: ${error.message}`);
    console.error(error.stack);
    // Pad the catch-all marker for the same reason as the success path.
    const errPaneWidth = process.env.TMUX_PANE_WIDTH || '';
    const errText = leftPadToStableCellWidth(`${ALARM_DOTS.CRIT} SYS:ERR`, errPaneWidth);
    process.stdout.write(errText + '\n', () => process.exit(1));
  }
}

// Handle graceful shutdown
process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));

// Run main function
main();