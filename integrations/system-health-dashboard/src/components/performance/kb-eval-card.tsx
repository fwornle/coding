// KB evaluation gate (coding KM roadmap P4) — scripts/kb-eval.mjs.
//
// Per KB: the committed baseline and the latest run (scenario pass rate on the
// full retrieved items, on kb_retrieve's pack as returned, on the injected
// block), and the recent gate verdicts. A HOLD means a wave-analysis run or a
// bulk accept cost more than 3 points of pass rate and was reverted to held —
// it is waiting in the viewer's Changes view with the flipped scenarios as its note.
// Read-only: served by obs-api (/api/kb-eval/summary), proxied by server.js.

import { useEffect, useState, type ReactNode } from 'react'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'

interface Summary {
  scenarios: number
  passRate: number | null
  packPassRate: number | null
  injectPassRate?: number | null
  discriminationRate?: number | null
  targetRetrievedRate: number | null
  meanTokens: number | null
  injectMeanTokens?: number | null
  errors: number
}

interface Gate {
  at: string
  unit: { groupId?: string; batch?: string } | null
  hold: boolean
  drop: number
  reason: string
  flippedDown: string[]
  reverted: number
  revertError: string | null
}

interface KbBlock {
  scenarios: number | null
  selection: { drafted: number; grepAnswerable: number; failing: number; redundant: number; kept: number } | null
  baseline: { at: string; summary: Summary } | null
  latest: { at: string; summary: Summary } | null
  gates: Gate[]
}

interface Data {
  kbs: Record<string, KbBlock>
  state: { since: string | null; weeklyAt: string | null; units: number } | null
}

const pct = (x: number | null | undefined) => (x == null ? '–' : `${Math.round(x * 1000) / 10}%`)
const when = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleString() : '–')

// Hover explanations — the same text as docs-content/measurement/kb-eval.md, so a
// reader who has never seen the gate can read the card without the docs open.
const HELP = {
  discriminate:
    'How the scenario set was chosen. An LLM drafted questions from KB entries; drafts that failed even with the KB intact, or that one grep of a question word answers, were dropped. Of the rest ("passing drafts"), this share fails once its target entries are removed — so it really depends on them and can notice if they break. Only those are kept; the others get their facts elsewhere and could not see a regression.',
  pass:
    'The gate score. For each scenario: search the KB with the question (kb_retrieve, 3000-token budget, no LLM judge), open every hit in full, and check that every required fact of its checklist is there. Share of scenarios where all facts were found.',
  pack:
    "Same check, but only on the search result as returned (kb_retrieve's evidence pack) — what an agent sees if it never opens the hits. Diagnostic only: the gate does not act on it.",
  inject:
    'Same check on the block the prompt hook injects into an agent\'s context (the "Insights" block). Coding KB only — the hook does not inject OKB — and only measured when a run asks for it (--inject; the coding baseline does, scheduled gate runs do not). "–" means not measured.',
  target:
    "Share of scenarios where at least one of the scenario's target entries (the KB entries that hold its facts) is among the search hits — the right entry was found, not just one that happens to share the words.",
  tokens:
    'Mean size of the search result per question, in tokens, against the 3000-token budget. Tracks retrieval cost and whether the budget is filled.',
  baseline:
    'The committed reference run (kb-eval.mjs baseline): every scenario also re-run with its targets removed, to prove it discriminates. Rewritten on purpose — when gating starts, the set is rebuilt, or retrieval changes.',
  latest:
    'The most recent run of any kind (gate, weekly or manual). Hidden while the baseline is itself the latest run.',
  gates:
    'Each KB change (a wave-analysis run, or a bulk accept of more than 50 changesets) is re-graded once it has been quiet for 15 minutes and compared, scenario by scenario, with the last passing run (else the baseline). A drop of more than 3 points of pass rate — or more than half the scenarios erroring — is HOLD: a coding-KB change reverts to held for review (OKB changes are only reported). "scheduled run" is the weekly check, which only records.',
} as const

function Explain({ text, children, className }: { text: string; children: ReactNode; className?: string }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span className={`cursor-help underline decoration-dotted underline-offset-2 ${className ?? ''}`}>{children}</span>
      </TooltipTrigger>
      <TooltipContent className="max-w-xs text-xs leading-snug">{text}</TooltipContent>
    </Tooltip>
  )
}

// A rate cell with its count on hover ("59 of 60 scenarios").
function RateCell({ rate, of, last }: { rate: number | null | undefined; of: number; last?: boolean }) {
  const cls = `py-1 font-mono ${last ? '' : 'pr-3'}`
  if (rate == null) return <td className={cls}>–</td>
  return (
    <td className={cls}>
      <Tooltip>
        <TooltipTrigger asChild><span className="cursor-help">{pct(rate)}</span></TooltipTrigger>
        <TooltipContent className="text-xs">{Math.round(rate * of)} of {of} scenarios</TooltipContent>
      </Tooltip>
    </td>
  )
}

function Row({ label, at, help, s }: { label: string; at: string | undefined; help: string; s: Summary | undefined }) {
  const graded = s ? s.scenarios - s.errors : 0
  return (
    <tr className="border-b last:border-0">
      <td className="py-1 pr-3 text-muted-foreground"><Explain text={help}>{label}</Explain> · {when(at)}</td>
      <RateCell rate={s?.passRate} of={graded} />
      <RateCell rate={s?.packPassRate} of={graded} />
      <RateCell rate={s?.injectPassRate} of={graded} />
      <RateCell rate={s?.targetRetrievedRate} of={graded} />
      <td className="py-1 font-mono">{s?.meanTokens ?? '–'}</td>
    </tr>
  )
}

function KbPanel({ kb, b }: { kb: string; b: KbBlock }) {
  const unselected = b.selection
    ? (b.selection.kept / Math.max(1, b.selection.drafted - b.selection.grepAnswerable - b.selection.failing))
    : null
  return (
    <div className="space-y-3 min-w-0" data-testid={`kb-eval-${kb}`}>
      <div className="flex items-baseline gap-2 flex-wrap">
        <h3 className="text-sm font-semibold">{kb === 'okb' ? 'OKB' : 'Coding KB'}</h3>
        <span className="text-xs text-muted-foreground">{b.scenarios ?? 0} scenarios</span>
        {b.selection && (
          <span className="text-xs text-muted-foreground">
            · <Explain text={HELP.discriminate}>{pct(unselected)} of passing drafts discriminate</Explain>
          </span>
        )}
      </div>
      <div className="overflow-x-auto">
        <table className="text-xs w-full">
          <thead>
            <tr className="border-b text-left text-muted-foreground">
              <th className="py-1 pr-3 font-normal"></th>
              <th className="py-1 pr-3 font-normal"><Explain text={HELP.pass}>Pass</Explain></th>
              <th className="py-1 pr-3 font-normal"><Explain text={HELP.pack}>Pack</Explain></th>
              <th className="py-1 pr-3 font-normal"><Explain text={HELP.inject}>Inject</Explain></th>
              <th className="py-1 pr-3 font-normal"><Explain text={HELP.target}>Target hit</Explain></th>
              <th className="py-1 font-normal"><Explain text={HELP.tokens}>Tokens</Explain></th>
            </tr>
          </thead>
          <tbody>
            <Row label="Baseline" at={b.baseline?.at} help={HELP.baseline} s={b.baseline?.summary} />
            {b.latest && b.latest.at !== b.baseline?.at && <Row label="Latest" at={b.latest.at} help={HELP.latest} s={b.latest.summary} />}
          </tbody>
        </table>
      </div>
      <div className="space-y-1">
        <div className="text-xs font-medium"><Explain text={HELP.gates}>Gate verdicts</Explain></div>
        {b.gates.length === 0 && <div className="text-xs text-muted-foreground">None yet.</div>}
        {b.gates.map((g) => (
          <div key={g.at} className="text-xs flex flex-wrap items-baseline gap-x-2 gap-y-0.5 min-w-0">
            <Badge variant={g.hold ? 'destructive' : 'secondary'} className="shrink-0">{g.hold ? 'HOLD' : 'PASS'}</Badge>
            <span className="text-muted-foreground shrink-0">{when(g.at)}</span>
            <span className="font-mono truncate max-w-full">{g.unit?.groupId ?? g.unit?.batch ?? 'scheduled run'}</span>
            <span className="text-muted-foreground break-words min-w-0">{g.reason}</span>
            {g.reverted > 0 && <span className="text-amber-600 dark:text-amber-400">· {g.reverted} reverted to held</span>}
            {g.revertError && <span className="text-red-600">· revert: {g.revertError}</span>}
            {g.flippedDown.length > 0 && <span className="text-muted-foreground break-all">· now failing: {g.flippedDown.join(', ')}</span>}
          </div>
        ))}
      </div>
    </div>
  )
}

export function KbEvalCard() {
  const [data, setData] = useState<Data | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let alive = true
    const load = () => fetch('/api/kb-eval/summary')
      .then((r) => r.json())
      .then((j) => { if (!alive) return; if (j.success) { setData(j.data); setError(null) } else setError(j.error ?? 'unavailable') })
      .catch((e) => { if (alive) setError(String(e.message ?? e)) })
    load()
    const t = setInterval(load, 60_000)
    return () => { alive = false; clearInterval(t) }
  }, [])

  return (
    <Card data-testid="kb-eval-card">
      <CardHeader>
        <CardTitle className="text-base">Knowledge-base evaluation gate</CardTitle>
        <CardDescription>
          Scenario questions answered from the KB alone (<span className="font-mono">scripts/kb-eval.mjs</span>).
          Each wave-analysis run and each bulk accept of more than 50 changesets is graded once it goes quiet;
          a drop of more than 3 points reverts it to held for review.
          {data?.state?.since && <> Gating since {when(data.state.since)}; weekly run {when(data.state.weeklyAt)}.</>}
        </CardDescription>
      </CardHeader>
      <CardContent>
        {error && (
          <Alert>
            <AlertDescription>KB evaluation unavailable: {error}</AlertDescription>
          </Alert>
        )}
        {data && (
          <TooltipProvider delayDuration={150}>
            <div className="grid gap-6 md:grid-cols-2">
              {Object.entries(data.kbs).map(([kb, b]) => <KbPanel key={kb} kb={kb} b={b} />)}
            </div>
          </TooltipProvider>
        )}
      </CardContent>
    </Card>
  )
}
