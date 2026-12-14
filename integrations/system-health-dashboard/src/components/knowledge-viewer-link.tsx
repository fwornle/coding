import { useEffect, useState } from 'react'
import { ExternalLink, Network } from 'lucide-react'
import { useAppSelector } from '@/store'

/**
 * Link to the knowledge viewer (integrations/unified-viewer).
 *
 * The viewer is served by the same server as this dashboard — the frontend in
 * the coding-services container mounts it under /viewer/ (lib/viewer/mount.mjs)
 * — so a same-origin path is right wherever the dashboard is reached from. It
 * is its own single-page app, not a route of this one, hence a plain <a> and a
 * new tab rather than a router <Link>.
 *
 * Shown only while `knowledge` is on: the viewer exists to show the knowledge
 * base, and with it off the container (and so the viewer) may not be running.
 */
export const KNOWLEDGE_VIEWER_PATH = '/viewer/coding'

const TITLE = 'Open the knowledge graph in the viewer (new tab)'

export function useKnowledgeViewerAvailable(): boolean {
  return useAppSelector(state => state.features.features.knowledge?.enabled !== false)
}

/** Nav-bar entry, styled like the tabs beside it. */
export function KnowledgeViewerNavLink() {
  if (!useKnowledgeViewerAvailable()) return null
  return (
    <a
      href={KNOWLEDGE_VIEWER_PATH}
      target="_blank"
      rel="noopener"
      data-testid="knowledge-viewer-nav-link"
      title={TITLE}
      className="relative h-full flex items-center gap-1.5 text-sm font-medium text-muted-foreground hover:text-foreground transition-colors"
    >
      Knowledge viewer
      <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
    </a>
  )
}

/** Button for the header of a knowledge page or card. */
export function KnowledgeViewerButton({ label = 'Open in viewer' }: { label?: string }) {
  if (!useKnowledgeViewerAvailable()) return null
  return (
    <a
      href={KNOWLEDGE_VIEWER_PATH}
      target="_blank"
      rel="noopener"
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
  lines.push('Click to open the Changes view in the knowledge viewer (new tab).')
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

/** Nav-bar entry: "Review N", linking to the viewer's Changes view. */
export function ReviewQueueNavChip() {
  const available = useKnowledgeViewerAvailable()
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

  if (!available) return null
  const view = describeReviewQueue(summary, error)
  return (
    <a
      href={KNOWLEDGE_CHANGES_PATH}
      target="_blank"
      rel="noopener"
      data-testid="review-queue-chip"
      data-tone={view.tone}
      title={view.title}
      className="relative h-full flex items-center gap-1.5 text-sm font-medium text-muted-foreground hover:text-foreground transition-colors"
    >
      Review
      <span className={`inline-flex items-center rounded-md px-2 py-0.5 text-xs font-semibold ${TONE_CLASS[view.tone]}`}>
        {view.text}
      </span>
    </a>
  )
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

/** Nav-bar entry: "Align N". Absent while the KB holds no alignment findings, or cannot be read. */
export function AlignNavChip() {
  const available = useKnowledgeViewerAvailable()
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

  if (!available || !chip?.show) return null
  return (
    <a
      href={chip.href ?? ALIGN_FINDINGS_PATH}
      target="_blank"
      rel="noopener"
      data-testid="align-chip"
      data-tone={chip.tone}
      title={chip.title}
      className="relative h-full flex items-center gap-1.5 text-sm font-medium text-muted-foreground hover:text-foreground transition-colors"
    >
      Align
      <span className={`inline-flex items-center rounded-md px-2 py-0.5 text-xs font-semibold ${ALIGN_TONE_CLASS[chip.tone]}`}>
        {chip.text}
      </span>
    </a>
  )
}
