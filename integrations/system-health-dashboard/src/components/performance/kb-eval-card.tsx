// KB evaluation gate (coding KM roadmap P4) — scripts/kb-eval.mjs.
//
// Per KB: the committed baseline and the latest run (scenario pass rate on the
// full retrieved items, on kb_retrieve's pack as returned, on the injected
// block), and the recent gate verdicts. A HOLD means a wave-analysis run or a
// bulk accept cost more than 3 points of pass rate and was reverted to held —
// it is waiting in the viewer's Changes view with the flipped scenarios as its note.
// Read-only: served by obs-api (/api/kb-eval/summary), proxied by server.js.

import { useEffect, useState } from 'react'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'
import { Alert, AlertDescription } from '@/components/ui/alert'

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

function Row({ label, s }: { label: string; s: Summary | undefined }) {
  return (
    <tr className="border-b last:border-0">
      <td className="py-1 pr-3 text-muted-foreground">{label}</td>
      <td className="py-1 pr-3 font-mono">{pct(s?.passRate)}</td>
      <td className="py-1 pr-3 font-mono">{pct(s?.packPassRate)}</td>
      <td className="py-1 pr-3 font-mono">{s?.injectPassRate == null ? '–' : pct(s.injectPassRate)}</td>
      <td className="py-1 pr-3 font-mono">{pct(s?.targetRetrievedRate)}</td>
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
          <span className="text-xs text-muted-foreground" title="Built scenarios that pass with the KB, of which this share fails once their target entities are removed. The rest are redundant (the facts are held elsewhere too) and are not in the set.">
            · {pct(unselected)} of passing drafts discriminate
          </span>
        )}
      </div>
      <div className="overflow-x-auto">
        <table className="text-xs w-full">
          <thead>
            <tr className="border-b text-left text-muted-foreground">
              <th className="py-1 pr-3 font-normal"></th>
              <th className="py-1 pr-3 font-normal" title="All required facts in the retrieved items, read in full">Pass</th>
              <th className="py-1 pr-3 font-normal" title="All required facts in kb_retrieve's evidence pack as returned (clipped snippets)">Pack</th>
              <th className="py-1 pr-3 font-normal" title="All required facts in the block the prompt hook injects">Inject</th>
              <th className="py-1 pr-3 font-normal">Target hit</th>
              <th className="py-1 font-normal">Tokens</th>
            </tr>
          </thead>
          <tbody>
            <Row label={`Baseline · ${when(b.baseline?.at)}`} s={b.baseline?.summary} />
            {b.latest && b.latest.at !== b.baseline?.at && <Row label={`Latest · ${when(b.latest.at)}`} s={b.latest.summary} />}
          </tbody>
        </table>
      </div>
      <div className="space-y-1">
        <div className="text-xs font-medium">Gate verdicts</div>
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
          <div className="grid gap-6 md:grid-cols-2">
            {Object.entries(data.kbs).map(([kb, b]) => <KbPanel key={kb} kb={kb} b={b} />)}
          </div>
        )}
      </CardContent>
    </Card>
  )
}
