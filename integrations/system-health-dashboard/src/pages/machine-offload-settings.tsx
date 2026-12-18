import { useEffect, useState } from 'react'
import { RotateCcw } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import {
  MACHINE_BANDS,
  effective,
  type ForegroundKey,
  type MachineBand,
  type MachineDraft,
  type MachineTargetView,
  type MachineView,
} from './machine-offload-edit'

/**
 * "This machine" — the offload settings that are a fact about THIS machine, not
 * a team decision: which of the cluster's models each band uses, whether a band
 * thinks first, and how much foreground work the cluster is trusted with.
 *
 * They live in rapid-llm-proxy's gitignored config/llm-routing.machine.yaml and
 * are written through PUT /api/llm/routing/machine, never the team file the
 * rest of the dialog PATCHes. The proxy answers, per value, the effective value,
 * the team's and which file it came from; a value set back to the team's is
 * removed from the overlay rather than written, so "machine" always means a
 * real override.
 */

interface Props {
  view: MachineView | null
  target: MachineTargetView | null
  /** The endpoint's live /v1/models — the model choices. */
  liveModels: string[]
  draft: MachineDraft
  onDraft: (d: MachineDraft) => void
  dirty: boolean
}

function SourceBadge({ source }: { source: 'team' | 'machine' }) {
  return (
    <Badge
      variant="outline"
      className={`text-[10px] whitespace-nowrap ${source === 'machine' ? 'border-primary/60 text-primary' : 'text-muted-foreground'}`}
      title={source === 'machine'
        ? 'Overridden on this machine (llm-routing.machine.yaml)'
        : 'The team value (llm-routing.yaml)'}
    >
      {source === 'machine' ? 'this machine' : 'team'}
    </Badge>
  )
}

function ResetButton({ show, onClick, label }: { show: boolean; onClick: () => void; label: string }) {
  if (!show) return <span className="w-6" />
  return (
    <Button
      variant="ghost"
      size="sm"
      className="h-6 w-6 p-0"
      onClick={onClick}
      title={`Reset ${label} to the team value`}
      aria-label={`Reset ${label} to the team value`}
    >
      <RotateCcw className="h-3 w-3" />
    </Button>
  )
}

/**
 * A number input that keeps its own text while typing: an emptied field stays
 * empty (and changes nothing) instead of snapping back to the team value —
 * the reset button is what goes back to the team.
 */
function NumberField({ value, placeholder, onNumber, testId }: {
  value: string
  placeholder: string
  onNumber: (n: number) => void
  testId: string
}) {
  const [text, setText] = useState(value)
  useEffect(() => { setText(value) }, [value])
  return (
    <Input
      type="number"
      min={1}
      step={1}
      className="h-7 w-28 text-xs font-mono"
      value={text}
      placeholder={placeholder}
      onChange={e => {
        setText(e.target.value)
        const n = Number(e.target.value)
        if (e.target.value.trim() !== '' && Number.isFinite(n) && n > 0) onNumber(n)
      }}
      data-testid={testId}
    />
  )
}

const TEAM = '__team__'

const fmtTeam = (v: unknown, unit = '') => (v === null || v === undefined ? 'none' : `${String(v)}${unit}`)

export function MachineOffloadSection({ view, target, liveModels, draft, onDraft, dirty }: Props) {
  if (!view) {
    return (
      <div className="text-xs text-muted-foreground bg-muted/30 border rounded px-3 py-2 mb-4" data-testid="machine-offload-unsupported">
        This machine: this rapid-llm-proxy is too old to edit per-machine offload settings here (no{' '}
        <span className="font-mono">machine</span> on <span className="font-mono">/api/llm/routing</span>). Update and restart the proxy.
      </div>
    )
  }
  if (!target) return null
  const ps = target.providerSettings

  const setModel = (b: MachineBand, v: string | null) => onDraft({ ...draft, models: { ...draft.models, [b]: v } })
  const setThinking = (b: MachineBand, v: boolean | null) => onDraft({ ...draft, thinking: { ...draft.thinking, [b]: v } })
  const setFg = (k: ForegroundKey, v: number | null) => onDraft({ ...draft, foreground: { ...draft.foreground, [k]: v } })

  const modelChoices = (b: MachineBand, current: string | null) => {
    const out = new Set<string>(liveModels)
    for (const m of ps.availableModels.value ?? []) out.add(m)
    if (current) out.add(current)
    const team = ps.models[b].team
    if (team) out.add(team)
    return [...out]
  }

  const fgRow = (k: ForegroundKey, label: string, hint: string, scale: number, unit: string) => {
    const f = target.foreground[k]
    const touched = k in draft.foreground
    const eff = effective(f, touched, draft.foreground[k])
    const shown = eff.value == null ? '' : String(eff.value / scale)
    return (
      <div key={k} className="contents">
        <span className="text-xs text-muted-foreground" title={hint}>{label}</span>
        <div className="flex items-center gap-2">
          <NumberField
            value={shown}
            placeholder={f.team == null ? 'no limit' : String(f.team / scale)}
            onNumber={n => setFg(k, Math.round(n * scale))}
            testId={`machine-fg-${k}`}
          />
          <span className="text-[11px] text-muted-foreground">{unit}</span>
          <SourceBadge source={eff.source} />
          <ResetButton show={eff.source === 'machine'} onClick={() => setFg(k, null)} label={label} />
          <span className="text-[11px] text-muted-foreground">team: {f.team == null ? 'no limit' : `${f.team / scale}${unit ? ' ' + unit : ''}`}</span>
        </div>
      </div>
    )
  }

  return (
    <div
      className={`rounded border px-3 py-2.5 space-y-2 mb-4 ${dirty ? 'bg-amber-500/10 border-amber-500/40' : 'bg-muted/30'}`}
      data-testid="machine-offload"
    >
      <div className="flex items-center gap-2 text-sm font-medium flex-wrap">
        This machine
        <span className="text-xs font-normal text-muted-foreground">
          how <span className="font-mono">{target.provider}</span> serves offloaded work here — saved to{' '}
          <span className="font-mono">{view.path ? view.path.split('/').pop() : 'llm-routing.machine.yaml'}</span>, never the team file
        </span>
      </div>
      {view.error && (
        <div className="text-xs text-destructive bg-destructive/10 border border-destructive/20 rounded px-2 py-1.5" data-testid="machine-offload-error">
          The overlay did not load and is not in force
          {view.state === 'last-good' ? ' (the last version that loaded is still serving)' : ' (serving the team config without it)'}: {view.error}
        </div>
      )}

      <table className="text-xs w-full">
        <thead>
          <tr className="text-muted-foreground">
            <th className="text-left font-normal py-1 w-16">Band</th>
            <th className="text-left font-normal py-1">Model</th>
            <th className="text-left font-normal py-1">Thinking</th>
          </tr>
        </thead>
        <tbody>
          {MACHINE_BANDS.map(b => {
            const mf = ps.models[b]
            const mTouched = b in draft.models
            const m = effective(mf, mTouched, draft.models[b])
            const tf = ps.thinking[b]
            const tTouched = b in draft.thinking
            const t = effective(tf, tTouched, draft.thinking[b])
            // null = the model's default, and qwen3.8-27b's default is to think.
            const thinks = t.value !== false
            return (
              <tr key={b} className="border-t border-border/50">
                <td className="py-1 font-mono">{b}</td>
                <td className="py-1">
                  <div className="flex items-center gap-2">
                    <Select
                      value={m.source === 'machine' && m.value ? m.value : TEAM}
                      onValueChange={v => setModel(b, v === TEAM ? null : v)}
                    >
                      <SelectTrigger className="h-7 w-72 text-xs font-mono" data-testid={`machine-model-${b}`}><SelectValue /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value={TEAM}>team default ({fmtTeam(mf.team)})</SelectItem>
                        {modelChoices(b, m.value).map(id => (
                          <SelectItem key={id} value={id}>{id}{liveModels.length && !liveModels.includes(id) ? ' (not listed by the endpoint)' : ''}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    <SourceBadge source={m.source} />
                    <ResetButton show={m.source === 'machine'} onClick={() => setModel(b, null)} label={`the ${b} model`} />
                  </div>
                </td>
                <td className="py-1">
                  <div className="flex items-center gap-2">
                    <label className="flex items-center gap-1.5 cursor-pointer">
                      <input
                        type="checkbox"
                        className="accent-primary"
                        checked={thinks}
                        onChange={e => setThinking(b, e.target.checked)}
                        data-testid={`machine-thinking-${b}`}
                      />
                      {thinks ? 'on' : 'off'}
                      {t.value === null && <span className="text-muted-foreground">(model default)</span>}
                    </label>
                    <SourceBadge source={t.source} />
                    <ResetButton show={t.source === 'machine'} onClick={() => setThinking(b, null)} label={`${b} thinking`} />
                    <span className="text-muted-foreground">team: {tf.team === null ? 'model default' : tf.team ? 'on' : 'off'}</span>
                  </div>
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>

      <div className="text-xs font-medium pt-1">Foreground limits</div>
      <div className="grid grid-cols-[150px_1fr] items-center gap-x-3 gap-y-1.5">
        {fgRow('max_input_tokens', 'Max input tokens', 'A larger foreground prompt is not offloaded (estimated, ~4 bytes per token).', 1, 'tokens')}
        {fgRow('timeout_ms', 'Timeout', 'The ceiling for an offloaded foreground call; caps the provider timeout, never raises it.', 1000, 's')}
        {fgRow('max_in_flight', 'Max in flight', 'With this many calls already open on the target, a foreground call stays on its provider rather than queue.', 1, 'calls')}
      </div>
      <p className="text-[11px] text-muted-foreground leading-snug">
        Measured on turing2 (RTX PRO 4500, qwen3.8-27b NVFP4, thinking off), cold prefill: 8.7k tokens in 1.8 s,
        17k 4.3 s, 26k 7.1 s, 52k 20.4 s; a cached repeat 0.5–1 s; decode ~95 tok/s; four concurrent 8.7k calls
        7 s wall. Thinking off answers a short prompt in ~0.2 s — with it on, the reasoning is the latency.
        Choosing a model the provider does not list adds it to this machine's available models.
      </p>
    </div>
  )
}
