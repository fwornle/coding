import { Fragment, useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'
import { usePolledFetch } from '@/hooks/usePolledFetch'
import { localClock, localDay, localStamp, cn } from '@/lib/utils'
import { DayDivider } from './day-divider'
import { callOf, rowKeyOf, sessionKeyOf, sessionLabelOf, sessionsOf, type SessionSummary, type TaskCalls } from './sessions'
import { SessionMenu } from './session-menu'

/**
 * "Was this call demoted, and if not, why not?" — the ONE view of it, in coding's
 * dashboard and in glass alike (glass builds this file, it does not copy it).
 *
 * The verdict and the reason are computed by the server (rapid-llm-proxy
 * routing-decision.mjs, served as /api/token-usage/decisions by the shared
 * usage-api.mjs — coding's proxy and glass's daemon alike), never re-derived here from attempt_trail: two readings of one
 * trail are how the coding and glass views came to disagree.
 *
 * Top to bottom: what the policy is (standard model, where demoted work goes),
 * one line per agent (how many calls went where, and the largest reason calls
 * stayed), then the calls themselves with one plain reason each. The raw trail
 * is one click away on every row.
 */

export type Verdict = 'demoted' | 'experiment' | 'standard' | 'picked' | 'fallback' | 'failed'

export interface DecisionRow {
  id: number
  timestamp: string
  group: string
  process: string
  routeKey: string
  band: string
  bandSource: string
  provider: string
  model: string
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  latencyMs: number
  verdict: Verdict
  reason: string
  reasonText: string
  detail: string
  requested: 'auto' | 'picked' | ''
  foreground: boolean
  trail: string
  /** the short session name (glass's tmux name) the call came from; '' otherwise */
  session?: string
  /** the raw agent task id — the session a compaction divider groups by */
  taskId?: string
  /** the raw conversation key; '' when unknown */
  conversationKey?: string
  /** 'main' = the agent's own turn; 'side' = an aside such as a compaction summary */
  callKind?: string
  /** the A/B trial the call belongs to (glass ab) */
  trial?: TrialInfo
  /** the call within its trial: number n of the trial's calls so far, and what was measured */
  trialCall?: { n: number; of: number; ttftMs: number | null; toolCalls: number | null; reasoningTokens: number | null }
}

/** glass's ab.mjs trialsByTask */
export interface TrialInfo {
  id: string
  label: string
  variant: string
  trial: number
  trials: number | null
  model: string
  /** passed | failed (the --check), finished (no check), timed out, agent failed, contaminated, running */
  result: string
  /** the agent's run time; null while it runs */
  wallMs: number | null
}

export interface DecisionGroup {
  key: string
  foreground: boolean
  calls: number
  verdicts: Record<Verdict, number>
  topReasons: { code: string; text: string; n: number }[]
}

export interface DecisionsResponse {
  window: { hours: number; since: string }
  /** standardNote: what answers instead when there is no standard model (glass: the agent's own model). */
  policy: { standardModel: string | null; standardNote?: string; offload: boolean; targets: { provider: string; network: string | null }[]; network: string | null } | null
  summary: DecisionGroup[]
  total: number
  /** Every task id the filters leave, over the whole window and whatever session is selected. A proxy may not send it. */
  sessions?: TaskCalls[]
  rows: DecisionRow[]
}

export const VERDICT_ORDER: Verdict[] = ['demoted', 'experiment', 'standard', 'picked', 'fallback', 'failed']

export const VERDICT_LABEL: Record<Verdict, string> = {
  demoted: 'Demoted',
  experiment: 'A/B test',
  standard: 'Standard',
  picked: 'Picked',
  fallback: 'Fallback',
  failed: 'Failed',
}

export const VERDICT_HELP: Record<Verdict, string> = {
  demoted: 'sent to the local cluster',
  experiment: 'a trial of an A/B experiment (glass ab): sent to the model under test, offload does not apply',
  standard: 'the routing decided, and kept the call off the cluster: the standard model (or the agent\u2019s own) answered — see Why',
  picked: 'you decided: a specific model was selected in the agent instead of auto, so the call was never up for demotion',
  fallback: 'meant for the cluster, which could not serve it',
  failed: 'nothing answered',
}

/** Bar and badge colours per verdict (bar fill, badge classes). */
export const VERDICT_STYLE: Record<Verdict, { bar: string; badge: string }> = {
  demoted: { bar: 'bg-emerald-500', badge: 'border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300' },
  experiment: { bar: 'bg-blue-600', badge: 'border-blue-600 bg-blue-600 text-white' },
  standard: { bar: 'bg-slate-400 dark:bg-slate-500', badge: 'border-slate-400/40 bg-slate-500/10 text-slate-700 dark:text-slate-300' },
  picked: { bar: 'bg-sky-500', badge: 'border-sky-500/40 bg-sky-500/10 text-sky-700 dark:text-sky-300' },
  fallback: { bar: 'bg-amber-500', badge: 'border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300' },
  failed: { bar: 'bg-rose-500', badge: 'border-rose-500/40 bg-rose-500/10 text-rose-700 dark:text-rose-300' },
}

export function VerdictBadge({ verdict, className }: { verdict: Verdict; className?: string }) {
  return (
    <Badge variant="outline" title={VERDICT_HELP[verdict]} data-testid={`verdict-${verdict}`}
      className={cn('font-normal', VERDICT_STYLE[verdict].badge, className)}>
      {VERDICT_LABEL[verdict]}
    </Badge>
  )
}

/** One agent's calls as a stacked bar, in verdict order. */
function VerdictBar({ g }: { g: DecisionGroup }) {
  return (
    <div className="flex h-2.5 w-full overflow-hidden rounded-full bg-muted" title={VERDICT_ORDER.map((v) => `${VERDICT_LABEL[v]} ${g.verdicts[v] || 0}`).join(' · ')}>
      {VERDICT_ORDER.map((v) => (g.verdicts[v] ? (
        <div key={v} className={VERDICT_STYLE[v].bar} style={{ width: `${(100 * g.verdicts[v]) / g.calls}%` }} />
      ) : null))}
    </div>
  )
}

/** The sentence a summary line ends with: what most often kept this agent's calls off the cluster. */
/**
 * Where a session's context shrank — an agent compacted (auto or /compact).
 * Context only grows within a session, so a main call carrying well under the
 * previous main call's context (same session) marks a compaction. Side calls
 * (the compaction summary itself), subagents and empty/probe calls are skipped. Rows are newest
 * first; the result maps the first call AFTER the drop to the sizes around it,
 * so the marker renders between that call and the older, larger one.
 */
export const COMPACTION_MIN_DROP = 0.5 // context fell to less than half
export const COMPACTION_MIN_BEFORE = 20_000 // ignore jitter on small contexts
export const COMPACTION_MIN_AFTER = 1_000 // a compacted context still holds the system prompt

export function findCompactions(rows: DecisionRow[]): Map<string, { before: number; after: number }> {
  const out = new Map<string, { before: number; after: number }>()
  const newer = new Map<string, DecisionRow>() // taskId → the next-newer call already seen
  for (const r of rows) {
    const ctx = r.inputTokens + (r.cacheReadTokens || 0)
    // main calls only: side asides (the compaction summary itself) and subagents
    // run in the same session with their own, smaller contexts; tiny probes carry none
    if (!r.taskId || (r.callKind && r.callKind !== 'main') || ctx < COMPACTION_MIN_AFTER) continue
    const n = newer.get(r.taskId)
    if (n) {
      const after = n.inputTokens + (n.cacheReadTokens || 0)
      if (ctx >= COMPACTION_MIN_BEFORE && after < ctx * COMPACTION_MIN_DROP) out.set(rowKeyOf(n), { before: ctx, after })
    }
    newer.set(r.taskId, r)
  }
  return out
}

/**
 * One background per session, light and dark. Six hues far apart on the wheel: at
 * a row's low opacity, neighbours such as violet and fuchsia read as one colour.
 */
const SESSION_TINTS = [
  'bg-blue-500/10 dark:bg-blue-400/15',
  'bg-amber-500/10 dark:bg-amber-400/15',
  'bg-emerald-500/10 dark:bg-emerald-400/15',
  'bg-rose-500/10 dark:bg-rose-400/15',
  'bg-violet-500/10 dark:bg-violet-400/15',
  'bg-lime-500/10 dark:bg-lime-400/15',
]
const SESSION_DOTS = ['bg-blue-500', 'bg-amber-500', 'bg-emerald-500', 'bg-rose-500', 'bg-violet-500', 'bg-lime-500']

/** The hue a session id prefers: stable for the id. */
const preferredTint = (key: string) => {
  let h = 0
  for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) >>> 0
  return h % SESSION_TINTS.length
}

/**
 * The tint of each session shown together (`keys`, most called first). A session
 * keeps its preferred hue unless one listed before it has it; then it takes the
 * next free one, so up to six sessions never share a colour. Past six, hues repeat.
 */
export function assignSessionTints(keys: readonly string[]): Map<string, number> {
  const out = new Map<string, number>()
  const taken = new Set<number>()
  for (const key of keys) {
    let i = preferredTint(key)
    if (taken.size < SESSION_TINTS.length) while (taken.has(i)) i = (i + 1) % SESSION_TINTS.length
    taken.add(i)
    out.set(key, i)
  }
  return out
}
const tintClass = (tints: Map<string, number>, key: string) => SESSION_TINTS[tints.get(key) ?? preferredTint(key)]
const dotClass = (tints: Map<string, number>, key: string) => SESSION_DOTS[tints.get(key) ?? preferredTint(key)]

/** A trial's row: blue whatever its session, with a bar at its left edge. */
const EXPERIMENT_ROW = 'bg-blue-600/15 dark:bg-blue-500/20 shadow-[inset_3px_0_0_#2563eb]'

function CompactionDivider({ before, after, session, colSpan }: { before: number; after: number; session: string; colSpan: number }) {
  return (
    <tr data-testid="compaction-divider" aria-label="context compacted">
      <td colSpan={colSpan} className="py-1 pl-2 text-[11px] font-medium text-amber-600 dark:text-amber-400 border-t border-dashed border-amber-500/60"
        title="The session's context shrank between these two calls — the agent compacted its history (automatically or via /compact).">
        ⟲ context compacted{session && <> · {session}</>} · {fmtTokens(before)} → {fmtTokens(after)}
      </td>
    </tr>
  )
}

export function topBlocker(g: DecisionGroup): string {
  const r = g.topReasons[0]
  if (!r) return g.verdicts.demoted ? 'every candidate call was demoted' : ''
  return `${r.text} (${r.n})`
}

/** The trail, indented; as stored when it is not JSON. */
const prettyTrail = (t: string) => {
  if (!t) return 'no trail: the first provider answered and nothing was skipped'
  try { return JSON.stringify(JSON.parse(t), null, 2) } catch { return t }
}

const RESULT_STYLE: Record<string, string> = {
  passed: 'text-emerald-700 dark:text-emerald-400',
  failed: 'text-red-700 dark:text-red-400',
  'timed out': 'text-red-700 dark:text-red-400',
  'agent failed': 'text-red-700 dark:text-red-400',
}

/** The trial's result; "check" says what passed or failed. */
function TrialResult({ result }: { result: string }) {
  const checked = result === 'passed' || result === 'failed'
  return <span className={cn('font-medium', RESULT_STYLE[result])}>{checked ? `check ${result}` : result}</span>
}

/** Why a trial's row is there, told apart from its neighbours: which call of which trial. How the trial ended is on its TrialRow. */
function TrialWhy({ t, call }: { t: TrialInfo; call: DecisionRow['trialCall'] }) {
  return (
    <>
      {t.label || t.id} · {t.variant}
      <span className="text-muted-foreground"> · trial {t.trial}{t.trials ? `/${t.trials}` : ''}{call && ` · call ${call.n}/${call.of}`}</span>
    </>
  )
}

/**
 * The rows with each A/B trial once, as its newest call: what the API sends for
 * `trials=collapsed`, done here too for a proxy that does not know it. Rows are newest first.
 */
export function collapseTrials(rows: DecisionRow[]): DecisionRow[] {
  const seen = new Set<string>()
  return rows.filter((r) => {
    if (!r.trial || !r.taskId) return true
    if (seen.has(r.taskId)) return false
    seen.add(r.taskId)
    return true
  })
}

/** A trial, one row for all its calls, with its result: that is the verdict on the trial, not on any one call. */
function TrialRow({ r, t, open, onToggle, compact }: { r: DecisionRow; t: TrialInfo; open: boolean; onToggle: () => void; compact: boolean }) {
  return (
    <tr data-testid="trial-row" aria-expanded={open} onClick={onToggle} title={`click to ${open ? 'hide' : 'show'} the trial's calls`}
      className={cn('cursor-pointer border-t border-border/50 hover:bg-blue-600/25', EXPERIMENT_ROW)}>
      <td className="py-1 pl-2 pr-2 whitespace-nowrap text-muted-foreground" title={localStamp(r.timestamp)}>
        <span className="mr-1 inline-block w-2.5">{open ? '▾' : '▸'}</span>{localClock(r.timestamp, { date: true })}
      </td>
      <td className="py-1 pr-2 whitespace-nowrap">{r.group}</td>
      {!compact && <td className="py-1 pr-2">—</td>}
      {!compact && <td className="py-1 pr-2">—</td>}
      <td className="py-1 pr-2"><VerdictBadge verdict={r.verdict} /></td>
      <td className="py-1 pr-2 font-mono whitespace-nowrap" title="the model under test">{t.model || r.model}</td>
      <td className="py-1 pr-2" colSpan={compact ? 1 : 3}>
        <a className="text-blue-700 underline dark:text-blue-400" href={`#/ab?id=${encodeURIComponent(t.id)}`} onClick={(e) => e.stopPropagation()}>{t.label || t.id}</a>
        {' · '}{t.variant}<span className="text-muted-foreground"> · trial {t.trial}{t.trials ? `/${t.trials}` : ''} · </span>
        <TrialResult result={t.result} />
        <span className="text-muted-foreground">
          {r.trialCall && ` · ${count(r.trialCall.of, 'call')}`}{t.wallMs != null && ` · agent ran ${fmtDuration(t.wallMs)}`}
        </span>
      </td>
    </tr>
  )
}

const fmtDuration = (ms: number) => (ms >= 120_000 ? `${(ms / 60_000).toFixed(1)} min` : `${(ms / 1000).toFixed(1)} s`)
const count = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`

/** A trial call's details: no router chose for it, so there is a trial to show and no trail. */
function TrialDetail({ r, t }: { r: DecisionRow; t: TrialInfo }) {
  const c = r.trialCall
  const measured = [
    c?.ttftMs != null && `first token after ${(c.ttftMs / 1000).toFixed(1)} s`,
    c?.toolCalls != null && count(c.toolCalls, 'tool call'),
    Boolean(c?.reasoningTokens) && `${fmtTokens(c!.reasoningTokens!)} thinking tokens`,
  ].filter(Boolean).join(' · ')
  const lines: [string, ReactNode][] = [
    ['Experiment', <>{t.label && <>{t.label} · </>}<a className="font-mono text-blue-700 underline dark:text-blue-400" href={`#/ab?id=${encodeURIComponent(t.id)}`}>{t.id}</a></>],
    ['Trial', <>{t.trial}{t.trials && ` of ${t.trials}`} · {t.variant} · <TrialResult result={t.result} />{t.wallMs != null && ` · agent ran ${fmtDuration(t.wallMs)}`}</>],
    ['Model', <><span className="font-mono">{t.model || '—'}</span> under test · <span className="font-mono">{r.model}</span> answered</>],
    ['This call', <>{c && `${c.n} of ${c.of}`}{measured && ` · ${measured}`}</>],
    ['Session', <span className="font-mono">{r.taskId}</span>],
  ]
  return (
    <dl className="grid grid-cols-[80px_1fr] gap-x-3 gap-y-0.5 text-[11px]" data-testid="decisions-trial">
      {lines.map(([k, v]) => <Fragment key={k}><dt className="text-muted-foreground">{k}</dt><dd>{v}</dd></Fragment>)}
    </dl>
  )
}

const fmtTokens = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k` : String(n || 0))

export function RoutingDecisions({ endpoint, hours = 24, title = 'Demotion decisions', compact = false, windowControl }: {
  /** The decisions API: `${proxyBase}/api/token-usage/decisions` (coding) or `/api/token-usage/decisions` (glass). */
  endpoint: string
  /** The range to show; 'all' (coding) or 0 (glass) is every recorded call. */
  hours?: number | string
  title?: string
  /** A side panel: summary lines and the last few calls only. */
  compact?: boolean
  /** What picks `hours`, shown beside the title in place of the window's name. */
  windowControl?: ReactNode
}) {
  const [data, setData] = useState<DecisionsResponse | null>(null)
  const [err, setErr] = useState('')
  const [agent, setAgent] = useState('')
  const [verdict, setVerdict] = useState<Verdict | ''>('')
  const [kind, setKind] = useState<'fg' | 'bg' | 'all'>('fg')
  const [session, setSession] = useState('')
  // The sessions to choose from. Without the API's own list they come from the rows,
  // which are one session's alone while it is selected: the list before is then kept.
  const [sessions, setSessions] = useState<SessionSummary[]>([])
  const [open, setOpen] = useState<string | null>(null)
  // The trial whose calls are shown under its row, and those calls once loaded.
  const [openTrial, setOpenTrial] = useState('')
  const [trialCalls, setTrialCalls] = useState<{ taskId: string; rows: DecisionRow[]; total: number; error?: string } | null>(null)

  const range = hours === 'all' || hours === 0 ? 'all' : String(Number(hours) || 24)
  const fetcher = useCallback(async () => {
    const q = new URLSearchParams({ hours: range, limit: compact ? '12' : '200', kind })
    if (agent) q.set('agent', agent)
    if (verdict) q.set('verdict', verdict)
    if (session) q.set('session', session)
    else q.set('trials', 'collapsed') // one trial's calls would fill the whole list
    // Claude Code turns can never be demoted: one summary line says so, and they
    // stay out of the call list unless that line is clicked.
    if (agent !== 'claude') q.set('except', 'transport')
    try {
      const r = await fetch(`${endpoint}?${q}`)
      const j = await r.json()
      if (!r.ok) throw new Error(j?.error || `HTTP ${r.status}`)
      setData(j); setErr('')
      if (j.sessions || !session) setSessions(sessionsOf(j.sessions ?? (j.rows || []).map(callOf)))
    } catch (e) {
      setErr(String((e as Error).message || e))
    }
  }, [endpoint, range, agent, verdict, kind, session, compact])
  // At once on mount and on every filter change (the fetcher changes with them);
  // the poll only refreshes after that.
  useEffect(() => { void fetcher() }, [fetcher])
  usePolledFetch(fetcher, { intervalMs: 30_000 })

  // With the list, so that a running trial's calls keep up with it.
  useEffect(() => {
    if (!openTrial) return undefined
    let alive = true
    const q = new URLSearchParams({ hours: range, limit: '1000', session: openTrial })
    fetch(`${endpoint}?${q}`)
      .then(async (r) => { const j = await r.json(); if (!r.ok) throw new Error(j?.error || `HTTP ${r.status}`); return j as DecisionsResponse })
      .then((j) => { if (alive) setTrialCalls({ taskId: openTrial, rows: j.rows, total: j.total }) })
      .catch((e) => { if (alive) setTrialCalls({ taskId: openTrial, rows: [], total: 0, error: String((e as Error).message || e) }) })
    return () => { alive = false }
  }, [endpoint, range, openTrial, data])

  // The list: a trial as one row, and under it its calls when it is opened or is the selected session.
  const lines = useMemo(() => {
    const rows = data?.rows || []
    return collapseTrials(rows).flatMap((r): { r: DecisionRow; head?: boolean }[] => {
      if (!r.trial || !r.taskId) return [{ r }]
      const calls = session ? rows.filter((c) => c.taskId === r.taskId)
        : openTrial === r.taskId && trialCalls?.taskId === r.taskId ? trialCalls.rows : []
      return [{ r, head: true }, ...calls.map((c) => ({ r: c }))]
    })
  }, [data, openTrial, trialCalls, session])
  const compactions = useMemo(() => findCompactions(lines.filter((l) => !l.head).map((l) => l.r)), [lines])
  const groups = useMemo(() => (data?.summary || []).filter((g) => kind === 'all' || (kind === 'fg' ? g.foreground : !g.foreground)), [data, kind])
  // The sessions with rows on the page pick their hue first, so those stay apart.
  const tints = useMemo(() => {
    const listed = sessionsOf((data?.rows || []).map(callOf)).map((x) => x.key)
    return assignSessionTints([...new Set([...listed, ...sessions.map((x) => x.key)])])
  }, [data, sessions])
  const p = data?.policy

  return (
    <Card data-testid="routing-decisions">
      <CardHeader className="pb-2">
        <CardTitle className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-base">
          <span>{title}</span>
          {windowControl
            ? <div className="self-center font-normal">{windowControl}</div>
            : <span className="text-xs font-normal text-muted-foreground">{range === 'all' ? 'all time' : `last ${range}h`}</span>}
        </CardTitle>
        {p && (
          <p className="text-xs text-muted-foreground" data-testid="decisions-policy">
            Not demoted → {p.standardModel
              ? <>standard model <span className="font-mono text-foreground">{p.standardModel}</span></>
              : <span className="text-foreground">{p.standardNote || 'the route\u2019s band model'}</span>}
            {' · '}demotes to{' '}
            {p.offload && p.targets.length
              ? p.targets.map((t, i) => (
                <Fragment key={t.provider}>{i > 0 && ', '}<span className="font-mono text-foreground">{t.provider}</span>{t.network && ` (${t.network})`}</Fragment>
              ))
              : <span className="text-foreground">nothing — offload off</span>}
            {p.network && <> · this machine: {p.network}</>}
          </p>
        )}
      </CardHeader>
      <CardContent className="space-y-3">
        {err && <div className="text-xs text-amber-600 dark:text-amber-400" data-testid="decisions-error">decisions unavailable — {err}</div>}

        {!compact && (
          <div className="flex flex-wrap items-center gap-2 text-xs">
            {(['fg', 'bg', 'all'] as const).map((k) => (
              <button key={k} type="button" onClick={() => setKind(k)} data-testid={`decisions-kind-${k}`}
                className={cn('rounded-md border px-2 py-0.5', kind === k ? 'bg-primary text-primary-foreground' : 'hover:bg-muted')}>
                {k === 'fg' ? 'Agent turns' : k === 'bg' ? 'Background' : 'All'}
              </button>
            ))}
            <span className="mx-1 h-4 w-px bg-border" />
            {VERDICT_ORDER.filter((v) => v !== 'experiment' || verdict === v || groups.some((g) => g.verdicts.experiment)).map((v) => (
              <button key={v} type="button" onClick={() => setVerdict(verdict === v ? '' : v)} title={VERDICT_HELP[v]}
                className={cn('rounded-md border px-2 py-0.5', verdict === v ? VERDICT_STYLE[v].badge : 'hover:bg-muted')}>
                <span className={cn('mr-1 inline-block h-2 w-2 rounded-full', VERDICT_STYLE[v].bar)} />{VERDICT_LABEL[v]}
              </button>
            ))}
            {sessions.length > 0 && <span className="mx-1 h-4 w-px bg-border" />}
            {/* Selecting a session keeps only its rows, so the list reads the way that session ran. */}
            {sessions.length > 0 && <SessionMenu sessions={sessions} value={session} onChange={setSession} dot={(key) => dotClass(tints, key)} />}
            {(agent || verdict || session) && (
              <button type="button" className="text-muted-foreground underline" onClick={() => { setAgent(''); setVerdict(''); setSession('') }}>clear</button>
            )}
          </div>
        )}

        <div className="space-y-2" data-testid="decisions-summary">
          {groups.length === 0 && data && <div className="text-xs text-muted-foreground">No calls in this window.</div>}
          {groups.map((g) => (
            <button key={g.key} type="button" data-testid={`decisions-group-${g.key}`}
              onClick={() => setAgent(agent === g.key ? '' : g.key)}
              className={cn('grid w-full grid-cols-[90px_1fr] items-center gap-x-3 gap-y-1 rounded-md px-2 py-1.5 text-left text-xs hover:bg-muted/60',
                agent === g.key && 'bg-muted')}>
              <span className="font-medium">{g.key}</span>
              <VerdictBar g={g} />
              <span className="text-muted-foreground">{g.calls} calls</span>
              <span className="flex flex-wrap gap-x-3 gap-y-0.5">
                {VERDICT_ORDER.filter((v) => g.verdicts[v]).map((v) => (
                  <span key={v}><span className={cn('mr-1 inline-block h-2 w-2 rounded-full', VERDICT_STYLE[v].bar)} />{g.verdicts[v]} {VERDICT_LABEL[v].toLowerCase()}</span>
                ))}
                {topBlocker(g) && <span className="text-muted-foreground" data-testid={`decisions-blocker-${g.key}`}>· top reason not demoted: {topBlocker(g)}</span>}
              </span>
            </button>
          ))}
        </div>

        {data && data.rows.length > 0 && (
          <div className="overflow-x-auto">
            <table className="w-full text-xs" data-testid="decisions-table">
              <thead>
                <tr className="text-left text-[11px] text-muted-foreground">
                  <th className="py-1 pl-2 pr-2 font-normal">Time</th>
                  <th className="py-1 pr-2 font-normal">Agent</th>
                  {!compact && <th className="py-1 pr-2 font-normal" title="auto = proxy-auto; picked = a model chosen in the agent">Asked</th>}
                  {!compact && <th className="py-1 pr-2 font-normal" title="the band, and who decided it">Band</th>}
                  <th className="py-1 pr-2 font-normal">Verdict</th>
                  <th className="py-1 pr-2 font-normal">Answered by</th>
                  <th className="py-1 pr-2 font-normal">Why</th>
                  {!compact && <th className="py-1 pr-2 text-right font-normal">In / out</th>}
                  {!compact && <th className="py-1 text-right font-normal">Time</th>}
                </tr>
              </thead>
              <tbody>
                {lines.map(({ r, head }, i) => {
                  const newDay = (i === 0 || localDay(lines[i - 1].r.timestamp) !== localDay(r.timestamp))
                    && <DayDivider ts={r.timestamp} colSpan={compact ? 5 : 9} className="pl-2" />
                  if (head) {
                    const isOpen = Boolean(session) || openTrial === r.taskId
                    const loaded = trialCalls?.taskId === r.taskId ? trialCalls : null
                    const note = session || !isOpen ? '' : !loaded ? 'loading the calls…'
                      : loaded.error ? `calls unavailable — ${loaded.error}`
                        : loaded.rows.length < loaded.total ? `newest ${loaded.rows.length} of ${loaded.total} calls` : ''
                    return (
                      <Fragment key={`trial ${r.taskId}`}>
                        {newDay}
                        <TrialRow r={r} t={r.trial!} open={isOpen} onToggle={() => (session ? setSession('') : setOpenTrial(isOpen ? '' : r.taskId!))} compact={compact} />
                        {note && <tr className={EXPERIMENT_ROW}><td colSpan={compact ? 5 : 9} className="py-1 pl-6 text-[11px] text-muted-foreground">{note}</td></tr>}
                      </Fragment>
                    )
                  }
                  const sKey = sessionKeyOf(r)
                  const rKey = rowKeyOf(r)
                  // the session, or the id a call outside any session came with; the agent is named before it
                  const from = (sessionLabelOf(r) || r.taskId || '').replace(`${r.group} · `, '')
                  return (
                  <Fragment key={rKey}>
                    {newDay}
                    <tr
                      className={open === rKey
                        ? 'cursor-pointer border-t border-border/50 bg-primary/10 shadow-[inset_3px_0_0_hsl(var(--primary))]'
                        : cn('cursor-pointer border-t border-border/50 hover:bg-muted/40', r.verdict === 'experiment' ? EXPERIMENT_ROW : sKey && tintClass(tints, sKey))}
                      onClick={() => setOpen(open === rKey ? null : rKey)}
                      title={`click ${open === rKey ? 'to close' : 'for'} the ${r.trial ? 'details' : 'trail'}`}
                      aria-expanded={open === rKey}
                      data-testid="decisions-row">
                      <td className="py-1 pl-2 pr-2 whitespace-nowrap text-muted-foreground" title={localStamp(r.timestamp)}>{r.trial && <span className="inline-block w-3.5" />}{localClock(r.timestamp, { date: true })}</td>
                      <td className="py-1 pr-2 whitespace-nowrap" data-testid="decisions-agent">{r.group}{from && <span className="text-muted-foreground" title={r.taskId}> · {from}</span>}</td>
                      {!compact && <td className="py-1 pr-2">{r.requested || '—'}</td>}
                      {!compact && <td className="py-1 pr-2 whitespace-nowrap">{r.band || '—'}{r.bandSource && <span className="text-muted-foreground"> · {r.bandSource.split(' ')[0]}</span>}</td>}
                      <td className="py-1 pr-2"><VerdictBadge verdict={r.verdict} /></td>
                      <td className="py-1 pr-2 font-mono whitespace-nowrap">{r.model}<span className="text-muted-foreground"> · {r.provider}</span></td>
                      <td className="py-1 pr-2" data-testid="decisions-why"
                        title={r.reason === 'too_slow'
                          ? "A turn's first call is kept when its cold prefill on the cluster would use more than 80% of the band's answer budget; the other 20% is left for the first tokens and the network, so the call cannot time out there and be forwarded anyway."
                          : undefined}>
                        {r.trial ? <TrialWhy t={r.trial} call={r.trialCall} /> : r.reasonText || (r.verdict === 'demoted' ? '—' : '')}
                        {r.reason === 'too_slow' && <span className="ml-1 cursor-help text-muted-foreground" aria-label="why 80%">ⓘ</span>}
                      </td>
                      {!compact && <td className="py-1 pr-2 text-right whitespace-nowrap">{fmtTokens(r.inputTokens + (r.cacheReadTokens || 0))} / {fmtTokens(r.outputTokens)}</td>}
                      {!compact && <td className="py-1 text-right whitespace-nowrap">{(r.latencyMs / 1000).toFixed(1)}s</td>}
                    </tr>
                    {open === rKey && (
                      <tr className="bg-primary/5 shadow-[inset_3px_0_0_hsl(var(--primary))]">
                        <td colSpan={compact ? 5 : 9} className="px-2 py-1.5">
                          {r.trial ? <TrialDetail r={r} t={r.trial} /> : <div className="text-[11px] text-muted-foreground">route <span className="font-mono">{r.routeKey || r.process}</span> · band source {r.bandSource || '—'}{r.taskId && <> · task <span className="font-mono">{r.taskId}</span></>}</div>}
                          {(!r.trial || r.trail) && <pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap break-all text-[11px]">{prettyTrail(r.trail)}</pre>}
                        </td>
                      </tr>
                    )}
                    {compactions.has(rKey) && (
                      <CompactionDivider before={compactions.get(rKey)!.before} after={compactions.get(rKey)!.after} session={sessionLabelOf(r)} colSpan={compact ? 5 : 9} />
                    )}
                  </Fragment>
                  )
                })}
              </tbody>
            </table>
            {data.total > data.rows.length && (
              <div className="pt-1 text-[11px] text-muted-foreground">newest {data.rows.length} of {data.total}</div>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  )
}
