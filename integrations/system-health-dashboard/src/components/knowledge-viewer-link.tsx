import React, { useEffect, useState } from 'react'
import { ExternalLink, Network } from 'lucide-react'
import { useAppSelector } from '@/store'

/**
 * Links to the knowledge viewer (integrations/unified-viewer).
 *
 * The viewer is served by the same server as this dashboard — the frontend in
 * the coding-services container mounts it under /viewer/ (lib/viewer/mount.mjs)
 * — so a same-origin path is right wherever the dashboard is reached from. It
 * is its own single-page app, not a route of this one, hence a plain <a>
 * rather than a router <Link>.
 *
 * Every link opens the viewer in ONE named tab (VIEWER_WINDOW): a second click
 * switches to that tab instead of stacking another one. See openKnowledgeViewer.
 *
 * Shown only while `knowledge` is on: the viewer exists to show the knowledge
 * base, and with it off the container (and so the viewer) may not be running.
 */
export const KNOWLEDGE_VIEWER_PATH = '/viewer/coding'

/** Browsing-context name of the dashboard's viewer tab. */
export const VIEWER_WINDOW = 'coding-knowledge-viewer'

const TITLE = 'Open the knowledge graph in the viewer (switches to its tab if it is already open)'

export function useKnowledgeViewerAvailable(): boolean {
  return useAppSelector(state => state.features.features.knowledge?.enabled !== false)
}

/**
 * Show `path` in the viewer tab, opening it if there is none.
 *
 * `window.open('', name)` returns the tab of that name without navigating it,
 * or a fresh blank one. An already-open viewer keeps its state when it already
 * shows `path` (the plain "Knowledge viewer" button); a different view —
 * Review, Align — navigates that same tab. The tab is found by name, so it has
 * to have been opened from the dashboard: a viewer tab opened by hand or by
 * `vkb` belongs to another browsing-context group and cannot be reached.
 */
export function openKnowledgeViewer(path: string): void {
  const win = window.open('', VIEWER_WINDOW)
  if (!win) {
    // Popup blocked: fall back to an ordinary new tab.
    window.open(path, '_blank')
    return
  }
  let current = ''
  try {
    current = win.location.href === 'about:blank' ? '' : win.location.pathname + win.location.search
  } catch {
    current = ''
  }
  if (current !== path) win.location.href = path
  win.focus()
}

/** Click handler for an <a> pointing at the viewer: plain left clicks go to the named tab. */
function viewerClick(path: string) {
  return (e: React.MouseEvent<HTMLAnchorElement>) => {
    // Leave modified clicks (new window, new background tab) to the browser.
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
    e.preventDefault()
    openKnowledgeViewer(path)
  }
}

/** Button for the header of a knowledge page or card. */
export function KnowledgeViewerButton({ label = 'Open in viewer' }: { label?: string }) {
  if (!useKnowledgeViewerAvailable()) return null
  return (
    <a
      href={KNOWLEDGE_VIEWER_PATH}
      target={VIEWER_WINDOW}
      onClick={viewerClick(KNOWLEDGE_VIEWER_PATH)}
      data-testid="knowledge-viewer-button"
      title={TITLE}
      className="inline-flex items-center gap-1.5 h-8 rounded-md border border-border bg-background px-3 text-sm font-medium text-foreground hover:bg-accent transition-colors whitespace-nowrap"
    >
      <Network className="h-4 w-4" aria-hidden="true" />
      {label}
      <ExternalLink className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
    </a>
  )
}

// ---------------------------------------------------------------------------
// Review-queue chip (KM roadmap P1): how many changesets wait for a person.
// ---------------------------------------------------------------------------

/** The viewer's Changes view, where held changesets are accepted or rejected. */
export const KNOWLEDGE_CHANGES_PATH = `${KNOWLEDGE_VIEWER_PATH}?mode=changes`

/** P1's exit target: nothing waits in the review queue longer than this. */
export const HELD_AGE_LIMIT_MS = 3 * 86_400_000

const SUMMARY_REFRESH_MS = 60_000

export interface ChangesetSummary {
  held: number
  failed: number
  heldOldestAt: string | null
}

function age(ms: number): string {
  const h = Math.floor(ms / 3_600_000)
  if (h < 1) return `${Math.max(1, Math.floor(ms / 60_000))} min`
  if (h < 48) return `${h} h`
  return `${Math.floor(h / 24)} days`
}

/** Chip text, tone and tooltip for a summary (or the error that replaced it). */
export function describeReviewQueue(summary: ChangesetSummary | null, error: string | null, now = Date.now()): {
  text: string; tone: 'idle' | 'waiting' | 'overdue' | 'unknown'; title: string
} {
  if (error) return { text: '?', tone: 'unknown', title: `Review queue: unavailable (${error})` }
  if (!summary) return { text: '…', tone: 'unknown', title: 'Review queue: loading…' }
  const oldestMs = summary.heldOldestAt ? now - Date.parse(summary.heldOldestAt) : 0
  const overdue = summary.held > 0 && oldestMs > HELD_AGE_LIMIT_MS
  const lines = [
    summary.held === 0
      ? 'Review queue: nothing held for review.'
      : `Review queue: ${summary.held} changeset${summary.held === 1 ? '' : 's'} held for review, oldest ${age(oldestMs)} old.`,
  ]
  if (overdue) lines.push('The oldest has waited longer than 3 days (the target).')
  if (summary.failed > 0) lines.push(`${summary.failed} failed (nothing was written for those).`)
  lines.push('Click to open the Changes view in the knowledge viewer.')
  return {
    text: String(summary.held),
    tone: summary.held === 0 ? 'idle' : overdue ? 'overdue' : 'waiting',
    title: lines.join('\n'),
  }
}

const TONE_CLASS: Record<ReturnType<typeof describeReviewQueue>['tone'], string> = {
  idle: 'bg-secondary text-muted-foreground',
  waiting: 'bg-secondary text-secondary-foreground',
  overdue: 'bg-amber-500/15 text-amber-700 dark:text-amber-400 border border-amber-500/40',
  unknown: 'bg-secondary text-muted-foreground',
}

function useReviewQueue(available: boolean) {
  const [summary, setSummary] = useState<ChangesetSummary | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!available) return
    let cancelled = false
    const load = async () => {
      try {
        const res = await fetch('/api/changesets/summary')
        const body = await res.json()
        if (!res.ok || !body?.success) throw new Error(body?.error || `HTTP ${res.status}`)
        if (!cancelled) { setSummary(body.data); setError(null) }
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err))
      }
    }
    load()
    const timer = setInterval(load, SUMMARY_REFRESH_MS)
    return () => { cancelled = true; clearInterval(timer) }
  }, [available])

  return describeReviewQueue(summary, error)
}

// ---------------------------------------------------------------------------
// Align chip (source alignment): alignment findings waiting for review in the
// coding KB and the OKB, with the precision of the decided ones in the tooltip. The server computes
// text, tone and tooltip (lib/align/precision.mjs, tested there).
// ---------------------------------------------------------------------------

/** The Changes view opened on the alignment findings. */
export const ALIGN_FINDINGS_PATH = `${KNOWLEDGE_VIEWER_PATH}?mode=changes&scope=sources`

interface AlignChip { show: boolean; text: string; tone: 'idle' | 'waiting' | 'attention'; title: string; href?: string | null }

const ALIGN_TONE_CLASS: Record<AlignChip['tone'], string> = {
  idle: 'bg-secondary text-muted-foreground',
  waiting: 'bg-secondary text-secondary-foreground',
  attention: 'bg-amber-500/15 text-amber-700 dark:text-amber-400 border border-amber-500/40',
}

function useAlignChip(available: boolean): AlignChip | null {
  const [chip, setChip] = useState<AlignChip | null>(null)

  useEffect(() => {
    if (!available) return
    let cancelled = false
    const load = async () => {
      try {
        const res = await fetch('/api/align/summary')
        const body = await res.json()
        if (!cancelled) setChip(res.ok && body?.success ? body.data.chip : null)
      } catch {
        if (!cancelled) setChip(null)
      }
    }
    load()
    const timer = setInterval(load, SUMMARY_REFRESH_MS)
    return () => { cancelled = true; clearInterval(timer) }
  }, [available])

  return chip
}

// ---------------------------------------------------------------------------
// Header group: the viewer button with the two counts attached to it.
// ---------------------------------------------------------------------------

const SEGMENT = 'inline-flex items-center gap-1.5 h-8 px-3 text-sm font-medium text-foreground hover:bg-accent transition-colors whitespace-nowrap'

function CountSegment({ label, text, className, title, path, testId, tone }: {
  label: string; text: string; className: string; title: string; path: string; testId: string; tone: string
}) {
  return (
    <a
      href={path}
      target={VIEWER_WINDOW}
      onClick={viewerClick(path)}
      data-testid={testId}
      data-tone={tone}
      title={title}
      className={`${SEGMENT} border-l border-border`}
    >
      {label}
      <span className={`inline-flex items-center rounded-md px-1.5 py-0.5 text-xs font-semibold ${className}`}>{text}</span>
    </a>
  )
}

/**
 * "Knowledge viewer | Review N | Align N" — one control beside the other
 * go-to buttons in the Health page header. Review counts held changesets
 * (opens the Changes view); Align counts source-alignment findings (opens
 * them) and is left out while the KB holds none or cannot be read.
 */
export function KnowledgeViewerLinks() {
  const available = useKnowledgeViewerAvailable()
  const review = useReviewQueue(available)
  const align = useAlignChip(available)
  if (!available) return null
  return (
    <div className="inline-flex items-stretch rounded-md border border-border bg-background overflow-hidden" data-testid="knowledge-viewer-links">
      <a
        href={KNOWLEDGE_VIEWER_PATH}
        target={VIEWER_WINDOW}
        onClick={viewerClick(KNOWLEDGE_VIEWER_PATH)}
        data-testid="knowledge-viewer-header-link"
        title={TITLE}
        className={SEGMENT}
      >
        <Network className="h-4 w-4" aria-hidden="true" />
        Knowledge viewer
      </a>
      <CountSegment
        label="Review"
        text={review.text}
        className={TONE_CLASS[review.tone]}
        title={review.title}
        path={KNOWLEDGE_CHANGES_PATH}
        testId="review-queue-chip"
        tone={review.tone}
      />
      {align?.show && (
        <CountSegment
          label="Align"
          text={align.text}
          className={ALIGN_TONE_CLASS[align.tone]}
          title={align.title}
          path={align.href ?? ALIGN_FINDINGS_PATH}
          testId="align-chip"
          tone={align.tone}
        />
      )}
    </div>
  )
}
