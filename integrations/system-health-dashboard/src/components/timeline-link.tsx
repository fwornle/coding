import type { MouseEvent } from 'react'
import { ExternalLink, GalleryHorizontalEnd } from 'lucide-react'
import { useAppSelector } from '@/store'
import { getStoredTheme } from '@/lib/theme'

/**
 * The timeline app (github.com/fwornle/timeline, `npm run dev` in its checkout)
 * shows the knowledge base in 3D, each observation, digest and insight at its
 * own date. It is opened with this dashboard's theme, read at click time, so
 * the two look the same; timeline keeps it as its own setting from there.
 */
export const TIMELINE_URL = 'http://localhost:3001'

/** The timeline on the knowledge base; with `focus`, opened at that card
 *  (observation, digest or insight id — a digest's legacy id works too). */
export function timelineHref(focus?: string): string {
  const url = new URL(TIMELINE_URL)
  url.searchParams.set('source', 'dolt')
  url.searchParams.set('theme', getStoredTheme())
  if (focus) url.searchParams.set('focus', focus)
  return url.toString()
}

/** "Show in timeline" icon button for one observation, digest or insight. */
export function TimelineButton({ id, className = '' }: { id: string; className?: string }) {
  if (!useTimelineAvailable()) return null
  return (
    <a
      href={timelineHref(id)}
      onClick={(e: MouseEvent<HTMLAnchorElement>) => {
        // The card behind the button toggles on click; this must not.
        e.stopPropagation()
        e.currentTarget.href = timelineHref(id)
      }}
      target="_blank"
      rel="noopener noreferrer"
      data-testid="show-in-timeline"
      title="Show in timeline — opens the timeline at this card, with its sources and what was built from it"
      aria-label="Show in timeline"
      className={`inline-flex items-center justify-center h-6 w-6 rounded text-muted-foreground hover:text-foreground hover:bg-accent transition-colors ${className}`}
    >
      <GalleryHorizontalEnd className="h-3.5 w-3.5" />
    </a>
  )
}

/** Shown while `observations` is on: the timeline reads the knowledge base via obs-api. */
export function useTimelineAvailable(): boolean {
  return useAppSelector(state => state.features.features.observations?.enabled !== false)
}

/** Header button of the Observations, Digests and Insights pages (beside "Open in viewer"). */
export function TimelineHeaderButton({ label = 'Open in timeline' }: { label?: string }) {
  if (!useTimelineAvailable()) return null
  return (
    <a
      href={timelineHref()}
      onClick={(e: MouseEvent<HTMLAnchorElement>) => { e.currentTarget.href = timelineHref() }}
      target="_blank"
      rel="noopener noreferrer"
      data-testid="timeline-header-button"
      title="Open the timeline: every observation, digest and insight at its own date, digests linked to their observations"
      className="inline-flex items-center gap-1.5 h-8 rounded-md border border-border bg-background px-3 text-sm font-medium text-foreground hover:bg-accent transition-colors whitespace-nowrap"
    >
      <GalleryHorizontalEnd className="h-4 w-4" aria-hidden="true" />
      {label}
      <ExternalLink className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
    </a>
  )
}
