// Changes — the review queue for a KB's changesets (KM roadmap P1).
//
// Every write to the KB is a changeset that its curation policy applied,
// held or discarded (km-core CurationGate, /api/v1/changesets). This panel
// lists them by status; a held one can be opened (ops, rationale, evidence)
// and accepted or rejected, singly or several at once. An applied one can be
// reverted: for good, or back into the review queue. Same panel for both KBs:
// it only talks to the shared /api/v1 contract.

import { useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  ChangesetsUnavailableError,
  type ApiClient,
  type ChangeSet,
  type ChangeSetOp,
  type ChangeSetStatus,
  type OntologyOp,
} from '@/api/ApiClient'
import type { System } from '@/config/system-endpoints'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Logger } from '@/lib/logging'

type Filter = 'held' | 'applied' | 'reverted' | 'rejected' | 'discarded' | 'failed' | 'all'

const FILTERS: Array<{ id: Filter; label: string; statuses?: ChangeSetStatus[] }> = [
  { id: 'held', label: 'Held', statuses: ['held'] },
  { id: 'applied', label: 'Applied', statuses: ['applied', 'accepted'] },
  { id: 'reverted', label: 'Reverted', statuses: ['reverted'] },
  { id: 'rejected', label: 'Rejected', statuses: ['rejected'] },
  { id: 'discarded', label: 'Discarded', statuses: ['discarded'] },
  { id: 'failed', label: 'Failed', statuses: ['failed'] },
  { id: 'all', label: 'All' },
]

const STATUS_STYLE: Record<ChangeSetStatus, string> = {
  held: 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300',
  applied: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-300',
  accepted: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-300',
  rejected: 'bg-rose-100 text-rose-800 dark:bg-rose-900/40 dark:text-rose-300',
  discarded: 'bg-slate-200 text-slate-700 dark:bg-slate-700/60 dark:text-slate-300',
  failed: 'bg-rose-100 text-rose-800 dark:bg-rose-900/40 dark:text-rose-300',
  proposed: 'bg-slate-200 text-slate-700 dark:bg-slate-700/60 dark:text-slate-300',
  reverted: 'bg-slate-200 text-slate-700 dark:bg-slate-700/60 dark:text-slate-300',
}

const REVIEWER_KEY = 'unified-viewer:reviewer'

function loadReviewer(): string {
  try {
    return window.localStorage.getItem(REVIEWER_KEY) || ''
  } catch {
    return ''
  }
}

function saveReviewer(name: string): void {
  try {
    window.localStorage.setItem(REVIEWER_KEY, name)
  } catch {
    /* private window: the name just is not remembered */
  }
}

function ago(iso: string | null | undefined): string {
  if (!iso) return ''
  const ms = Date.now() - new Date(iso).getTime()
  if (!Number.isFinite(ms)) return ''
  const m = Math.round(ms / 60_000)
  if (m < 60) return `${m} min ago`
  const h = Math.round(m / 60)
  if (h < 48) return `${h} h ago`
  return `${Math.round(h / 24)} days ago`
}

export type RevertRequest = { note?: string; hold: boolean; force: boolean }

/** The server refuses a revert when something it touched changed since. */
export const isRevertConflict = (error: string) => /changed since it was applied/.test(error)

const opCount = (cs: ChangeSet) => cs.ops.length + (cs.ontologyOps?.length ?? 0)

const shortId = (id: string) => (id.length > 12 ? `${id.slice(0, 8)}…` : id)

/** Names for the ids a changeset mentions, from its own puts. */
function namesOf(cs: ChangeSet): Map<string, string> {
  const names = new Map<string, string>()
  for (const op of cs.ops) {
    if (op.type === 'putEntity' && op.entity.id) names.set(String(op.entity.id), op.entity.name)
  }
  return names
}

function OntologyOpLine({ op }: { op: OntologyOp }) {
  if (op.type === 'deleteClass') {
    return (
      <li data-testid="ontology-op">
        <span className="font-mono text-rose-700 dark:text-rose-400">− class</span>{' '}
        <span className="font-medium">{op.className}</span>{' '}
        <span className="text-muted-foreground">from {op.file}</span>
      </li>
    )
  }
  const d = op.classDef
  return (
    <li data-testid="ontology-op">
      <span className="font-mono text-emerald-700 dark:text-emerald-400">+ class</span>{' '}
      <span className="font-medium">{op.className}</span>{' '}
      <span className="text-muted-foreground">
        {d.extends ? `extends ${d.extends}` : 'root'}
        {d.category ? ` · ${d.category}` : ''} · {op.file}
      </span>
      <div className="ml-6 text-muted-foreground line-clamp-3 whitespace-pre-wrap">{d.description}</div>
    </li>
  )
}

function OpLine({ op, names }: { op: ChangeSetOp; names: Map<string, string> }) {
  const label = (id: string) => names.get(id) ?? shortId(id)
  switch (op.type) {
    case 'putEntity':
      return (
        <li>
          <span className="font-mono text-emerald-700 dark:text-emerald-400">+ put</span>{' '}
          <span className="text-muted-foreground">{op.entity.entityType}</span>{' '}
          <span className="font-medium">{op.entity.name}</span>
          {op.entity.description && (
            <div className="ml-6 text-muted-foreground line-clamp-3 whitespace-pre-wrap">{String(op.entity.description)}</div>
          )}
        </li>
      )
    case 'mergeAttributes':
      return (
        <li>
          <span className="font-mono text-sky-700 dark:text-sky-400">~ update</span>{' '}
          <span className="font-medium">{label(op.id)}</span>{' '}
          <span className="text-muted-foreground">{Object.keys(op.attributes).join(', ')}</span>
        </li>
      )
    case 'deleteEntity':
      return (
        <li>
          <span className="font-mono text-rose-700 dark:text-rose-400">− delete</span>{' '}
          <span className="font-medium">{label(op.id)}</span>
        </li>
      )
    case 'addRelation':
    case 'removeRelation':
      return (
        <li>
          <span className={`font-mono ${op.type === 'addRelation' ? 'text-emerald-700 dark:text-emerald-400' : 'text-rose-700 dark:text-rose-400'}`}>
            {op.type === 'addRelation' ? '+ link' : '− link'}
          </span>{' '}
          {label(String(op.relation.from))} <span className="text-muted-foreground">—{op.relation.type}→</span>{' '}
          {label(String(op.relation.to))}
        </li>
      )
    default:
      return <li className="text-muted-foreground">unknown op</li>
  }
}

function ChangeSetCard({
  cs,
  selected,
  onSelect,
  onAccept,
  onReject,
  onRevert,
  revertError,
  busy,
}: {
  cs: ChangeSet
  selected: boolean
  onSelect: (on: boolean) => void
  onAccept: () => void
  onReject: (note: string) => void
  onRevert: (req: RevertRequest) => void
  /** The server's reason the last revert of this changeset was refused. */
  revertError?: string
  busy: boolean
}) {
  const [open, setOpen] = useState(false)
  const [rejecting, setRejecting] = useState(false)
  const [reverting, setReverting] = useState(false)
  const [note, setNote] = useState('')
  const [backToReview, setBackToReview] = useState(false)
  const names = useMemo(() => namesOf(cs), [cs])
  const held = cs.status === 'held'
  const applied = cs.status === 'applied' || cs.status === 'accepted'
  const revertable = applied && cs.undo !== undefined && cs.undo !== null
  const conflict = revertError !== undefined && isRevertConflict(revertError)

  return (
    <li data-testid="changeset-card" data-changeset-id={cs.id} className="rounded-md border border-border bg-card p-3">
      <div className="flex items-start gap-3">
        {held && (
          <Checkbox
            checked={selected}
            onCheckedChange={(v) => onSelect(v === true)}
            aria-label={`Select changeset ${cs.id}`}
            className="mt-1"
          />
        )}
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className={`rounded-full px-2 py-0.5 font-medium ${STATUS_STYLE[cs.status]}`}>{cs.status}</span>
            <Badge variant="outline">{cs.source}</Badge>
            <Badge variant="outline">{cs.kind}</Badge>
            <span className="text-muted-foreground">
              {opCount(cs)} op{opCount(cs) === 1 ? '' : 's'} · {ago(cs.createdAt)}
            </span>
            {cs.groupId && <span className="font-mono text-muted-foreground">{cs.groupId}</span>}
          </div>
          <p className="mt-1 text-sm">{cs.rationale}</p>
          {cs.decision && (
            <p className="mt-0.5 text-xs text-muted-foreground">
              Policy: {cs.decision.action} — {cs.decision.reason}
              {typeof cs.decision.similarity === 'number' && ` (similarity ${cs.decision.similarity.toFixed(2)})`}
            </p>
          )}
          {cs.review && (
            <p className="mt-0.5 text-xs text-muted-foreground">
              {cs.status === 'rejected' ? 'Rejected' : 'Accepted'} by {cs.review.by} {ago(cs.review.at)}
              {cs.review.note && ` — ${cs.review.note}`}
            </p>
          )}
          {(cs.reverts ?? []).map((r, i) => (
            <p key={`r${i}`} className="mt-0.5 text-xs text-muted-foreground" data-testid="changeset-revert-record">
              Reverted by {r.by} {ago(r.at)}{r.hold ? ', back to review' : ''}
              {r.note && ` — ${r.note}`}
            </p>
          ))}
          {cs.error && <p className="mt-0.5 text-xs text-rose-600 dark:text-rose-400">{cs.error}</p>}
          {applied && !revertable && (
            <p className="mt-0.5 text-xs text-muted-foreground" data-testid="changeset-no-undo">
              Cannot be reverted: applied before undo was recorded.
            </p>
          )}

          <button
            type="button"
            className="mt-1 text-xs text-primary hover:underline"
            onClick={() => setOpen((o) => !o)}
            data-testid="changeset-toggle"
          >
            {open ? 'Hide changes' : 'Show changes'}
          </button>
          {open && (
            <div className="mt-2 space-y-2 text-xs" data-testid="changeset-detail">
              <ul className="space-y-1">
                {(cs.ontologyOps ?? []).map((op, i) => (
                  <OntologyOpLine key={`o${i}`} op={op} />
                ))}
                {cs.ops.slice(0, 200).map((op, i) => (
                  <OpLine key={i} op={op} names={names} />
                ))}
                {cs.ops.length > 200 && <li className="text-muted-foreground">… {cs.ops.length - 200} more</li>}
              </ul>
              {cs.evidence.length > 0 && (
                <div>
                  <div className="font-medium">Evidence</div>
                  <ul className="list-disc pl-5">
                    {cs.evidence.map((e, i) => (
                      <li key={i}>
                        <span className="text-muted-foreground">{e.kind}:</span>{' '}
                        {/^https?:\/\//.test(e.ref) ? (
                          <a href={e.ref} target="_blank" rel="noreferrer" className="text-primary hover:underline">{e.ref}</a>
                        ) : (
                          <span className="font-mono">{e.ref}</span>
                        )}
                        {e.excerpt && <div className="text-muted-foreground">{e.excerpt}</div>}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              <div className="text-muted-foreground">
                By {cs.provenance.provider}
                {cs.provenance.model !== 'none' && ` / ${cs.provenance.model}`} · run {cs.provenance.runId} · id{' '}
                <span className="font-mono">{cs.id}</span>
              </div>
            </div>
          )}
        </div>
        {held && !rejecting && (
          <div className="flex shrink-0 gap-2">
            <Button size="xs" onClick={onAccept} disabled={busy} data-testid="changeset-accept">Accept</Button>
            <Button size="xs" variant="outline" onClick={() => setRejecting(true)} disabled={busy} data-testid="changeset-reject">
              Reject
            </Button>
          </div>
        )}
        {revertable && !reverting && (
          <div className="flex shrink-0 gap-2">
            <Button size="xs" variant="outline" onClick={() => setReverting(true)} disabled={busy} data-testid="changeset-revert">
              Revert
            </Button>
          </div>
        )}
      </div>
      {revertable && reverting && (
        <div className="mt-2 space-y-2" data-testid="changeset-revert-form">
          <div className="flex flex-wrap items-center gap-2">
            <input
              autoFocus
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="Why? (optional)"
              className="h-7 min-w-40 flex-1 rounded-md border border-input bg-background px-2 text-xs"
              data-testid="changeset-revert-note"
            />
            <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <Checkbox
                checked={backToReview}
                onCheckedChange={(v) => setBackToReview(v === true)}
                data-testid="changeset-revert-hold"
              />
              Back to review
            </label>
            <Button
              size="xs"
              variant="destructive"
              disabled={busy}
              onClick={() => onRevert({ note: note.trim() || undefined, hold: backToReview, force: false })}
              data-testid="changeset-revert-confirm"
            >
              Revert
            </Button>
            <Button size="xs" variant="ghost" onClick={() => setReverting(false)}>Cancel</Button>
          </div>
          <p className="text-xs text-muted-foreground">
            {backToReview
              ? 'Its changes are taken out of the graph and it waits in Held again.'
              : 'Its changes are taken out of the graph for good.'}
          </p>
          {revertError && (
            <div className="text-xs text-rose-600 dark:text-rose-400" data-testid="changeset-revert-error">
              {revertError}
              {conflict && (
                <div className="mt-1 flex items-center gap-2 text-muted-foreground">
                  A later change touched the same items; reverting anyway overwrites it.
                  <Button
                    size="xs"
                    variant="destructive"
                    disabled={busy}
                    onClick={() => onRevert({ note: note.trim() || undefined, hold: backToReview, force: true })}
                    data-testid="changeset-revert-force"
                  >
                    Revert anyway
                  </Button>
                </div>
              )}
            </div>
          )}
        </div>
      )}
      {held && rejecting && (
        <div className="mt-2 flex items-center gap-2">
          <input
            autoFocus
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="Why? (optional)"
            className="h-7 flex-1 rounded-md border border-input bg-background px-2 text-xs"
            data-testid="changeset-reject-note"
          />
          <Button size="xs" variant="destructive" disabled={busy} onClick={() => onReject(note.trim())} data-testid="changeset-reject-confirm">
            Reject
          </Button>
          <Button size="xs" variant="ghost" onClick={() => setRejecting(false)}>Cancel</Button>
        </div>
      )}
    </li>
  )
}

export function ChangesPanel({ apiClient, system }: { apiClient: ApiClient; system: System }) {
  const queryClient = useQueryClient()
  const [filter, setFilter] = useState<Filter>('held')
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [reviewer, setReviewer] = useState(loadReviewer)
  const [message, setMessage] = useState<string | null>(null)
  const [revertErrors, setRevertErrors] = useState<Record<string, string>>({})
  const statuses = FILTERS.find((f) => f.id === filter)?.statuses

  const summaryQ = useQuery({
    queryKey: ['changesets', system, 'summary'],
    queryFn: () => apiClient.changesetSummary(),
    refetchInterval: 30_000,
    retry: (n, err) => !(err instanceof ChangesetsUnavailableError) && n < 2,
  })
  const listQ = useQuery({
    queryKey: ['changesets', system, 'list', filter],
    queryFn: () => apiClient.listChangesets({ status: statuses, limit: 200 }),
    refetchInterval: 30_000,
    enabled: !(summaryQ.error instanceof ChangesetsUnavailableError),
    retry: (n, err) => !(err instanceof ChangesetsUnavailableError) && n < 2,
  })

  const by = reviewer.trim() || 'viewer'
  const refresh = () => {
    setSelected(new Set())
    void queryClient.invalidateQueries({ queryKey: ['changesets', system] })
    // An accepted changeset changed the graph.
    void queryClient.invalidateQueries({ queryKey: ['entities'] })
    void queryClient.invalidateQueries({ queryKey: ['relations'] })
  }

  const review = useMutation({
    mutationFn: async (a: { verb: 'accept' | 'reject'; id: string; note?: string }) =>
      a.verb === 'accept' ? apiClient.acceptChangeset(a.id, by, a.note) : apiClient.rejectChangeset(a.id, by, a.note),
    onSuccess: (cs, a) => {
      Logger.info(Logger.Categories.PANELS, `Changeset ${a.id} ${a.verb}ed → ${cs.status}`)
      setMessage(cs.status === 'failed' ? `Could not apply ${shortId(cs.id)}: ${cs.error}` : null)
      refresh()
    },
    onError: (err: Error) => setMessage(err.message),
  })

  const revert = useMutation({
    mutationFn: (a: { id: string } & RevertRequest) =>
      apiClient.revertChangeset(a.id, by, { note: a.note, hold: a.hold, force: a.force }),
    onSuccess: (cs, a) => {
      Logger.info(Logger.Categories.PANELS, `Changeset ${a.id} reverted → ${cs.status}`)
      setRevertErrors(({ [a.id]: _gone, ...rest }) => rest)
      setMessage(cs.status === 'held' ? `Reverted ${shortId(cs.id)}; it is back in Held` : `Reverted ${shortId(cs.id)}`)
      refresh()
    },
    onError: (err: Error, a) => setRevertErrors((prev) => ({ ...prev, [a.id]: err.message })),
  })

  const bulk = useMutation({
    mutationFn: (ids: string[]) => apiClient.acceptChangesets(ids, by),
    onSuccess: (results) => {
      const bad = results.filter((r) => r.status !== 'accepted')
      setMessage(bad.length ? `${results.length - bad.length} accepted, ${bad.length} not: ${bad.map((b) => b.error ?? b.status).join('; ')}` : `${results.length} accepted`)
      refresh()
    },
    onError: (err: Error) => setMessage(err.message),
  })

  if (summaryQ.error instanceof ChangesetsUnavailableError) {
    return (
      <div className="flex h-full items-center justify-center p-8" data-testid="changes-unavailable">
        <div className="max-w-md text-center text-sm text-muted-foreground">
          <p className="font-medium text-foreground">This knowledge base does not record changesets yet.</p>
          <p className="mt-2">Its server has no curation gate configured, so writes go straight into the graph.</p>
        </div>
      </div>
    )
  }

  const summary = summaryQ.data
  const items = listQ.data ?? []
  const heldIds = items.filter((c) => c.status === 'held').map((c) => c.id)
  const busy = review.isPending || bulk.isPending || revert.isPending

  return (
    <div className="flex h-full flex-col overflow-hidden" data-testid="changes-panel">
      <div className="border-b border-border bg-card px-6 py-3">
        <div className="flex flex-wrap items-center gap-3">
          <h2 className="text-base font-semibold">Changes</h2>
          {summary && (
            <span className="text-xs text-muted-foreground" data-testid="changes-summary">
              {summary.held} held{summary.heldOldestAt ? ` (oldest ${ago(summary.heldOldestAt)})` : ''} ·{' '}
              {summary.applied + summary.accepted} applied · {summary.rejected} rejected · {summary.discarded} discarded
              {summary.failed > 0 && ` · ${summary.failed} failed`}
            </span>
          )}
          <label className="ml-auto flex items-center gap-2 text-xs text-muted-foreground">
            Reviewer
            <input
              value={reviewer}
              onChange={(e) => {
                setReviewer(e.target.value)
                saveReviewer(e.target.value)
              }}
              placeholder="your name"
              className="h-7 w-32 rounded-md border border-input bg-background px-2 text-xs text-foreground"
              data-testid="changes-reviewer"
            />
          </label>
        </div>
        <div className="mt-2 flex flex-wrap items-center gap-1">
          {FILTERS.map((f) => (
            <Button
              key={f.id}
              size="xs"
              variant={filter === f.id ? 'secondary' : 'ghost'}
              onClick={() => {
                setFilter(f.id)
                setSelected(new Set())
              }}
              data-testid={`changes-filter-${f.id}`}
            >
              {f.label}
              {f.id === 'held' && summary ? ` (${summary.held})` : ''}
            </Button>
          ))}
          {heldIds.length > 0 && (
            <div className="ml-auto flex items-center gap-2">
              <Button
                size="xs"
                variant="ghost"
                onClick={() => setSelected(selected.size === heldIds.length ? new Set() : new Set(heldIds))}
              >
                {selected.size === heldIds.length ? 'Select none' : 'Select all'}
              </Button>
              <Button
                size="xs"
                disabled={selected.size === 0 || busy}
                onClick={() => bulk.mutate([...selected])}
                data-testid="changes-accept-selected"
              >
                Accept selected ({selected.size})
              </Button>
            </div>
          )}
        </div>
        {message && <p className="mt-2 text-xs text-muted-foreground" data-testid="changes-message">{message}</p>}
      </div>

      <div className="flex-1 overflow-y-auto px-6 py-4">
        {listQ.isLoading && <p className="text-sm text-muted-foreground">Loading changes…</p>}
        {listQ.error && !(listQ.error instanceof ChangesetsUnavailableError) && (
          <p className="text-sm text-rose-600 dark:text-rose-400">{(listQ.error as Error).message}</p>
        )}
        {!listQ.isLoading && !listQ.error && items.length === 0 && (
          <p className="text-sm text-muted-foreground" data-testid="changes-empty">
            {filter === 'held' ? 'Nothing is waiting for review.' : 'No changesets in this view.'}
          </p>
        )}
        <ul className="space-y-2">
          {items.map((cs) => (
            <ChangeSetCard
              key={cs.id}
              cs={cs}
              busy={busy}
              selected={selected.has(cs.id)}
              onSelect={(on) => {
                const next = new Set(selected)
                if (on) next.add(cs.id)
                else next.delete(cs.id)
                setSelected(next)
              }}
              onAccept={() => review.mutate({ verb: 'accept', id: cs.id })}
              onReject={(note) => review.mutate({ verb: 'reject', id: cs.id, note: note || undefined })}
              onRevert={(req) => revert.mutate({ id: cs.id, ...req })}
              revertError={revertErrors[cs.id]}
            />
          ))}
        </ul>
      </div>
    </div>
  )
}

export default ChangesPanel
