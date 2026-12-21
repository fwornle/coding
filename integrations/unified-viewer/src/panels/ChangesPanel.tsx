// Changes — the review queue for a KB's changesets (KM roadmap P1).
//
// Every write to the KB is a changeset that its curation policy applied,
// held or discarded (km-core CurationGate, /api/v1/changesets). This panel
// lists them by status; a held one can be opened (ops, rationale, evidence)
// and accepted or rejected, singly or several at once. An applied one can be
// reverted: for good, or back into the review queue. Same panel for both KBs:
// it only talks to the shared /api/v1 contract.

import { Check, Loader2, Settings, X } from 'lucide-react'
import { createContext, useContext, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  ChangesetsUnavailableError,
  type ApiClient,
  type ChangeSet,
  type ChangeSetStatus,
  type ChangeSetVerification,
  type AlignSide,
  type Entity,
  type OntologyOp,
  type AlignActions,
  type AlignSettings,
  type SourceEdit,
  type SourceEditOutcome,
} from '@/api/ApiClient'
import { ACTION_HELP, FINDING_KINDS, SOURCE_KINDS, actionNow, actionsFor, outcomeOf, withDefaults } from './align-actions'
import { useViewerStore } from '@/store/viewer-store'
import { closestMatch, describeOps, diffWords, idsToFetch, shortId, show, summarize, type DiffPart, type FieldChange, type OpView } from './changeset-diff'
import type { System } from '@/config/system-endpoints'
import { Badge } from '@/components/ui/badge'
import { Progress } from '@/components/ui/progress'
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

const VERIFICATION_STYLE: Record<ChangeSetVerification['status'], string> = {
  verified: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-300',
  unverified: 'bg-slate-200 text-slate-700 dark:bg-slate-700/60 dark:text-slate-300',
  failed: 'bg-rose-100 text-rose-800 dark:bg-rose-900/40 dark:text-rose-300',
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

const opCount = (cs: ChangeSet) => cs.ops.length + (cs.ontologyOps?.length ?? 0) + (cs.sourceEdits?.length ?? 0)
const opNoun = (cs: ChangeSet) => (cs.kind === 'source-edit' ? 'edit' : 'op')

/** Which changesets the list shows: all, graph changes, or edits to sources (align). */
type Scope = 'all' | 'graph' | 'sources'
const SCOPES: Array<{ id: Scope; label: string }> = [
  { id: 'all', label: 'Graph & sources' },
  { id: 'graph', label: 'Graph' },
  { id: 'sources', label: 'Sources' },
]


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

const KIND_STYLE: Record<OpView['kind'], { label: string; cls: string }> = {
  add: { label: '+ add', cls: 'text-emerald-700 dark:text-emerald-400' },
  update: { label: '~ update', cls: 'text-sky-700 dark:text-sky-400' },
  delete: { label: '− delete', cls: 'text-rose-700 dark:text-rose-400' },
  link: { label: '+ link', cls: 'text-emerald-700 dark:text-emerald-400' },
  unlink: { label: '− link', cls: 'text-rose-700 dark:text-rose-400' },
}

/** Select an entity on the knowledge graph (same as a `?entity=` deep link). */
function showInGraph(id: string) {
  const st = useViewerStore.getState()
  st.setMode('kg')
  st.setSelection({
    nodeIds: new Set<string>([id]),
    bucketKeys: new Set<string>(),
    focal: { nodeId: id, bucketKey: null },
    highlightedRowKey: id,
    source: 'history',
  })
}

function EntityLink({ id, name, cls }: { id?: string; name: string; cls?: string }) {
  return (
    <>
      {cls && <span className="text-muted-foreground">{cls} </span>}
      {id ? (
        <button
          type="button"
          className="font-medium hover:underline"
          title="Show in the knowledge graph"
          onClick={() => showInGraph(id)}
          data-testid="op-entity-link"
        >
          {name}
        </button>
      ) : (
        <span className="font-medium">{name}</span>
      )}
    </>
  )
}

function DiffText({ parts }: { parts: DiffPart[] }) {
  return (
    <>
      {parts.map((p, i) =>
        p.kind === 'same' ? (
          <span key={i}>{p.text}</span>
        ) : p.kind === 'del' ? (
          <del key={i} className="bg-rose-500/15 text-rose-800 dark:text-rose-300">{p.text}</del>
        ) : (
          <ins key={i} className="bg-emerald-500/15 text-emerald-800 no-underline dark:text-emerald-300">{p.text}</ins>
        ),
      )}
    </>
  )
}

/** The existing entity a similarity rule matched, and how the proposal differs from it. */
function ClosestMatch({ cs, live, loading }: { cs: ChangeSet; live: Map<string, Entity>; loading: boolean }) {
  const m = closestMatch(cs, live)
  if (!m) return null
  const sim = typeof cs.decision?.similarity === 'number' ? ` (similarity ${cs.decision.similarity.toFixed(2)})` : ''
  const e = m.existing
  return (
    <div className="rounded-md border border-amber-300/60 bg-amber-50/50 px-2 py-1.5 dark:border-amber-700/50 dark:bg-amber-950/20" data-testid="closest-match">
      <div>
        <span className="font-medium">Closest existing entity{sim}: </span>
        {e ? (
          <EntityLink id={e.id} name={e.name} cls={e.ontologyClass ?? e.entityType} />
        ) : (
          <span className="font-mono text-muted-foreground">{loading ? 'loading…' : `${shortId(m.id)} (no longer in the graph)`}</span>
        )}
      </div>
      {e && m.proposed && (
        <>
          <div className="mt-1 text-muted-foreground">
            Existing → proposed (<del className="bg-rose-500/15">only in the existing one</del>,{' '}
            <ins className="bg-emerald-500/15 no-underline">only in the proposal</ins>):
          </div>
          <div className="mt-0.5 max-h-64 overflow-y-auto whitespace-pre-wrap break-words rounded bg-background/60 px-2 py-1" data-testid="closest-match-diff">
            <DiffText parts={diffWords(`${e.name}\n${e.description ?? ''}`, `${m.proposed.name}\n${m.proposed.description}`)} />
          </div>
        </>
      )}
    </div>
  )
}

/** Before → after of one field: a word diff for text, the two values otherwise. */
function FieldDiff({ f, baseline }: { f: FieldChange; baseline: OpView['baseline'] }) {
  const after = show(f.after)
  const box = 'max-h-48 overflow-y-auto whitespace-pre-wrap break-words rounded bg-muted/40 px-2 py-1'
  let body
  if (baseline === 'unknown') {
    body = (
      <div className={box}>
        <span className="text-muted-foreground">now: </span>
        {after}
        <div className="mt-0.5 text-muted-foreground">(the earlier value was not recorded)</div>
      </div>
    )
  } else if (f.removed) {
    body = <div className={box}><del className="bg-rose-500/15 text-rose-800 dark:text-rose-300">{show(f.before)}</del></div>
  } else if (f.added || f.before === undefined || f.before === null || f.before === '') {
    body = <div className={box}><ins className="bg-emerald-500/15 text-emerald-800 no-underline dark:text-emerald-300">{after}</ins></div>
  } else {
    body = (
      <div className={box} data-testid="field-diff">
        <DiffText parts={diffWords(show(f.before), after)} />
      </div>
    )
  }
  return (
    <div className="mt-1" data-testid="field-change">
      <div className="font-mono text-[11px] text-muted-foreground">
        {f.field}
        {f.added ? ' (new)' : f.removed ? ' (removed)' : ''}
      </div>
      {body}
    </div>
  )
}

function OpItem({ v }: { v: OpView }) {
  const k = KIND_STYLE[v.kind]
  return (
    <li data-testid="op-item" className="border-l-2 border-border pl-2">
      <div>
        <span className={`font-mono ${k.cls}`}>{k.label}</span>{' '}
        {v.rel ? (
          <>
            <EntityLink id={v.rel.from.id} name={v.rel.from.name} cls={v.rel.from.cls} />{' '}
            <span className="text-muted-foreground">—{v.rel.type}→</span>{' '}
            <EntityLink id={v.rel.to.id} name={v.rel.to.name} cls={v.rel.to.cls} />
          </>
        ) : (
          <EntityLink id={v.id} name={v.name} cls={v.cls} />
        )}
        {v.kind === 'update' && v.fields.length === 0 && (
          <span className="text-muted-foreground"> — no visible change</span>
        )}
      </div>
      {v.description && (
        <div className={`mt-1 max-h-32 overflow-y-auto whitespace-pre-wrap rounded bg-muted/40 px-2 py-1 ${v.kind === 'delete' ? 'line-through text-muted-foreground' : ''}`}>
          {v.description}
        </div>
      )}
      {v.fields.map((f) => (
        <FieldDiff key={f.field} f={f} baseline={v.baseline} />
      ))}
    </li>
  )
}

const PAGE = 25

function lineRef(s: AlignSide): string {
  const l = s.locator ?? {}
  if (s.sourceKind === 'confluence') return `page ${l.pageId ?? ''}${l.version ? ` v${l.version}` : ''}`
  const lines = l.lines ? `:${l.lines[0]}${l.lines[1] !== l.lines[0] ? `–${l.lines[1]}` : ''}` : ''
  return `${l.path ?? s.itemId}${l.commit ? `@${String(l.commit).slice(0, 9)}` : ''}${lines}`
}

function SideQuote({ s }: { s: AlignSide }) {
  return (
    <div className="rounded-md border border-border px-2 py-1.5" data-testid="align-side">
      <div className="flex flex-wrap items-center gap-1.5">
        <Badge variant="outline">{s.sourceKind}</Badge>
        <span className="font-medium">{s.source}</span>
        {s.url ? (
          <a href={s.url} target="_blank" rel="noreferrer" className="text-primary hover:underline" data-testid="align-side-link">
            {s.title || s.itemId}
          </a>
        ) : (
          <span>{s.title || s.itemId}</span>
        )}
        <span className="font-mono text-[11px] text-muted-foreground">{lineRef(s)}</span>
        {!s.quoteVerified && (
          <span className="text-amber-700 dark:text-amber-400" data-testid="align-quote-unverified">
            ⚠ quote not found verbatim — check it
          </span>
        )}
      </div>
      <blockquote className="mt-1 max-h-40 overflow-y-auto whitespace-pre-wrap border-l-2 border-border pl-2 text-muted-foreground">
        {s.quote || '(nothing on this)'}
      </blockquote>
    </div>
  )
}

/** The KB's source-alignment actions (null: none saved; each edit keeps the action it was submitted with). */
const AlignActionsContext = createContext<AlignActions | null>(null)

function OutcomeLine({ o, accepted }: { o: SourceEditOutcome | null; accepted: boolean }) {
  if (!o) {
    return accepted ? (
      <div className="mt-1 text-muted-foreground" data-testid="source-edit-outcome" data-status="pending">
        Accepted — not carried out yet. <code>align apply</code> does it on a machine with the credentials.
      </div>
    ) : null
  }
  const link = o.ref ? (
    /^https?:/.test(o.ref)
      ? <a href={o.ref} target="_blank" rel="noreferrer" className="text-primary hover:underline">{o.ref}</a>
      : <span className="font-mono">{o.ref}</span>
  ) : null
  const style = o.status === 'done' ? 'text-emerald-700 dark:text-emerald-400' : o.status === 'failed' ? 'text-rose-700 dark:text-rose-400' : 'text-muted-foreground'
  return (
    <div className={`mt-1 ${style}`} data-testid="source-edit-outcome" data-status={o.status}>
      {o.status === 'done' ? '✓ Done' : o.status === 'failed' ? '✗ Failed' : 'Skipped'} ({o.action}, {ago(o.at)})
      {o.error && <span>: {o.error}</span>}
      {link && <span> — {link}</span>}
    </div>
  )
}

function EditBlock({ cs, e, i }: { cs: ChangeSet; e: SourceEdit; i: number }) {
  const actions = useContext(AlignActionsContext)
  const now = actionNow(cs, i, actions)
  const done = outcomeOf(cs, i)
  return (
    <div className="rounded-md bg-muted/40 px-2 py-1.5" data-testid="source-edit">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="font-medium">Change {e.target.source}</span>
        <span className="text-muted-foreground">{e.target.title || e.target.itemId}</span>
        <Badge
          variant="secondary"
          title={`${ACTION_HELP[now] ?? now}${now !== e.action ? ` (submitted as ${e.action}; the actions set here apply)` : ''}`}
          data-testid="source-edit-action"
        >
          {done ? `on accept: ${done.action}` : `on accept: ${now}`}
        </Badge>
      </div>
      <div className="mt-1 max-h-48 overflow-y-auto whitespace-pre-wrap break-words" data-testid="source-edit-diff">
        <DiffText parts={diffWords(e.current, e.proposed)} />
      </div>
      <OutcomeLine o={done} accepted={cs.status === 'accepted'} />
    </div>
  )
}

/** The config button's panel: what accepting a finding does, per source kind and finding kind. */
function AlignActionsConfig({ settings, onSave, saving, error, onClose }: {
  settings: AlignSettings | null
  onSave: (actions: AlignActions) => void
  saving: boolean
  error: string | null
  onClose: () => void
}) {
  const [draft, setDraft] = useState<AlignActions>(() => withDefaults(settings?.settings.actions))
  const set = (kind: string, fk: string, value: string) =>
    setDraft((d) => {
      const row = { ...(d[kind] ?? {}) }
      if (value === '') delete row[fk]
      else row[fk] = value
      return { ...d, [kind]: row }
    })
  const select = (kind: string, fk: string) => (
    <select
      value={draft[kind]?.[fk] ?? ''}
      onChange={(ev) => set(kind, fk, ev.target.value)}
      className="h-7 rounded-md border border-input bg-background px-1 text-xs"
      data-testid={`align-action-${kind}-${fk}`}
    >
      {fk !== 'default' && <option value="">(default)</option>}
      {actionsFor(kind).map((a) => <option key={a} value={a} title={ACTION_HELP[a]}>{a}</option>)}
    </select>
  )
  return (
    <div className="mt-3 rounded-md border border-border bg-background p-3 text-xs" data-testid="align-actions-config">
      <div className="mb-2 flex flex-wrap items-baseline gap-2">
        <span className="font-medium">What accepting a source-alignment finding does</span>
        <span className="text-muted-foreground">
          {settings ? `set by ${settings.by}, ${ago(settings.at)}` : 'not set in this KB yet: each finding keeps the action from its align.yaml'}
        </span>
      </div>
      <div className="overflow-x-auto">
        <table className="border-separate border-spacing-x-2 border-spacing-y-1">
          <thead>
            <tr className="text-left text-muted-foreground">
              <th className="font-normal">source</th>
              <th className="font-normal">default</th>
              {FINDING_KINDS.map((fk) => <th key={fk} className="font-normal">{fk}</th>)}
            </tr>
          </thead>
          <tbody>
            {SOURCE_KINDS.map((k) => (
              <tr key={k}>
                <td className="font-medium">{k}</td>
                <td>{select(k, 'default')}</td>
                {FINDING_KINDS.map((fk) => <td key={fk}>{select(k, fk)}</td>)}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="mt-2 text-muted-foreground">
        Applies when <code>align apply</code> next runs, to accepted findings not carried out yet.{' '}
        <code>align config --pull</code> writes these into align.yaml.
      </p>
      {error && <p className="mt-1 text-rose-600 dark:text-rose-400" data-testid="align-actions-error">{error}</p>}
      <div className="mt-2 flex gap-2">
        <Button size="xs" disabled={saving} onClick={() => onSave(draft)} data-testid="align-actions-save">Save</Button>
        <Button size="xs" variant="ghost" onClick={onClose}>Close</Button>
      </div>
    </div>
  )
}

/** A source-edit changeset: the finding (both quotes, the verdict) and the proposed edits. */
function SourceEditDetail({ cs }: { cs: ChangeSet }) {
  const f = cs.finding
  const edits = cs.sourceEdits ?? []
  const verdict = !f
    ? null
    : f.supports.side === 'undecided'
      ? 'The judge could not tell which side is right.'
      : `The evidence supports ${f.supports.side}${f.supports.by === 'precedence' ? ' (direction from the precedence rules)' : f.supports.by === 'one-reading' ? ' (one reading only; the other could not tell)' : ''}.`
  const second = f?.readings.second
  return (
    <div className="space-y-2" data-testid="source-edit-detail">
      {f && (
        <>
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge variant="outline">{f.priority}</Badge>
            <Badge variant="outline">{f.kind}</Badge>
            <Badge variant="outline">{f.topic}</Badge>
          </div>
          {f.sides.map((s) => <SideQuote key={`${s.role}-${s.itemId}`} s={s} />)}
          <div className="rounded-md bg-muted/40 px-2 py-1.5" data-testid="align-verdict">
            <div className="font-medium">{verdict}</div>
            <div className="text-muted-foreground">{f.supports.reason}</div>
            {second && second !== 'pending' && (
              <div className="mt-0.5 text-muted-foreground">
                Second reading ({f.readings.agree ? 'agrees' : 'does not agree'}): {second.reason}
              </div>
            )}
          </div>
        </>
      )}
      {edits.map((e, i) => <EditBlock key={i} cs={cs} e={e} i={i} />)}
      {edits.length === 0 && (
        <p className="text-muted-foreground" data-testid="source-edit-none">
          No edit proposed: an owner has to decide which side changes. Accept records that the finding is real.
        </p>
      )}
      {edits.length === 0 && outcomeOf(cs, -1) && <OutcomeLine o={outcomeOf(cs, -1)} accepted />}
    </div>
  )
}

/** The gap miner's pre-proposal check: why it says verified/unverified, question by question. */
function VerificationDetail({ v }: { v: ChangeSetVerification }) {
  return (
    <div data-testid="changeset-verification-detail">
      <div className="font-medium">Checked before proposing: {v.status}</div>
      <div className="text-muted-foreground">{v.reason}</div>
      {v.questions.length > 0 && (
        <ul className="list-disc pl-5">
          {v.questions.map((q, i) => (
            <li key={i}>
              <span className="text-muted-foreground">
                {q.error
                  ? `not checked (${q.error})`
                  : q.injected
                    ? `retrieved at #${q.rank} (similarity ${q.similarity?.toFixed(2)})`
                    : `not retrieved — ${q.droppedAt ?? 'not injected'}`}
                :
              </span>{' '}
              {q.question}
            </li>
          ))}
        </ul>
      )}
      {v.claims && v.claims.total > 0 && (
        <div className="text-muted-foreground">
          Code claims: {v.claims.verified}/{v.claims.total} hold
          {v.claims.failing.length > 0 && ` — missing: ${v.claims.failing.join(', ')}`}
        </div>
      )}
    </div>
  )
}

function ChangeDetail({ cs, live, loading }: { cs: ChangeSet; live: Map<string, Entity>; loading: boolean }) {
  if (cs.kind === 'source-edit') return <SourceEditDetail cs={cs} />
  const [shown, setShown] = useState(PAGE)
  const views = describeOps(cs, live)
  const lines = summarize(views)
  const baseline = cs.status === 'held'
    ? 'Compared with the graph as it is now.'
    : cs.undo
      ? 'Compared with the graph as it was just before this was applied.'
      : cs.status === 'applied' || cs.status === 'accepted'
        ? 'Applied before earlier values were recorded: only the new values are shown.'
        : null
  return (
    <>
      <div className="rounded-md bg-muted/40 px-2 py-1.5" data-testid="changeset-summary">
        {lines.map((l) => <div key={l}>{l}</div>)}
        {baseline && <div className="mt-0.5 text-muted-foreground">{baseline}</div>}
        {loading && <div className="mt-0.5 text-muted-foreground">Loading the entities it touches…</div>}
      </div>
      <ClosestMatch cs={cs} live={live} loading={loading} />
      <ul className="space-y-2">
        {(cs.ontologyOps ?? []).map((op, i) => (
          <OntologyOpLine key={`o${i}`} op={op} />
        ))}
        {views.slice(0, shown).map((v, i) => (
          <OpItem key={i} v={v} />
        ))}
      </ul>
      {views.length > shown && (
        <button type="button" className="text-primary hover:underline" onClick={() => setShown((n) => n + PAGE * 4)} data-testid="changeset-more">
          Show {Math.min(PAGE * 4, views.length - shown)} more of {views.length - shown}
        </button>
      )}
    </>
  )
}

/** A changeset's place in a running bulk accept. */
type BulkState = 'queued' | 'working' | 'accepted' | 'failed'

/** How many changesets one accept-bulk request carries: small enough to show progress often. */
const BULK_CHUNK = 5
/** Changesets a history filter loads (newest first). */
const LIST_LIMIT = 200
/** Upper bound for loading the whole held queue. */
const HELD_LIMIT = 5000

const BULK_CARD_STYLE: Record<BulkState | 'idle', string> = {
  idle: 'border-border',
  queued: 'border-border',
  working: 'border-primary/60 ring-1 ring-primary/30',
  accepted: 'border-emerald-500/50 opacity-70',
  failed: 'border-rose-500/60',
}

function BulkMarker({ state }: { state: BulkState }) {
  if (state === 'working') {
    return (
      <span className="inline-flex items-center gap-1 text-primary" data-testid="changeset-bulk-working">
        <Loader2 className="h-3 w-3 animate-spin" aria-hidden /> accepting…
      </span>
    )
  }
  if (state === 'accepted') {
    return (
      <span className="inline-flex items-center gap-1 text-emerald-600 dark:text-emerald-400" data-testid="changeset-bulk-accepted">
        <Check className="h-3 w-3" aria-hidden /> accepted
      </span>
    )
  }
  return (
    <span className="inline-flex items-center gap-1 text-rose-600 dark:text-rose-400" data-testid="changeset-bulk-failed">
      <X className="h-3 w-3" aria-hidden /> not accepted
    </span>
  )
}

/** `bulk-<time>-<rand>`: the shape the server generates, so it accepts it as the batch id. */
function newBatchId(): string {
  return `bulk-${new Date().toISOString().replace(/[:.]/g, '-')}-${Math.random().toString(36).slice(2, 8)}`
}

interface BulkProgress {
  total: number
  done: number
  failed: number
  stopping: boolean
}

function ChangeSetCard({
  cs,
  selected,
  onSelect,
  onAccept,
  onReject,
  onRevert,
  revertError,
  loadEntities,
  busy,
  working,
  bulkState,
}: {
  cs: ChangeSet
  selected: boolean
  onSelect: (on: boolean) => void
  onAccept: () => void
  onReject: (note: string) => void
  onRevert: (req: RevertRequest) => void
  /** The server's reason the last revert of this changeset was refused. */
  revertError?: string
  /** Fetch entities by id (names, and the "before" of a held changeset). */
  loadEntities: (ids: string[]) => Promise<Map<string, Entity>>
  busy: boolean
  /** Which of this card's own actions is running, for a spinner on its button. */
  working?: 'accept' | 'reject' | 'revert'
  /** Where this changeset is in a running bulk accept. */
  bulkState?: BulkState
}) {
  const [open, setOpen] = useState(false)
  const [rejecting, setRejecting] = useState(false)
  const [reverting, setReverting] = useState(false)
  const [note, setNote] = useState('')
  const [backToReview, setBackToReview] = useState(false)
  const entitiesQ = useQuery({
    queryKey: ['changesets', 'entities', cs.id, cs.status],
    queryFn: () => loadEntities(idsToFetch(cs)),
    enabled: open,
    staleTime: 60_000,
  })
  const held = cs.status === 'held'
  const applied = cs.status === 'applied' || cs.status === 'accepted'
  const revertable = applied && cs.undo !== undefined && cs.undo !== null
  const conflict = revertError !== undefined && isRevertConflict(revertError)

  return (
    <li
      data-testid="changeset-card"
      data-changeset-id={cs.id}
      data-bulk-state={bulkState}
      aria-busy={bulkState === 'working' || working !== undefined}
      className={`rounded-md border bg-card p-3 transition-colors ${BULK_CARD_STYLE[bulkState ?? 'idle']}`}
    >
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
              {opCount(cs)} {opNoun(cs)}{opCount(cs) === 1 ? '' : 's'} · {ago(cs.createdAt)}
            </span>
            {cs.groupId && <span className="font-mono text-muted-foreground">{cs.groupId}</span>}
            {cs.verification && (
              <span
                className={`rounded-full px-2 py-0.5 font-medium ${VERIFICATION_STYLE[cs.verification.status]}`}
                title={cs.verification.reason}
                data-testid="changeset-verification"
              >
                {cs.verification.status}
              </span>
            )}
            {bulkState && bulkState !== 'queued' && <BulkMarker state={bulkState} />}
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
              <ChangeDetail cs={cs} live={entitiesQ.data ?? new Map()} loading={entitiesQ.isLoading} />
              {cs.verification && <VerificationDetail v={cs.verification} />}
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
            <Button size="xs" onClick={onAccept} disabled={busy} data-testid="changeset-accept">
              {working === 'accept' && <Loader2 className="h-3 w-3 animate-spin" aria-hidden />}
              {working === 'accept' ? 'Accepting…' : 'Accept'}
            </Button>
            <Button size="xs" variant="outline" onClick={() => setRejecting(true)} disabled={busy} data-testid="changeset-reject">
              Reject
            </Button>
          </div>
        )}
        {revertable && !reverting && (
          <div className="flex shrink-0 gap-2">
            <Button size="xs" variant="outline" onClick={() => setReverting(true)} disabled={busy} data-testid="changeset-revert">
              {working === 'revert' && <Loader2 className="h-3 w-3 animate-spin" aria-hidden />}
              {working === 'revert' ? 'Reverting…' : 'Revert'}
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
            {working === 'reject' && <Loader2 className="h-3 w-3 animate-spin" aria-hidden />}
            {working === 'reject' ? 'Rejecting…' : 'Reject'}
          </Button>
          <Button size="xs" variant="ghost" onClick={() => setRejecting(false)}>Cancel</Button>
        </div>
      )}
    </li>
  )
}

function initialScope(): Scope {
  try {
    const want = new URLSearchParams(window.location.search).get('scope')
    return SCOPES.some((sc) => sc.id === want) ? (want as Scope) : 'all'
  } catch {
    return 'all'
  }
}

export function ChangesPanel({ apiClient, system }: { apiClient: ApiClient; system: System }) {
  const queryClient = useQueryClient()
  const [filter, setFilter] = useState<Filter>('held')
  // `?scope=sources` opens on the alignment findings (the dashboard's Align chip links there).
  const [scope, setScope] = useState<Scope>(initialScope)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [reviewer, setReviewer] = useState(loadReviewer)
  const [message, setMessage] = useState<string | null>(null)
  const [revertErrors, setRevertErrors] = useState<Record<string, string>>({})
  const [configOpen, setConfigOpen] = useState(false)
  const [progress, setProgress] = useState<BulkProgress | null>(null)
  const [bulkStates, setBulkStates] = useState<Record<string, BulkState>>({})
  const stopRef = useRef(false)
  const statuses = FILTERS.find((f) => f.id === filter)?.statuses

  const summaryQ = useQuery({
    queryKey: ['changesets', system, 'summary'],
    queryFn: () => apiClient.changesetSummary(),
    refetchInterval: 30_000,
    retry: (n, err) => !(err instanceof ChangesetsUnavailableError) && n < 2,
  })
  // Held is a work queue: load all of it (the summary says how many), so
  // "Select all" covers every held changeset. The history filters show the
  // newest LIST_LIMIT.
  const heldTotal = summaryQ.data?.held ?? 0
  const listLimit = filter === 'held' ? Math.min(Math.max(heldTotal + 50, LIST_LIMIT), HELD_LIMIT) : LIST_LIMIT
  const listQ = useQuery({
    queryKey: ['changesets', system, 'list', filter, scope, listLimit],
    queryFn: () => apiClient.listChangesets({ status: statuses, limit: listLimit, ...(scope === 'sources' ? { source: 'source-alignment' } : {}) }),
    refetchInterval: 30_000,
    enabled: !(summaryQ.error instanceof ChangesetsUnavailableError),
    retry: (n, err) => !(err instanceof ChangesetsUnavailableError) && n < 2,
  })

  const alignQ = useQuery({
    queryKey: ['changesets', system, 'align-settings'],
    queryFn: () => apiClient.getAlignSettings(),
    enabled: !(summaryQ.error instanceof ChangesetsUnavailableError),
    retry: false,
  })

  const by = reviewer.trim() || 'viewer'
  // At most 300 lookups per changeset, 8 at a time; a missing one stays an id.
  const loadEntities = async (ids: string[]) => {
    const out = new Map<string, Entity>()
    const todo = ids.slice(0, 300)
    for (let i = 0; i < todo.length; i += 8) {
      const got = await Promise.all(todo.slice(i, i + 8).map((id) => apiClient.getEntity(id).catch(() => null)))
      got.forEach((e, j) => { if (e) out.set(todo[i + j], e) })
    }
    return out
  }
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

  const saveActions = useMutation({
    mutationFn: (actions: AlignActions) => apiClient.putAlignSettings({ actions }, by),
    onSuccess: () => {
      setMessage('Saved what accepting a finding does; align apply uses it from its next run')
      setConfigOpen(false)
      void queryClient.invalidateQueries({ queryKey: ['changesets', system, 'align-settings'] })
    },
  })

  // A bulk accept goes out BULK_CHUNK changesets per request so the panel can
  // show how far it is; one batch id keeps the parts one bulk accept on the
  // server (and for the evaluation gate, which judges and reverts it whole).
  // Stop ends it after the request in flight; what was accepted stays.
  const bulk = useMutation({
    mutationFn: async (ids: string[]) => {
      const batch = ids.length > 1 ? newBatchId() : undefined
      const results: Array<{ id: string; status: string; error?: string }> = []
      stopRef.current = false
      setMessage(null)
      setBulkStates(Object.fromEntries(ids.map((id) => [id, 'queued' as BulkState])))
      setProgress({ total: ids.length, done: 0, failed: 0, stopping: false })
      for (let i = 0; i < ids.length && !stopRef.current; i += BULK_CHUNK) {
        const part = ids.slice(i, i + BULK_CHUNK)
        setBulkStates((prev) => ({ ...prev, ...Object.fromEntries(part.map((id) => [id, 'working' as BulkState])) }))
        let got: typeof results
        try {
          got = await apiClient.acceptChangesets(part, by, batch)
        } catch (err) {
          got = part.map((id) => ({ id, status: 'error', error: (err as Error).message }))
        }
        results.push(...got)
        const failed = got.filter((r) => r.status !== 'accepted').length
        setBulkStates((prev) => ({ ...prev, ...Object.fromEntries(got.map((r) => [r.id, (r.status === 'accepted' ? 'accepted' : 'failed') as BulkState])) }))
        setProgress((p) => (p ? { ...p, done: p.done + got.length, failed: p.failed + failed } : p))
      }
      return { results, total: ids.length, stopped: stopRef.current }
    },
    onSuccess: ({ results, total, stopped }) => {
      const bad = results.filter((r) => r.status !== 'accepted')
      const head = `${results.length - bad.length} accepted${bad.length ? `, ${bad.length} not` : ''}`
      const tail = stopped ? ` — stopped, ${total - results.length} left in Held` : ''
      const why = bad.length ? `: ${[...new Set(bad.map((b) => b.error ?? b.status))].slice(0, 3).join('; ')}` : ''
      setMessage(`${head}${tail}${why}`)
    },
    onError: (err: Error) => setMessage(err.message),
    onSettled: () => {
      setProgress(null)
      setBulkStates({})
      refresh()
    },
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
  const items = (listQ.data ?? []).filter((c) => scope !== 'graph' || c.kind !== 'source-edit')
  const heldIds = items.filter((c) => c.status === 'held').map((c) => c.id)
  const busy = review.isPending || bulk.isPending || revert.isPending
  const workingOn = (id: string): 'accept' | 'reject' | 'revert' | undefined =>
    review.isPending && review.variables?.id === id ? review.variables.verb
      : revert.isPending && revert.variables?.id === id ? 'revert'
      : undefined

  const alignActions = alignQ.data?.settings.actions ? withDefaults(alignQ.data.settings.actions) : null

  return (
    <AlignActionsContext.Provider value={alignActions}>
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
          <span className="mx-1 h-4 w-px bg-border" aria-hidden />
          {SCOPES.map((sc) => (
            <Button
              key={sc.id}
              size="xs"
              variant={scope === sc.id ? 'secondary' : 'ghost'}
              onClick={() => {
                setScope(sc.id)
                setSelected(new Set())
              }}
              title={sc.id === 'sources' ? 'Edits to Confluence, knowledge packs and code found by source alignment' : sc.id === 'graph' ? 'Changes to this knowledge graph' : undefined}
              data-testid={`changes-scope-${sc.id}`}
            >
              {sc.label}
            </Button>
          ))}
          <div className="ml-auto flex items-center gap-2">
            <Button
              size="xs"
              variant={configOpen ? 'secondary' : 'ghost'}
              onClick={() => { setConfigOpen((o) => !o); saveActions.reset() }}
              title="Settings: what accepting a source-alignment finding does (comment, edit, pull request, issue, change request)"
              aria-label="Settings: what accepting a source-alignment finding does"
              aria-pressed={configOpen}
              data-testid="align-actions-button"
            >
              <Settings className="h-4 w-4" aria-hidden />
            </Button>
            {heldIds.length > 0 && (
              <>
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
                  onClick={() => bulk.mutate(heldIds.filter((id) => selected.has(id)))}
                  data-testid="changes-accept-selected"
                >
                  {progress && <Loader2 className="h-3 w-3 animate-spin" aria-hidden />}
                  {progress ? `Accepting ${progress.done}/${progress.total}…` : `Accept selected (${selected.size})`}
                </Button>
              </>
            )}
          </div>
        </div>
        {progress && (
          <div className="mt-2 flex items-center gap-3" role="status" aria-live="polite" data-testid="changes-bulk-progress">
            <Loader2 className="h-4 w-4 shrink-0 animate-spin text-primary" aria-hidden />
            <div className="min-w-0 flex-1">
              <div className="flex items-baseline justify-between gap-2 text-xs">
                <span className="font-medium">
                  {progress.stopping ? 'Stopping after the current part…' : 'Accepting changesets…'}
                </span>
                <span className="tabular-nums text-muted-foreground" data-testid="changes-bulk-count">
                  {progress.done} of {progress.total}
                  {progress.failed > 0 && <span className="text-rose-600 dark:text-rose-400"> · {progress.failed} not accepted</span>}
                </span>
              </div>
              <Progress
                value={progress.total ? Math.max(4, (progress.done / progress.total) * 100) : 0}
                className="mt-1 h-1.5"
                aria-label="Bulk accept progress"
              />
            </div>
            <Button
              size="xs"
              variant="outline"
              disabled={progress.stopping}
              onClick={() => {
                stopRef.current = true
                setProgress((p) => (p ? { ...p, stopping: true } : p))
              }}
              data-testid="changes-bulk-stop"
            >
              Stop
            </Button>
          </div>
        )}
        {message && !progress && <p className="mt-2 text-xs text-muted-foreground" data-testid="changes-message">{message}</p>}
        {configOpen && !alignQ.isLoading && (
          <AlignActionsConfig
            settings={alignQ.data ?? null}
            onSave={(a) => saveActions.mutate(a)}
            saving={saveActions.isPending}
            error={saveActions.error ? (saveActions.error as Error).message : null}
            onClose={() => setConfigOpen(false)}
          />
        )}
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
        {(listQ.data?.length ?? 0) >= listLimit && (
          <p className="mb-2 text-xs text-muted-foreground" data-testid="changes-truncated">
            Showing the newest {listLimit}.
          </p>
        )}
        <ul className="space-y-2">
          {items.map((cs) => (
            <ChangeSetCard
              key={cs.id}
              cs={cs}
              busy={busy}
              working={workingOn(cs.id)}
              bulkState={bulkStates[cs.id]}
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
              loadEntities={loadEntities}
            />
          ))}
        </ul>
      </div>
    </div>
    </AlignActionsContext.Provider>
  )
}

export default ChangesPanel
