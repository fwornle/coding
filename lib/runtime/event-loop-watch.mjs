// lib/runtime/event-loop-watch.mjs — name what blocked a Node service's event loop.
//
// obs-api is one thread. When something on it runs synchronously for seconds (a
// whole-graph export, a big JSON parse, an embedding batch), every request waits:
// /health times out, the dashboard's proxy answers 502, a page load takes 45 s. The
// process looks healthy before and after, so the stall leaves no trace unless
// something is watching while it happens.
//
// This watches with a fixed-interval tick: a tick that arrives late by more than
// `thresholdMs` means the loop was blocked for about that long. At that moment it
// records what could have been responsible:
//   - HTTP requests in flight, or finished during the stall (track() middleware)
//   - named background jobs running, or finished during the stall (activity())
// A synchronous culprit has usually finished by the time the late tick runs, so
// "finished during the stall" is the part that names it; work that was merely
// waiting on I/O appears too, with its age, and the longest-running item is the
// first suspect rather than a verdict.
//
// It also keeps node's event-loop delay histogram for /health: p50/p99/max over
// the current window, and the recent stalls.
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';

const MS = 1e6; // histogram values are nanoseconds

/**
 * @param {object} [opts]
 * @param {number} [opts.thresholdMs=1000] a tick this late is a stall
 * @param {number} [opts.tickMs=250] sampling interval
 * @param {number} [opts.keep=50] stalls kept for stats()
 * @param {(line: string) => void} [opts.log] one line per stall
 * @param {() => number} [opts.now] clock in ms (tests)
 * @param {boolean} [opts.timer=true] start the sampling interval (tests drive check())
 */
export function createEventLoopWatch({
  thresholdMs = 1000,
  tickMs = 250,
  keep = 50,
  log = () => {},
  now = () => performance.now(),
  timer = true,
} = {}) {
  /** label → {label, kind, start, end} — open items, plus recently closed ones */
  const items = new Set();
  const stalls = [];
  let lastTick = now();
  let interval = null;
  let histogram = null;
  const startedAt = Date.now();

  function open(kind, label) {
    const item = { kind, label, start: now(), end: null };
    items.add(item);
    return item;
  }
  function close(item) {
    item.end = now();
  }
  // Closed items only matter for the stall that is detected next; drop them
  // once they are older than any stall could still be reaching back to.
  function sweep(t) {
    for (const it of items) if (it.end !== null && t - it.end > thresholdMs + tickMs) items.delete(it);
  }

  /** Check for a stall now; returns the stall record or null. Called by the timer. */
  function check() {
    const t = now();
    const late = t - lastTick - tickMs;
    const since = lastTick;
    lastTick = t;
    let stall = null;
    if (late >= thresholdMs) {
      const suspects = [...items]
        .filter((it) => it.start <= t && (it.end === null || it.end >= since))
        .map((it) => ({
          kind: it.kind,
          label: it.label,
          ageMs: Math.round((it.end ?? t) - it.start),
          state: it.end === null ? 'running' : 'finished during the stall',
        }))
        .sort((a, b) => b.ageMs - a.ageMs);
      stall = { at: new Date().toISOString(), blockedMs: Math.round(late), suspects };
      stalls.push(stall);
      if (stalls.length > keep) stalls.shift();
      const named = suspects.length
        ? suspects.slice(0, 6).map((s) => `${s.kind} ${s.label} (${s.ageMs}ms, ${s.state})`).join('; ')
        : 'nothing tracked was active — an untracked timer or callback';
      log(`event loop blocked ${stall.blockedMs}ms — ${named}`);
    }
    sweep(t);
    return stall;
  }

  return {
    start() {
      if (interval || !timer) return this;
      histogram = monitorEventLoopDelay({ resolution: 20 });
      histogram.enable();
      lastTick = now();
      interval = setInterval(check, tickMs);
      interval.unref?.();
      return this;
    },
    stop() {
      if (interval) clearInterval(interval);
      interval = null;
      histogram?.disable();
    },
    check,

    /** Express middleware: every request is an item until its response closes. */
    track() {
      return (req, res, next) => {
        const item = open('request', `${req.method} ${String(req.originalUrl || req.url).split('?')[0]}`);
        res.once('close', () => close(item));
        next();
      };
    },

    /**
     * Run `fn` as a named background job: it is an item while it runs. Works for
     * sync and async functions; returns what fn returns.
     */
    activity(label, fn) {
      const item = open('job', label);
      let result;
      try {
        result = fn();
      } catch (err) {
        close(item);
        throw err;
      }
      if (result && typeof result.then === 'function') {
        return result.finally(() => close(item));
      }
      close(item);
      return result;
    },

    /** For /health: delay percentiles since startedAt, and the recent stalls. */
    stats() {
      const h = histogram;
      const ms = (v) => (h && Number.isFinite(v) ? Math.round((v / MS) * 10) / 10 : null);
      const hourAgo = Date.now() - 3600_000;
      return {
        since: new Date(startedAt).toISOString(),
        thresholdMs,
        delayMs: h ? { p50: ms(h.percentile(50)), p99: ms(h.percentile(99)), max: ms(h.max) } : null,
        stallsLastHour: stalls.filter((s) => Date.parse(s.at) >= hourAgo).length,
        recentStalls: stalls.slice(-5).reverse(),
      };
    },
  };
}
