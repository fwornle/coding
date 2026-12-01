import { useEffect, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { Badge } from '@/components/ui/badge'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { cn } from '@/lib/utils'

// `glass ab` experiments (lib/glass/ab.mjs): the list, one experiment's
// comparison per variant, and its trials, each linking to its session.
// Read-only: experiments are started from the terminal (`glass ab run`).

const POLL_MS = 5_000

interface VariantSpec { label: string; provider: string; model: string }

interface Summary {
  id: string
  label: string
  agent: string
  status: string
  created_at: string
  finished_at: string | null
  repeats: number
  check: boolean
  before_trial?: boolean
  variants: VariantSpec[]
  trials: number
  planned: number
}

interface VariantRow extends VariantSpec {
  models: string[]
  trials: number
  planned: number
  agent_failures: number
  unmeasured: number
  contaminated?: number
  checked: number
  passed: number
  pass_rate: number | null
  wall_ms: { mean: number | null; sd: number | null }
  latency_ms: { p50: number | null; p95: number | null }
  ttft_ms: { p50: number | null; n: number }
  per_trial: Record<'input' | 'output' | 'reasoning' | 'cache_read' | 'calls' | 'tool_calls' | 'turns', number | null>
}

interface Trial {
  n: number
  round: number
  variant: string
  task_id: string | null
  started_at: string | null
  ended_at?: string | null
  total_ms?: number | null
  wall_ms: number | null
  agent_exit: number | null
  timed_out: boolean
  error: string | null
  agent_failed: boolean
  before_trial?: { exit: number | null; wall_ms: number | null; timed_out: boolean; passed: boolean } | null
  check: { exit: number | null; passed: boolean; timed_out: boolean; wall_ms?: number | null } | null
  output_tps?: number | null
  contaminated?: boolean | null
  leak_hits?: { kind: 'term' | 'file'; term?: number; file?: string; windows?: number; weak?: boolean }[]
  calls: number
  models: string[]
  input: number
  output: number
  reasoning: number
  tool_calls: number | null
  latency_p50_ms: number | null
  ttft_p50_ms: number | null
}

interface Report {
  id: string
  label: string
  agent: string
  prompt: string
  check: string | null
  before_trial?: string | null
  kept_out?: { exclude: string[]; confine: boolean; confine_unavailable?: string | null; box?: { image: string; volume: string | null } | null; leak_terms: number; leak_files: string[] } | null
  repo: string
  repeats: number
  seed: number
  status: string
  created_at: string
  variants: VariantRow[]
  trials: Trial[]
  timeout_s?: number | null
  current?: Current | null
  progress?: { done: number; planned: number; trial_ms: number | null; remaining_ms: number | null }
  advice?: { key: string; text: string }[]
}

interface Current {
  n: number
  round: number
  variant: string
  phase: 'preparing' | 'copying' | 'before-trial' | 'agent' | 'check'
  started_at: string
  phase_at: string
  task_id: string | null
  calls: number
  input: number
  output: number
  last_call_at: string | null
  output_tps: number | null
}

const dash = '—'
const fmtMs = (ms: number | null | undefined) =>
  ms === null || ms === undefined ? dash : ms >= 10_000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms)} ms`
const fmtN = (x: number | null | undefined, digits = 0) =>
  x === null || x === undefined ? dash : x.toLocaleString(undefined, { maximumFractionDigits: digits, minimumFractionDigits: digits })
const fmtPct = (x: number | null) => (x === null ? dash : `${Math.round(x * 100)} %`)
const target = (v: VariantSpec) => `${v.provider ? `${v.provider}/` : ''}${v.model}`

function StatusBadge({ status }: { status: string }) {
  const tone = status === 'running' ? 'default' : status === 'done' ? 'secondary' : 'outline'
  return <Badge variant={tone} className="text-xs">{status}</Badge>
}

const METRICS: Array<{ name: string; value: (v: VariantRow) => number | null; show: (v: VariantRow) => string; better?: 'lower' | 'higher'; hint?: string }> = [
  { name: 'pass rate', value: (v) => v.pass_rate, show: (v) => (v.checked ? `${fmtPct(v.pass_rate)} (${v.passed}/${v.checked})` : dash), better: 'higher', hint: 'the --check command’s exit code: tests, or a judge it calls' },
  { name: 'agent failures', value: (v) => v.agent_failures, show: (v) => String(v.agent_failures), better: 'lower', hint: 'non-zero exit, timeout or an agent that did not start' },
  { name: 'wall time', value: (v) => v.wall_ms.mean, show: (v) => (v.wall_ms.mean === null ? dash : `${fmtMs(v.wall_ms.mean)}${v.wall_ms.sd === null ? '' : ` ± ${fmtMs(v.wall_ms.sd)}`}`), better: 'lower', hint: 'mean ± sd of the agent run, per trial' },
  { name: 'call latency p50', value: (v) => v.latency_ms.p50, show: (v) => fmtMs(v.latency_ms.p50), better: 'lower', hint: 'request to last byte, over all calls' },
  { name: 'call latency p95', value: (v) => v.latency_ms.p95, show: (v) => fmtMs(v.latency_ms.p95), better: 'lower' },
  { name: 'time to first token p50', value: (v) => v.ttft_ms.p50, show: (v) => (v.ttft_ms.n ? fmtMs(v.ttft_ms.p50) : dash), better: 'lower', hint: 'streamed calls only' },
  { name: 'tokens in / trial', value: (v) => v.per_trial.input, show: (v) => fmtN(v.per_trial.input), better: 'lower', hint: 'fresh input; cache reads below' },
  { name: 'cache read / trial', value: (v) => v.per_trial.cache_read, show: (v) => fmtN(v.per_trial.cache_read) },
  { name: 'tokens out / trial', value: (v) => v.per_trial.output, show: (v) => fmtN(v.per_trial.output), better: 'lower' },
  { name: 'of which reasoning', value: (v) => v.per_trial.reasoning, show: (v) => fmtN(v.per_trial.reasoning), hint: 'as the server reports it; 0 where it does not (llama.cpp)' },
  { name: 'calls / trial', value: (v) => v.per_trial.calls, show: (v) => fmtN(v.per_trial.calls, 1), better: 'lower' },
  { name: 'tool calls / trial', value: (v) => v.per_trial.tool_calls, show: (v) => fmtN(v.per_trial.tool_calls, 1) },
  { name: 'turns / trial', value: (v) => v.per_trial.turns, show: (v) => fmtN(v.per_trial.turns, 1), better: 'lower', hint: 'calls of the agent’s own loop (with tools)' },
]

// Metric rows of the comparison. The best value is emphasised only where "better"
// has a direction and every variant has a value that is not all the same.
function best(variants: VariantRow[], m: (typeof METRICS)[number]): number | null {
  const vals = variants.map(m.value)
  if (!m.better || variants.length < 2 || vals.some((x) => x === null)) return null
  const nums = vals as number[]
  if (new Set(nums).size === 1) return null
  return m.better === 'higher' ? Math.max(...nums) : Math.min(...nums)
}

function Comparison({ report }: { report: Report }) {
  return (
    <Table data-testid="ab-comparison">
      <TableHeader>
        <TableRow>
          <TableHead />
          {report.variants.map((v) => (
            <TableHead key={v.label} className="text-right">
              <div className="font-medium text-foreground">{v.label}</div>
              <div className="font-mono text-xs text-muted-foreground">{target(v)}</div>
            </TableHead>
          ))}
        </TableRow>
      </TableHeader>
      <TableBody>
        <TableRow>
          <TableCell className="text-xs text-muted-foreground" title="the model the calls' rows name — does each variant really run where you pointed it?">answered by</TableCell>
          {report.variants.map((v) => (
            <TableCell key={v.label} className={cn('text-right font-mono text-xs', v.models.length > 1 && 'text-destructive')}>
              {v.models.length ? v.models.join(', ') : dash}
            </TableCell>
          ))}
        </TableRow>
        <TableRow>
          <TableCell className="text-xs text-muted-foreground">trials</TableCell>
          {report.variants.map((v) => (
            <TableCell key={v.label} className="text-right font-mono text-xs">
              {v.trials}{v.trials < v.planned ? ` of ${v.planned}` : ''}
              {v.unmeasured ? <span className="text-destructive" title="trials with no measured call"> · {v.unmeasured} unmeasured</span> : null}
              {v.contaminated ? <span className="text-destructive" title="trials whose model was sent what --leak-term/--leak-file name; not in the pass rate"> · {v.contaminated} contaminated</span> : null}
            </TableCell>
          ))}
        </TableRow>
        {METRICS.map((m) => {
          const top = best(report.variants, m)
          return (
            <TableRow key={m.name}>
              <TableCell className="text-xs text-muted-foreground" title={m.hint}>{m.name}</TableCell>
              {report.variants.map((v) => (
                <TableCell key={v.label} className={cn('text-right font-mono text-xs', top !== null && m.value(v) === top && 'font-semibold text-foreground')}>
                  {m.show(v)}
                </TableCell>
              ))}
            </TableRow>
          )
        })}
      </TableBody>
    </Table>
  )
}

function agentCell(t: Trial) {
  if (t.before_trial && !t.before_trial.passed) return <span className="text-destructive" title={t.error ?? 'before-trial failed'}>skipped</span>
  if (t.error) return <span className="text-destructive" title={t.error}>error</span>
  if (t.timed_out) return <span className="text-destructive">timeout</span>
  if (t.agent_exit === null) return dash
  return <span className={cn(t.agent_exit !== 0 && 'text-destructive')}>exit {t.agent_exit}</span>
}

function leakHits(t: Trial): string {
  return (t.leak_hits ?? []).filter((h) => !h.weak).map((h) => (h.kind === 'term' ? `leak term ${h.term}` : `${h.file} (${h.windows} passages)`)).join(', ')
}

function checkCell(t: Trial) {
  if (t.contaminated) return <Badge variant="destructive" className="text-xs" title={`its model was sent ${leakHits(t)} — not in the pass rate`}>void (leak)</Badge>
  if (!t.check) return dash
  if (t.check.passed) return <Badge variant="secondary" className="text-xs">pass</Badge>
  return <Badge variant="destructive" className="text-xs">{t.check.timed_out ? 'timeout' : `fail ${t.check.exit ?? ''}`}</Badge>
}

function Trials({ report }: { report: Report }) {
  return (
    <Table data-testid="ab-trials">
      <TableHeader>
        <TableRow>
          <TableHead>#</TableHead>
          <TableHead>Round</TableHead>
          <TableHead>Variant</TableHead>
          <TableHead>Agent</TableHead>
          <TableHead>Check</TableHead>
          <TableHead className="text-right">Wall</TableHead>
          <TableHead className="text-right">Calls</TableHead>
          <TableHead className="text-right">In</TableHead>
          <TableHead className="text-right">Out</TableHead>
          <TableHead className="text-right">Tools</TableHead>
          <TableHead className="text-right">TTFT p50</TableHead>
          <TableHead>Session</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {report.trials.map((t) => (
          <TableRow key={t.n} data-trial={t.n}>
            <TableCell className="font-mono text-xs">{t.n}</TableCell>
            <TableCell className="font-mono text-xs text-muted-foreground">{t.round}</TableCell>
            <TableCell className="text-xs">{t.variant}</TableCell>
            <TableCell className="text-xs">{agentCell(t)}</TableCell>
            <TableCell className="text-xs">{checkCell(t)}</TableCell>
            <TableCell className="text-right font-mono text-xs">{fmtMs(t.wall_ms)}</TableCell>
            <TableCell className={cn('text-right font-mono text-xs', !t.calls && 'text-destructive')}>{t.calls}</TableCell>
            <TableCell className="text-right font-mono text-xs">{fmtN(t.input)}</TableCell>
            <TableCell className="text-right font-mono text-xs">{fmtN(t.output)}</TableCell>
            <TableCell className="text-right font-mono text-xs">{t.tool_calls ?? dash}</TableCell>
            <TableCell className="text-right font-mono text-xs">{fmtMs(t.ttft_p50_ms)}</TableCell>
            <TableCell className="text-xs">
              {t.task_id
                ? <Link to={`/sessions?task=${encodeURIComponent(t.task_id)}`} className="font-mono text-primary hover:underline underline-offset-4">{t.task_id}</Link>
                : dash}
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  )
}

// ── where the experiment is ──

const VARIANT_COLORS = ['bg-blue-500', 'bg-violet-500', 'bg-amber-500', 'bg-emerald-500', 'bg-rose-500']
const PHASES: Array<{ key: Current['phase'][]; label: string }> = [
  { key: ['preparing', 'copying'], label: 'copy' },
  { key: ['before-trial'], label: 'switch model' },
  { key: ['agent'], label: 'agent' },
  { key: ['check'], label: 'check' },
]
const fmtDur = (ms: number | null | undefined) => {
  if (ms === null || ms === undefined) return dash
  const s = Math.round(ms / 1000)
  return s >= 3600 ? `${Math.floor(s / 3600)} h ${Math.round((s % 3600) / 60)} min` : s >= 60 ? `${Math.floor(s / 60)} min ${s % 60} s` : `${s} s`
}

function useNow(active: boolean) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!active) return
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [active])
  return now
}

function outcome(t: Trial): { text: string; tone: string } {
  if (t.contaminated) return { text: 'void (leak)', tone: 'bg-destructive' }
  if (t.timed_out) return { text: 'timed out', tone: 'bg-destructive' }
  if (t.error || t.agent_failed) return { text: 'agent failed', tone: 'bg-destructive' }
  if (!t.check) return { text: 'no check', tone: 'bg-muted-foreground/40' }
  return t.check.passed ? { text: 'pass', tone: 'bg-green-500' } : { text: 'fail', tone: 'bg-muted-foreground' }
}

/**
 * One bar per trial, to scale: the model switch (grey), the agent (the variant's colour)
 * and the check (its colour, lighter). The running trial grows as it runs; the trials still
 * to come are outlined at the mean trial's length. Below each, its outcome.
 */
function Timeline({ report, now }: { report: Report; now: number }) {
  const color = (label: string) => VARIANT_COLORS[Math.max(0, report.variants.findIndex((v) => v.label === label)) % VARIANT_COLORS.length]
  const cur = report.current
  const curMs = cur ? Math.max(0, now - Date.parse(cur.started_at)) : 0
  const est = report.progress?.trial_ms ?? null
  const done = report.trials.map((t) => t.total_ms ?? t.wall_ms ?? 0)
  const left = Math.max(0, (report.progress?.planned ?? 0) - report.trials.length - (cur ? 1 : 0))
  const scale = Math.max(...done, curMs, est ?? 0, 1)
  const pct = (ms: number) => `${Math.max(0.5, (ms / scale) * 100)}%`
  const planned = left ? Array.from({ length: left }, (_, i) => report.trials.length + (cur ? 2 : 1) + i) : []
  return (
    <div className="space-y-1" data-testid="ab-timeline">
      {report.trials.map((t) => {
        const before = t.before_trial?.wall_ms ?? 0
        const check = t.check?.wall_ms ?? 0
        const agent = t.wall_ms ?? 0
        const rest = Math.max(0, (t.total_ms ?? 0) - before - check - agent)
        const o = outcome(t)
        return (
          <div key={t.n} className="flex items-center gap-2 text-xs" data-trial={t.n}>
            <span className="w-28 shrink-0 font-mono text-muted-foreground">#{t.n} {t.variant}</span>
            <div className="flex h-3 flex-1 items-center">
              <div className="flex h-3" style={{ width: pct(t.total_ms ?? agent + before + check) }}
                title={`copy ${fmtDur(rest)} · switch ${fmtDur(before)} · agent ${fmtDur(agent)} · check ${fmtDur(check)}`}>
                {rest ? <div className="h-full bg-muted" style={{ flexGrow: rest }} /> : null}
                {before ? <div className="h-full bg-muted-foreground/40" style={{ flexGrow: before }} /> : null}
                <div className={cn('h-full', color(t.variant))} style={{ flexGrow: Math.max(agent, 1) }} />
                {check ? <div className={cn('h-full opacity-40', color(t.variant))} style={{ flexGrow: check }} /> : null}
              </div>
            </div>
            <span className="w-36 shrink-0 text-right font-mono">{fmtDur(t.total_ms ?? agent)}</span>
            <span className="flex w-24 shrink-0 items-center gap-1"><span className={cn('inline-block h-2 w-2 rounded-full', o.tone)} />{o.text}</span>
          </div>
        )
      })}
      {cur ? (
        <div className="flex items-center gap-2 text-xs" data-trial={cur.n} data-testid="ab-timeline-current">
          <span className="w-28 shrink-0 font-mono">#{cur.n} {cur.variant}</span>
          <div className="flex h-3 flex-1 items-center">
            <div className={cn('h-3 animate-pulse', cur.phase === 'agent' || cur.phase === 'check' ? color(cur.variant) : 'bg-muted-foreground/40')} style={{ width: pct(curMs) }} />
            {est && est > curMs ? <div className="h-3 border border-dashed border-muted-foreground/40" style={{ width: pct(est - curMs) }} title="the mean trial so far" /> : null}
          </div>
          <span className="w-36 shrink-0 text-right font-mono">{fmtDur(curMs)}{est ? <span className="text-muted-foreground"> / ~{fmtDur(est)}</span> : null}</span>
          <span className="w-24 shrink-0 text-muted-foreground">running</span>
        </div>
      ) : null}
      {planned.map((n) => (
        <div key={n} className="flex items-center gap-2 text-xs text-muted-foreground">
          <span className="w-28 shrink-0 font-mono">#{n}</span>
          <div className="flex h-3 flex-1 items-center">
            <div className="h-3 border border-dashed border-muted-foreground/30" style={{ width: est ? pct(est) : '10%' }} />
          </div>
          <span className="w-36 shrink-0 text-right font-mono">{est ? `~${fmtDur(est)}` : dash}</span>
          <span className="w-24 shrink-0">to come</span>
        </div>
      ))}
      <div className="flex flex-wrap gap-3 pt-1 text-xs text-muted-foreground">
        <span className="flex items-center gap-1"><span className="inline-block h-2 w-3 bg-muted-foreground/40" />switch model</span>
        {report.variants.map((v) => (
          <span key={v.label} className="flex items-center gap-1"><span className={cn('inline-block h-2 w-3', color(v.label))} />agent · {v.label}</span>
        ))}
        <span className="flex items-center gap-1"><span className="inline-block h-2 w-3 bg-muted-foreground opacity-40" />check (lighter)</span>
      </div>
    </div>
  )
}

function Steps({ cur, report, now }: { cur: Current; report: Report; now: number }) {
  const at = PHASES.findIndex((p) => p.key.includes(cur.phase))
  const steps = PHASES.filter((p) => !p.key.includes('before-trial') || report.before_trial)
  const inPhase = Math.max(0, now - Date.parse(cur.phase_at))
  const quiet = cur.last_call_at ? Math.max(0, now - Date.parse(cur.last_call_at)) : null
  return (
    <div className="space-y-2" data-testid="ab-current">
      <div className="flex flex-wrap items-center gap-1 text-xs">
        <span className="mr-2 font-medium">Trial {cur.n} · round {cur.round} · {cur.variant}</span>
        {steps.map((p, i) => {
          const idx = PHASES.indexOf(p)
          const state = idx < at ? 'done' : idx === at ? 'now' : 'next'
          return (
            <span key={p.label} className="flex items-center gap-1">
              {i ? <span className="text-muted-foreground">→</span> : null}
              <span className={cn('rounded px-1.5 py-0.5',
                state === 'now' && 'bg-primary text-primary-foreground animate-pulse',
                state === 'done' && 'bg-muted text-foreground',
                state === 'next' && 'text-muted-foreground')}>{p.label}{state === 'now' ? ` · ${fmtDur(inPhase)}` : ''}</span>
            </span>
          )
        })}
      </div>
      {cur.phase === 'agent' ? (
        <p className="text-xs text-muted-foreground">
          {cur.calls} model call{cur.calls === 1 ? '' : 's'} so far · {fmtN(cur.output)} tokens out
          {cur.output_tps ? ` · ≈${cur.output_tps.toFixed(1)} tokens/s` : ''}
          {quiet !== null ? ` · last call finished ${fmtDur(quiet)} ago` : ' · the first call is still running'}
          {report.timeout_s ? ` · the agent is stopped at ${fmtDur(report.timeout_s * 1000)}` : ''}
          {cur.task_id ? <> · <Link to={`/sessions?task=${encodeURIComponent(cur.task_id)}`} className="font-mono text-primary hover:underline underline-offset-4">{cur.task_id}</Link></> : null}
        </p>
      ) : null}
    </div>
  )
}

function Progress({ report }: { report: Report }) {
  const running = report.status === 'running'
  const now = useNow(running)
  const p = report.progress
  if (!p || (!report.trials.length && !report.current)) return null
  const remaining = p.remaining_ms  // the daemon's, at each poll
  return (
    <div className="mb-6 space-y-4 rounded-md border p-4" data-testid="ab-progress">
      <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1 text-sm">
        <span className="font-medium">{p.done} of {p.planned} trials done</span>
        {p.trial_ms !== null ? <span className="text-xs text-muted-foreground">a trial takes {fmtDur(p.trial_ms)} on average</span> : null}
        {running && remaining !== null ? <span className="text-xs text-muted-foreground">about {fmtDur(remaining)} to go</span> : null}
      </div>
      <div className="h-1.5 w-full overflow-hidden rounded bg-muted">
        <div className="h-full bg-primary" style={{ width: `${(p.done / Math.max(p.planned, 1)) * 100}%` }} />
      </div>
      {report.current ? <Steps cur={report.current} report={report} now={now} /> : null}
      <Timeline report={report} now={now} />
      {report.advice?.length ? (
        <div className="space-y-1" data-testid="ab-advice">
          <p className="text-xs font-medium">Where the time goes</p>
          <ul className="list-disc space-y-1 pl-5 text-xs text-muted-foreground">
            {report.advice.map((a) => <li key={a.key} data-advice={a.key}>{a.text}</li>)}
          </ul>
        </div>
      ) : null}
    </div>
  )
}

function useJson<T>(url: string | null, poll: boolean): { data: T | null; error: string | null } {
  const [data, setData] = useState<T | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    if (!url) { setData(null); return }
    let live = true
    const load = () => fetch(url)
      .then(async (r) => { const j = await r.json().catch(() => null); if (!r.ok) throw new Error(j?.error || `HTTP ${r.status}`); return j as T })
      .then((j) => { if (live) { setData(j); setError(null) } })
      .catch((e: Error) => { if (live) setError(e.message) })
    load()
    const t = poll ? setInterval(load, POLL_MS) : null
    return () => { live = false; if (t) clearInterval(t) }
  }, [url, poll])
  return { data, error }
}

function Experiment({ id }: { id: string }) {
  const [running, setRunning] = useState(true)
  const { data, error } = useJson<{ report: Report }>(`/api/ab/${encodeURIComponent(id)}`, running)
  const report = data?.report
  useEffect(() => { if (report) setRunning(report.status === 'running') }, [report])
  if (error && !report) return <p className="text-sm text-destructive">{error}</p>
  if (!report) return <p className="text-sm text-muted-foreground">loading…</p>
  return (
    <>
      <Card>
        <CardHeader>
          <CardTitle className="text-base flex items-center gap-2">
            <span className="font-mono">{report.id}</span>
            {report.label ? <span className="text-muted-foreground font-normal">· {report.label}</span> : null}
            <StatusBadge status={report.status} />
          </CardTitle>
          <CardDescription className="space-y-1">
            <span className="block">
              <Badge variant="outline" className="text-xs mr-2">{report.agent}</Badge>
              {report.repeats} round{report.repeats === 1 ? '' : 's'}, seed {report.seed} · {report.repo}
            </span>
            <span className="block text-xs">prompt: <span className="font-mono">{report.prompt}</span></span>
            <span className="block text-xs">check: <span className="font-mono">{report.check || 'none — no pass rate'}</span></span>
            {report.before_trial ? (
              <span className="block text-xs" data-testid="ab-before-trial">before each trial: <span className="font-mono">{report.before_trial}</span></span>
            ) : null}
            {report.kept_out ? (
              <span className="block text-xs" data-testid="ab-kept-out">kept out: {[
                report.kept_out.exclude.length ? `--exclude ${report.kept_out.exclude.join(' ')}` : '',
                report.kept_out.leak_terms ? `${report.kept_out.leak_terms} leak term(s)` : '',
                report.kept_out.leak_files.length ? `leak file(s) ${report.kept_out.leak_files.join(', ')}` : '',
                report.kept_out.confine ? 'agent confined' : '',
                report.kept_out.confine_unavailable ? `not confined (${report.kept_out.confine_unavailable})` : '',
                report.kept_out.box ? `agent in a box (${report.kept_out.box.image})` : '',
              ].filter(Boolean).join(' · ')}{report.kept_out.leak_terms || report.kept_out.leak_files.length ? ' — contaminated trials are not in the pass rate' : ''}</span>
            ) : null}
          </CardDescription>
        </CardHeader>
        <CardContent>
          <Progress report={report} />
          <Comparison report={report} />
          <p className="mt-3 text-xs text-muted-foreground">
            Quality is the <span className="font-mono">--check</span> command&apos;s exit code — glass grades nothing itself; the check may run tests or a judge.
            Means are per trial; latency and time to first token over all calls. With few trials, a difference smaller
            than the ± spread is noise.
          </p>
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle className="text-base">Trials</CardTitle>
          <CardDescription>In the order they ran; each round runs every variant once, shuffled. A session opens its calls and context.</CardDescription>
        </CardHeader>
        <CardContent><Trials report={report} /></CardContent>
      </Card>
    </>
  )
}

/** `#/ab` lists experiments; `#/ab?id=<id>` (glass ab run prints it) opens one. */
export function AbPage() {
  const [params, setParams] = useSearchParams()
  const id = params.get('id')
  const { data, error } = useJson<{ experiments: Summary[] }>('/api/ab', true)
  const experiments = data?.experiments ?? []
  return (
    <div className="p-6 space-y-6">
      <div>
        <h1 className="text-2xl font-bold">A/B</h1>
        <p className="text-sm text-muted-foreground">
          One agent, one prompt, two or more models — run with <span className="font-mono">glass ab run</span>, interleaved and repeated.
        </p>
      </div>
      <Card>
        <CardHeader>
          <CardTitle className="text-base">Experiments</CardTitle>
          <CardDescription>{error ? <span className="text-destructive">{error}</span> : `${experiments.length} experiment${experiments.length === 1 ? '' : 's'}`}</CardDescription>
        </CardHeader>
        <CardContent>
          {experiments.length === 0 ? (
            <p className="text-sm text-muted-foreground" data-testid="ab-empty">
              None yet. For example:{' '}
              <span className="font-mono">glass ab run --agent pi --variant base=local-llama/&lt;model&gt; --variant tuned=&lt;provider&gt;/&lt;adapter&gt; --prompt &quot;…&quot; --check &quot;…&quot; --repeats 3</span>
            </p>
          ) : (
            <Table data-testid="ab-list">
              <TableHeader>
                <TableRow>
                  <TableHead>Started</TableHead>
                  <TableHead>Experiment</TableHead>
                  <TableHead>Agent</TableHead>
                  <TableHead>Variants</TableHead>
                  <TableHead className="text-right">Trials</TableHead>
                  <TableHead>Status</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {experiments.map((e) => (
                  <TableRow
                    key={e.id}
                    data-ab-id={e.id}
                    className={cn('cursor-pointer', id === e.id && 'bg-muted/50 shadow-[inset_3px_0_0_hsl(var(--primary))]')}
                    onClick={() => setParams(id === e.id ? {} : { id: e.id })}
                  >
                    <TableCell className="text-xs text-muted-foreground whitespace-nowrap">{new Date(e.created_at).toLocaleString()}</TableCell>
                    <TableCell className="text-xs"><span className="font-mono">{e.id}</span>{e.label ? <span className="text-muted-foreground"> · {e.label}</span> : null}</TableCell>
                    <TableCell><Badge variant="outline" className="text-xs">{e.agent}</Badge></TableCell>
                    <TableCell className="text-xs font-mono text-muted-foreground">{e.variants.map((v) => `${v.label}=${target(v)}`).join('  vs  ')}</TableCell>
                    <TableCell className="text-right font-mono text-xs">{e.trials}/{e.planned}</TableCell>
                    <TableCell><StatusBadge status={e.status} /></TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>
      {id && <Experiment key={id} id={id} />}
    </div>
  )
}
