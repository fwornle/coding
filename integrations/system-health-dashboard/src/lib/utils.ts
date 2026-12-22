import { clsx, type ClassValue } from "clsx"
import { twMerge } from "tailwind-merge"

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs))
}

/**
 * Clock time of a `token_usage` timestamp in the VIEWER's timezone.
 *
 * The rows arrive as ISO-8601 UTC (`2026-08-30T13:09:51.725Z`), so slicing the
 * string out of them renders UTC and reads two hours slow in CEST. Parse, then
 * format — `hour12: false` because these tables are monospaced and a 12-hour
 * clock with an am/pm suffix would break the column.
 *
 * A timestamp from an earlier (or later) local day gets its date in front
 * (`Dec 20 23:14:05`), so a bare clock time never passes for today's.
 * `date: true` puts it in front of today's too: the routing tables date every
 * row (their column is as wide as the dated rows anyway) and mark each day
 * with a divider (dayLabel).
 *
 * Falls back to the raw substring if the value will not parse, so an unexpected
 * shape degrades to the old behaviour rather than rendering `Invalid Date`.
 */
export function localClock(ts: string, opts: { seconds?: boolean; now?: Date; date?: boolean } = {}): string {
  const d = new Date(ts)
  if (Number.isNaN(d.getTime())) return ts.slice(11, opts.seconds === false ? 16 : 19)
  const clock = d.toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    ...(opts.seconds === false ? {} : { second: '2-digit' }),
    hour12: false,
  })
  if (!opts.date && d.toDateString() === (opts.now ?? new Date()).toDateString()) return clock
  const day = d.toLocaleDateString([], { day: 'numeric', month: 'short' })
  return `${day} ${clock}`
}

/** Full local date and time of a timestamp, for a hover title. */
export function localStamp(ts: string): string {
  const d = new Date(ts)
  if (Number.isNaN(d.getTime())) return ts
  return d.toLocaleString([], {
    weekday: 'short', year: 'numeric', month: 'short', day: 'numeric',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  })
}

/** The local calendar day of a timestamp ('' when it will not parse): what day dividers compare. */
export function localDay(ts: string): string {
  const d = new Date(ts)
  return Number.isNaN(d.getTime()) ? '' : d.toDateString()
}

/**
 * A day divider's label in the viewer's timezone: `Today · Dec 22`,
 * `Yesterday · Dec 21`, otherwise the weekday (`Sat · Dec 20`).
 */
export function dayLabel(ts: string, now: Date = new Date()): string {
  const d = new Date(ts)
  if (Number.isNaN(d.getTime())) return ts
  const date = d.toLocaleDateString([], { month: 'short', day: 'numeric' })
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1)
  const name = d.toDateString() === now.toDateString() ? 'Today'
    : d.toDateString() === yesterday.toDateString() ? 'Yesterday'
      : d.toLocaleDateString([], { weekday: 'short' })
  return `${name} · ${date}`
}
