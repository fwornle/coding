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
