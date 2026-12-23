import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'
import { Badge } from '@/components/ui/badge'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { cn } from '@/lib/utils'

/**
 * This machine's offload settings, from the UI — ONE form for glass and coding.
 *
 * The settings are the machine's, not either tool's: ~/.config/llm-offload/offload.json
 * and its .env (rapid-llm-proxy proxy-bridge/offload-settings.mjs). glass's daemon
 * serves them at /api/offload, coding's proxy at /api/llm/offload, in one contract,
 * so a change made in either dashboard is the setting both run with.
 *
 * <OffloadForm> is the form both show, field for field. glass wraps it in its own
 * dialog (OffloadDialog below); coding's LLM Routing dialog shows it as its first
 * tab, with what only coding has added (`coding` prop) and its team-wide routing,
 * fallback and flow on the other tabs. glass never picks a paid provider; the
 * agent's own is always the fallback.
 *
 * In glass the dialog opens from three places: the header pill (always visible),
 * Token Usage → Settings, and the endpoint's node in Models → Flow.
 */

export type Band = 'small' | 'medium' | 'high'
export const BANDS: Band[] = ['small', 'medium', 'high']
export const OFFLOAD_AGENTS = ['opencode', 'pi', 'copilot'] as const
type Agent = typeof OFFLOAD_AGENTS[number]

export interface OffloadConfig {
  enabled: boolean
  agents: Record<Agent, boolean>
  /**
   * thinking: per band, true/false → chat_template_kwargs.enable_thinking on the
   * offloaded call; a band left out keeps the model's default. Optional: a daemon
   * whose proxy predates it sends none.
   */
  target: {
    name: string; url: string; models: Record<Band, string>; thinking?: Partial<Record<Band, boolean>>
    /**
     * The endpoint's model that also reads images; '' = text only. A turn carrying
     * images goes to it, within its own input ceiling and image count. Optional:
     * a server that predates it sends none.
     */
    vision?: OffloadVision
  }
  bands: Band[]
  classifier: boolean
  /** Per band: a larger prompt stays with the agent's provider. */
  maxInputTokens: Record<Band, number>
  maxInFlight: number
  /** Per band: no answer within this, and the agent's provider answers. */
  timeoutMs: Record<Band, number>
  /**
   * The standard model: what answers a proxy-auto turn that is not demoted. '' =
   * the routing file's proxy_auto.standard_model. Optional: older servers send none.
   */
  standardModel?: string
}

export interface OffloadVision { model: string; maxInputTokens: number; maxImages: number }
const VISION_DEFAULT: OffloadVision = { model: '', maxInputTokens: 48_000, maxImages: 8 }

/** coding's proxy only: the standard model in force and what it may be set to. */
export interface StandardModelView {
  /** In force now (file default or this machine's override). */
  model: string
  /** llm-routing.yaml proxy_auto.standard_model. */
  fileDefault: string
  /** offload.json standardModel ('' = none). */
  override: string
  /** The provider that serves it, and the agents whose proxy-auto turns get it. */
  provider: string
  agents: string[]
  choices: string[]
}

export interface OffloadView {
  config: OffloadConfig
  keySet: boolean
  /** the ~/.glass/.env variable holding the key: CLUSTER_OPS_KEY when the target is one of cluster.json's gateways, else OFFLOAD_KEY */
  keyFile?: 'CLUSTER_OPS_KEY' | 'OFFLOAD_KEY'
  keyProblem?: string
  /** Where the key lives: the machine's shared offload .env. */
  keyPath?: string
  /** unloaded: models the endpoint lists as not serving (a gateway's `loaded: false`); servers: how many behind a router serve each model. */
  health: { url: string; reachable: boolean; checkedAt: number; latencyMs: number; models: string[]; unloaded?: string[]; servers?: Record<string, number> | null; error: string; current: boolean }
  /** glass's daemon only: what its offloader did since it started. */
  counters?: { offloaded: number; fellBack: number; classified: number; downgraded: number }
  inFlight?: number
  /** The shared settings file; from coding's proxy also whether it applied to its routing. */
  settings?: { file: string; envFile: string; exists?: boolean; provider?: string; applied?: boolean; error?: string | null }
  /** Present when the server routes proxy-auto turns (coding's proxy, or glass with it). */
  standard?: StandardModelView
}

/** Where a dashboard reads and writes the settings. */
export interface OffloadApi {
  /** GET/PATCH here; PUT `${base}/key`; POST `${base}/test`. */
  base: string
  headers?: Record<string, string>
  /** Said when nothing answers at all. */
  down: string
}

export const GLASS_OFFLOAD_API: OffloadApi = {
  base: '/api/offload', headers: { 'x-glass-ui': '1' }, down: 'glass is not running — `glass ui` starts it',
}

/** The row's provider id for the endpoint — offload.mjs targetProviderId. */
export function targetProviderId(name: string): string {
  const id = String(name || '').toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40)
  return id || 'local'
}

/** host[:port] of an endpoint URL — the form rows record as `upstream`. */
export function hostOf(url: string): string {
  try { return new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(url) ? url : `http://${url}`).host } catch { return '' }
}

/**
 * Provider ids that reached the endpoint's host in these rows. A router's id
 * names one endpoint even after the host moved — coding's proxy sent
 * `qwen-local` to the same cluster at two earlier addresses — so every row
 * under such an id is the endpoint's, not only those addressed to today's host.
 */
export function targetAliases(rows: { provider: string; upstream?: string }[], url: string): Set<string> {
  const host = url ? hostOf(url) : ''
  return new Set(host ? rows.filter((r) => r.upstream === host).map((r) => r.provider) : [])
}

export const writeOffload = async (api: OffloadApi, method: string, sub: '' | '/key' | '/test', body: unknown): Promise<OffloadView> => {
  // A server that stopped answers nothing: say that, not the browser's "Failed to fetch".
  const r = await fetch(`${api.base}${sub}`, {
    method, headers: { 'content-type': 'application/json', ...(api.headers || {}) }, body: JSON.stringify(body),
  }).catch(() => { throw new Error(api.down) })
  const j = await r.json().catch(() => null)
  if (!r.ok) throw new Error(j?.error || `HTTP ${r.status}`)
  return j as OffloadView
}

interface Ctx {
  view: OffloadView | null
  error: string
  openSettings: () => void
  patch: (p: Partial<OffloadConfig> | Record<string, unknown>) => Promise<void>
  /**
   * Did the endpoint answer this row? Its own provider id, or any row that reached
   * the endpoint's host: another router (coding's proxy names it `qwen-local`)
   * may send to the same machine under its own name.
   */
  isTarget: (provider: string, upstream?: string) => boolean
}

/** Exported so a dashboard with its own offload settings (coding's) can supply openSettings. */
export const OffloadContext = createContext<Ctx>({
  view: null, error: '', openSettings: () => {}, patch: async () => {}, isTarget: () => false,
})
export const useOffload = () => useContext(OffloadContext)

/** "on · reachable" etc. — one wording for the pill, the dialog and the flow. */
export function offloadStatus(v: OffloadView | null): { label: string; tone: 'off' | 'ok' | 'warn' } {
  if (!v) return { label: 'unknown', tone: 'warn' }
  const c = v.config
  if (!c.enabled) return { label: 'off', tone: 'off' }
  if (!c.target.url) return { label: 'on · no endpoint set', tone: 'warn' }
  if (!OFFLOAD_AGENTS.some((a) => c.agents[a])) return { label: 'on · no agent chosen', tone: 'warn' }
  if (!v.health.current || !v.health.checkedAt) return { label: 'on · checking…', tone: 'warn' }
  return v.health.reachable ? { label: `on · ${c.target.name} reachable`, tone: 'ok' } : { label: `on · ${c.target.name} unreachable`, tone: 'warn' }
}

export const TONE_DOT = { off: 'bg-muted-foreground/40', ok: 'bg-emerald-500', warn: 'bg-amber-500' }

export function OffloadProvider({ children }: { children: ReactNode }) {
  const [view, setView] = useState<OffloadView | null>(null)
  const [error, setError] = useState('')
  const [open, setOpen] = useState(false)

  const load = useCallback(() => {
    fetch('/api/offload').then((r) => r.json()).then((v) => { setView(v); setError('') }).catch((e) => setError(String(e?.message || e)))
  }, [])
  useEffect(() => {
    load()
    const t = setInterval(load, 10_000)
    return () => clearInterval(t)
  }, [load])

  const patch = useCallback(async (p: Record<string, unknown>) => { setView(await writeOffload(GLASS_OFFLOAD_API, 'PATCH', '', p)) }, [])
  const ctx = useMemo<Ctx>(() => ({
    view,
    error,
    openSettings: () => setOpen(true),
    patch,
    isTarget: (provider: string, upstream?: string) => {
      const url = view?.config.target.url
      if (!url) return false
      return provider === targetProviderId(view?.config.target.name || '') || Boolean(upstream && upstream === hostOf(url))
    },
  }), [view, error, patch])

  return (
    <OffloadContext.Provider value={ctx}>
      {children}
      <OffloadDialog open={open} onOpenChange={setOpen} view={view} onSaved={setView} />
    </OffloadContext.Provider>
  )
}

/** The endpoint's display name for a row it answered, else null. */
export function useTargetLabel(aliases?: Set<string>): (provider: string, upstream?: string) => string | null {
  const { view, isTarget } = useOffload()
  const name = view?.config.target.name || ''
  return useCallback(
    (provider: string, upstream?: string) => (isTarget(provider, upstream) || aliases?.has(provider) ? name : null),
    [isTarget, name, aliases],
  )
}

/** Header: where the switch is, visible on every tab. */
export function OffloadPill() {
  const { view, openSettings } = useOffload()
  const s = offloadStatus(view)
  return (
    <button
      onClick={openSettings}
      data-testid="offload-pill"
      title="Offload easy calls to your own endpoint — click to change"
      className="flex items-center gap-2 rounded-md border px-2.5 py-1 text-xs text-muted-foreground hover:bg-muted"
    >
      <span className={cn('h-2 w-2 rounded-full', TONE_DOT[s.tone])} />
      Offload: <span className="text-foreground">{s.label}</span>
    </button>
  )
}

const AGENT_NOTE: Record<Agent, string> = {
  opencode: 'reaches glass by its configuration (relay)',
  pi: 'intercepted: glass answers in place of the provider',
  copilot: 'intercepted: glass answers in place of the provider',
}
const BAND_NOTE: Record<Band, string> = {
  small: 'titles, summaries, one-line questions — the agent picked a mini / haiku-class model',
  medium: 'an ordinary turn on a sonnet-class model',
  high: 'an opus-class model or high reasoning effort',
}

function Section({ title, children, note, aside }: { title: string; children: ReactNode; note?: ReactNode; aside?: ReactNode }) {
  return (
    <section className="space-y-2 rounded-md border p-3">
      <div className="flex items-center gap-2">
        <span className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{title}</span>
        {aside && <span className="ml-auto text-[11px] text-muted-foreground">{aside}</span>}
      </div>
      {note && <p className="text-xs text-muted-foreground">{note}</p>}
      {children}
    </section>
  )
}

/** A number field that keeps what is typed; only a positive number reaches the draft. */
function NumberInput({ value, onNumber, className, testId, title }: {
  value: number
  onNumber: (n: number) => void
  className?: string
  testId?: string
  title?: string
}) {
  const [text, setText] = useState(String(value))
  useEffect(() => { setText(String(value)) }, [value])
  return (
    <Input
      type="number"
      min={1}
      className={cn('h-8 text-xs', className)}
      value={text}
      title={title}
      data-testid={testId}
      onChange={(e) => {
        setText(e.target.value)
        const n = Number(e.target.value)
        if (e.target.value.trim() !== '' && Number.isFinite(n) && n > 0) onNumber(n)
      }}
    />
  )
}

/**
 * The draft, the key field, Test and Save of one OffloadForm — the same for
 * glass's dialog and coding's tab. A fresh draft each time `open` turns true;
 * polling the view does not overwrite edits.
 */
export function useOffloadEditor(api: OffloadApi, view: OffloadView | null, open: boolean, onSaved: (v: OffloadView) => void) {
  const [draft, setDraft] = useState<OffloadConfig | null>(null)
  const [key, setKey] = useState('')
  const [keyClear, setKeyClear] = useState(false)
  const [busy, setBusy] = useState('')
  const [err, setErr] = useState('')
  const [tested, setTested] = useState<OffloadView['health'] | null>(null)

  useEffect(() => {
    if (open && view) { setDraft(structuredClone(view.config)); setKey(''); setKeyClear(false); setErr(''); setTested(null) }
    // A view that arrives after opening (coding loads it with the dialog) seeds the draft once.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, Boolean(view)])

  const dirty = Boolean(draft && view) && (JSON.stringify(draft) !== JSON.stringify(view?.config) || key !== '' || keyClear)

  /** Persist the draft (and a typed key); the saved view, or null when nothing changed. Throws on refusal. */
  const save = async (): Promise<OffloadView | null> => {
    if (!draft || !dirty) return null
    setBusy('save'); setErr('')
    try {
      let v = await writeOffload(api, 'PATCH', '', draft)
      if (key || keyClear) v = await writeOffload(api, 'PUT', '/key', { key: keyClear ? '' : key })
      onSaved(v)
      setKey(''); setKeyClear(false)
      return v
    } catch (e) {
      setErr(String((e as Error).message))
      throw e
    } finally { setBusy('') }
  }

  // Test what is typed: save the endpoint fields first (offload stays as it is).
  const test = async () => {
    if (!draft) return
    setBusy('test'); setErr('')
    try {
      await writeOffload(api, 'PATCH', '', { target: { name: draft.target.name, url: draft.target.url } })
      if (key || keyClear) await writeOffload(api, 'PUT', '/key', { key: keyClear ? '' : key })
      const v = await writeOffload(api, 'POST', '/test', {})
      setTested(v.health); onSaved(v); setKey(''); setKeyClear(false)
    } catch (e) { setErr(String((e as Error).message)) } finally { setBusy('') }
  }

  return { draft, setDraft, key, setKey, keyClear, setKeyClear, busy, err, tested, dirty, save, test }
}

export type OffloadEditor = ReturnType<typeof useOffloadEditor>

/** What only coding has, shown in its tab of the form. */
export interface CodingOffloadInfo {
  /** The routing target the shared settings apply to (qwen-local). */
  provider: string
  /** Per band: which kinds of work the target serves it for (fg, bg); null = not offloaded. */
  scopes: Record<Band, string[] | null>
  /** The network the target answers on, and the network this machine is on. */
  requireNetwork: string | null
  network: string
  /** The team-wide switch (Routing tab). */
  globalEnabled: boolean
}

/**
 * This machine's offload, field for field the same in glass and coding. `variant`
 * only changes the words around what glass alone does (its agents, its
 * classifier) and adds coding's own facts (`coding`).
 */
export function OffloadForm({ editor, view, variant, coding }: {
  editor: OffloadEditor
  view: OffloadView
  variant: 'glass' | 'coding'
  coding?: CodingOffloadInfo
}) {
  const { draft, setDraft, key, setKey, keyClear, setKeyClear, busy, tested } = editor
  if (!draft) return null
  // Functional updates: two edits in one tick must not overwrite each other.
  const set = (p: Partial<OffloadConfig> | ((d: OffloadConfig) => Partial<OffloadConfig>)) =>
    setDraft((d) => (d ? { ...d, ...(typeof p === 'function' ? p(d) : p) } : d))
  const setTarget = (p: Partial<OffloadConfig['target']>) => set((d) => ({ target: { ...d.target, ...p } }))
  const setModel = (b: Band, m: string) => set((d) => ({ target: { ...d.target, models: { ...d.target.models, [b]: m } } }))
  // The draft holds the whole map; the server merges per band, and null clears one.
  const setThinking = (b: Band, on: boolean) => set((d) => ({ target: { ...d.target, thinking: { ...(d.target.thinking || {}), [b]: on } } }))
  const setLimit = (k: 'maxInputTokens' | 'timeoutMs', b: Band, n: number) => set((d) => ({ [k]: { ...d[k], [b]: n } }))
  const draftThinking = draft.target.thinking || {}
  const vision = { ...VISION_DEFAULT, ...(draft.target.vision || {}) }
  const setVision = (p: Partial<OffloadVision>) => set((d) => ({ target: { ...d.target, vision: { ...VISION_DEFAULT, ...(d.target.vision || {}), ...p } } }))
  // Only a verdict about the URL in the field: none before a URL is typed or checked.
  const health = (() => {
    const h = tested ?? view.health
    return draft.target.url && h.checkedAt && h.url === draft.target.url.trim().replace(/\/+$/, '') ? h : null
  })()
  const models = health?.reachable ? health.models : []
  const glassOnly = variant === 'coding'
    ? <Badge variant="outline" className="text-[10px] font-normal">glass only</Badge>
    : null
  const where = view.settings?.file

  return (
    <div className="space-y-3" data-testid="offload-form">
      <label className="flex items-center gap-3 rounded-md border p-3">
        <Checkbox checked={draft.enabled} onCheckedChange={(c) => set({ enabled: c === true })} data-testid="offload-enabled" />
        <span className="text-sm font-medium">Offload easy calls</span>
        <span className="ml-auto text-xs text-muted-foreground">applies to the next call — no restart</span>
      </label>

      {where && (
        <p className="text-[11px] text-muted-foreground" data-testid="offload-shared-note">
          This machine&apos;s setting, shared by glass and coding: <span className="font-mono">{where}</span>
          {view.settings?.exists === false && ' — not written yet; saving creates it from what is shown'}
        </p>
      )}
      {variant === 'coding' && view.settings?.error && (
        <div className="text-xs text-amber-600 dark:text-amber-400" data-testid="offload-not-applied">{view.settings.error}</div>
      )}
      {variant === 'coding' && coding && (!coding.globalEnabled || (coding.requireNetwork && coding.requireNetwork !== coding.network)) && (
        <div className="text-xs text-amber-600 dark:text-amber-400" data-testid="offload-coding-inactive">
          {!coding.globalEnabled
            ? 'coding: semantic offload is switched off team-wide (Routing tab) — these settings take effect once it is on.'
            : `coding: ${coding.provider} answers only on the ${coding.requireNetwork} network; this machine is on ${coding.network}, so coding offloads nothing here now.`}
        </div>
      )}

      {view.standard && (
        <Section title="Standard model" aside={<span className="font-mono">{view.standard.provider}</span>} note={<>
          What answers a <span className="font-mono">proxy-auto</span> turn of {view.standard.agents.join(', ') || 'the agents'} that
          is <em>not</em> demoted to the endpoint below — one model, whatever band the agent declared. A model picked in the
          agent answers as picked and is never demoted.
          {variant === 'glass' && <> This is coding&apos;s proxy on this machine: it applies to the agents that reach it
            (pi does when coding is installed); a call glass passes straight to the agent&apos;s provider keeps the agent&apos;s
            own model.</>}
        </>}>
          <div className="grid grid-cols-[110px_1fr] items-center gap-2 text-sm">
            <span className="text-muted-foreground">Model</span>
            <select className="h-8 w-full rounded-md border bg-background px-2 text-xs" data-testid="offload-standard-model"
              value={draft.standardModel || ''} onChange={(e) => set({ standardModel: e.target.value })}>
              <option value="">{view.standard.fileDefault ? `routing file default — ${view.standard.fileDefault}` : 'routing file default — band table'}</option>
              {[...new Set([draft.standardModel, ...view.standard.choices].filter(Boolean) as string[])].map((m) => <option key={m} value={m}>{m}</option>)}
            </select>
          </div>
          <p className="text-[11px] text-muted-foreground" data-testid="offload-standard-in-force">
            In force: <span className="font-mono">{view.standard.model || 'band table'}</span>
            {view.standard.override ? ' (this machine)' : ' (routing file)'}
          </p>
        </Section>
      )}

      <Section title="Endpoint" aside={variant === 'coding' && coding ? <>coding routes it as <span className="font-mono">{coding.provider}</span></> : undefined}>
        <div className="grid grid-cols-[110px_1fr] items-center gap-2 text-sm">
          <span className="text-muted-foreground">Name</span>
          <Input value={draft.target.name} onChange={(e) => setTarget({ name: e.target.value })} placeholder="local" />
          <span className="text-muted-foreground">URL</span>
          <Input value={draft.target.url} onChange={(e) => setTarget({ url: e.target.value })}
            placeholder="http://host:8000/v1" data-testid="offload-url" />
          <span className="text-muted-foreground">API key</span>
          <div className="flex items-center gap-2">
            <Input type="password" value={key} onChange={(e) => { setKey(e.target.value); setKeyClear(false) }}
              placeholder={keyClear ? 'removed on save' : view.keySet ? 'set — type to replace' : 'none'} autoComplete="off" data-testid="offload-key" />
            {view.keySet && !keyClear && <Button variant="outline" size="sm" onClick={() => { setKeyClear(true); setKey('') }}>Clear</Button>}
          </div>
          <span className="text-muted-foreground">Calls at once per server</span>
          <div className="flex items-center gap-2">
            <NumberInput className="w-24" value={draft.maxInFlight} onNumber={(n) => set({ maxInFlight: Math.round(n) })} testId="offload-max-in-flight" />
            <span className="text-xs text-muted-foreground">{(health?.servers && Math.max(0, ...Object.values(health.servers)) > 1) ? 'behind a router: times the servers that have the model; ' : ''}more go to the agent&apos;s provider</span>
          </div>
        </div>
        <div className="flex items-center gap-3 text-xs">
          <Button variant="outline" size="sm" onClick={editor.test} disabled={!draft.target.url || busy !== ''}>
            {busy === 'test' ? 'Testing…' : 'Test'}
          </Button>
          {health && (
            <span data-testid="offload-health" className={health.reachable ? 'text-emerald-600 dark:text-emerald-400' : 'text-amber-600 dark:text-amber-400'}>
              {health.reachable
                ? `reachable · ${health.latencyMs} ms · ${health.models.length} model${health.models.length === 1 ? '' : 's'}`
                : `not reachable — ${health.error}`}
            </span>
          )}
          <span className="ml-auto text-right text-muted-foreground">
            the key is {view.keyFile || 'CLUSTER_OPS_KEY'} in {view.keyPath || view.settings?.envFile || 'the shared .env'} — owner-only, never shown again
          </span>
        </div>
        {view.keyProblem && <div className="text-xs text-amber-600 dark:text-amber-400">{view.keyProblem}</div>}
      </Section>

      <Section title="Which calls" note={<>
        A call is offloaded only if its band is ticked and the endpoint has a model for it; a prompt larger than the
        band&apos;s limit, or an answer slower than its time, stays with the agent&apos;s provider. Turns that carry
        tool results stay with the agent&apos;s provider. <em>Thinking</em>: a reasoning model (qwen3.8-27b) thinks
        first by default; off sends <span className="font-mono">enable_thinking: false</span> and answers a short
        prompt in ~0.2 s instead of spending the wait on reasoning.
      </>}>
        <table className="w-full text-sm">
          <thead>
            <tr className="text-left text-[11px] text-muted-foreground">
              <th className="w-6 font-normal" />
              <th className="font-normal">Band</th>
              <th className="font-normal">Model</th>
              <th className="font-normal">Thinking</th>
              <th className="font-normal">Max input tokens</th>
              <th className="font-normal">Answer within (s)</th>
              {variant === 'coding' && <th className="font-normal" title="coding only: which kinds of work the target serves this band for">Serves</th>}
            </tr>
          </thead>
          <tbody>
            {BANDS.map((b) => (
              <tr key={b} className="border-t border-border/50" data-testid={`offload-band-${b}`}>
                <td className="py-1.5">
                  <Checkbox checked={draft.bands.includes(b)} data-testid={`offload-band-on-${b}`}
                    onCheckedChange={(c) => set((d) => ({ bands: BANDS.filter((x) => (x === b ? c === true : d.bands.includes(x))) }))} />
                </td>
                <td className="py-1.5 pr-2 font-mono text-xs" title={BAND_NOTE[b]}>{b}</td>
                <td className="py-1.5 pr-2">
                  {models.length ? (
                    <select className="h-8 w-full min-w-[150px] rounded-md border bg-background px-2 text-xs" value={draft.target.models[b]}
                      onChange={(e) => setModel(b, e.target.value)} data-testid={`offload-model-${b}`}>
                      <option value="">— no model —</option>
                      {[...new Set([draft.target.models[b], ...models].filter(Boolean))].map((m) => <option key={m} value={m}>{m}</option>)}
                    </select>
                  ) : (
                    <Input className="h-8 min-w-[150px] text-xs" value={draft.target.models[b]} placeholder="model id (Test lists them)"
                      onChange={(e) => setModel(b, e.target.value)} data-testid={`offload-model-${b}`} />
                  )}
                </td>
                <td className="py-1.5 pr-2">
                  <label className="flex items-center gap-1.5 text-xs" title={b in draftThinking
                    ? `thinking ${draftThinking[b] ? 'on' : 'off'} for ${b}`
                    : `no setting: the model's default (qwen3.8-27b thinks) — tick or untick to set it`}>
                    <Checkbox checked={draftThinking[b] !== false} onCheckedChange={(c) => setThinking(b, c === true)}
                      data-testid={`offload-thinking-${b}`} />
                    {!(b in draftThinking) && <span className="text-muted-foreground">default</span>}
                  </label>
                </td>
                <td className="py-1.5 pr-2">
                  <NumberInput className="w-28" value={draft.maxInputTokens[b]} onNumber={(n) => setLimit('maxInputTokens', b, Math.round(n))}
                    testId={`offload-max-tokens-${b}`} title={`a ${b} prompt larger than this stays with the agent's provider`} />
                </td>
                <td className="py-1.5 pr-2">
                  <NumberInput className="w-20" value={draft.timeoutMs[b] / 1000} onNumber={(n) => setLimit('timeoutMs', b, Math.round(n * 1000))}
                    testId={`offload-timeout-${b}`} title={`no ${b} answer within this, and the agent's provider answers`} />
                </td>
                {variant === 'coding' && (
                  <td className="py-1.5 text-xs" data-testid={`offload-scope-${b}`}
                    title="Foreground (your conversation) and background (cognitive services). A band ticked here that coding did not serve before takes foreground work only; widen it in llm-routing.machine.yaml.">
                    {draft.bands.includes(b) && coding?.scopes[b]
                      ? coding.scopes[b]!.join(' + ')
                      : draft.bands.includes(b) ? 'fg (after save)' : <span className="text-muted-foreground">—</span>}
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-t border-border/50 pt-2 text-sm" data-testid="offload-vision">
          <span className="w-24 text-xs font-medium" title="A turn that carries images goes to this model instead of the band's text model">Image model</span>
          {models.length ? (
            <select className="h-8 min-w-[150px] rounded-md border bg-background px-2 text-xs" value={vision.model}
              onChange={(e) => setVision({ model: e.target.value })} data-testid="offload-vision-model">
              <option value="">— none: text only —</option>
              {[...new Set([vision.model, ...models].filter(Boolean))].map((m) => <option key={m} value={m}>{m}</option>)}
            </select>
          ) : (
            <Input className="h-8 w-48 text-xs" value={vision.model} placeholder="none: text only"
              onChange={(e) => setVision({ model: e.target.value })} data-testid="offload-vision-model" />
          )}
          <span className="text-xs text-muted-foreground">max input tokens</span>
          <NumberInput className="w-24" value={vision.maxInputTokens} onNumber={(n) => setVision({ maxInputTokens: Math.round(n) })}
            testId="offload-vision-max-tokens" title="the image model's own ceiling — its context less room for the answer; the band's limit still applies" />
          <span className="text-xs text-muted-foreground">max images</span>
          <NumberInput className="w-16" value={vision.maxImages} onNumber={(n) => setVision({ maxImages: Math.round(n) })}
            testId="offload-vision-max-images" title="a turn with more images than this stays with the agent's provider" />
          {vision.model && health?.unloaded?.includes(vision.model) && (
            <span className="text-xs text-amber-600 dark:text-amber-400" data-testid="offload-vision-unloaded">
              the endpoint lists {vision.model} as not loaded — image turns stay with the agent&apos;s provider until it is
            </span>
          )}
          <span className="basis-full text-xs text-muted-foreground">
            Text models answer a request with an image with an error, so without an image model a turn carrying images
            stays with the agent&apos;s provider. With one, such a turn goes to it in its band — if the band is ticked,
            the prompt fits both limits and the images fit the count. Images from earlier turns go along up to the
            count; past it they are left out, never the current turn&apos;s.
          </span>
        </div>
        <label className="flex items-start gap-2 pt-1 text-sm">
          <Checkbox checked={draft.classifier} onCheckedChange={(c) => set({ classifier: c === true })} />
          <span>
            Ask the endpoint whether a first turn is easier than its model suggests {glassOnly}
            <span className="block text-xs text-muted-foreground">
              downgrade only, never up; counted as [D:n] in the status line
              {variant === 'coding' && ' — glass\'s; coding has its own classifier in llm-routing.yaml'}
            </span>
          </span>
        </label>
      </Section>

      <Section title="Agents" aside={glassOnly}>
        {variant === 'coding' && (
          <p className="text-xs text-muted-foreground">
            Which agents glass offloads. Through coding, every route offloads unless it says{' '}
            <span className="font-mono">offload: false</span> (Routing tab).
          </p>
        )}
        {OFFLOAD_AGENTS.map((a) => (
          <label key={a} className="flex items-center gap-2 text-sm">
            <Checkbox checked={draft.agents[a]} onCheckedChange={(c) => set((d) => ({ agents: { ...d.agents, [a]: c === true } }))} data-testid={`offload-agent-${a}`} />
            <span className="w-20">{a}</span>
            <span className="text-xs text-muted-foreground">{AGENT_NOTE[a]}</span>
          </label>
        ))}
        {/* No checkbox: a greyed-out unticked box read as "Claude is switched off",
            when only offloading is unavailable to it. */}
        <div className="text-xs text-muted-foreground" data-testid="offload-claude-note">
          claude always goes to Anthropic: an offload endpoint speaks the OpenAI wire, Claude Code
          the Anthropic one. Its calls are measured and priced as usual.
        </div>
      </Section>
    </div>
  )
}

function OffloadDialog({ open, onOpenChange, view, onSaved }: {
  open: boolean
  onOpenChange: (o: boolean) => void
  view: OffloadView | null
  onSaved: (v: OffloadView) => void
}) {
  const editor = useOffloadEditor(GLASS_OFFLOAD_API, view, open, onSaved)
  if (!editor.draft || !view) return null
  const save = async () => { try { await editor.save(); onOpenChange(false) } catch { /* shown in the footer */ } }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-3xl flex flex-col max-h-[88vh]" data-testid="offload-dialog">
        <DialogHeader className="flex-shrink-0">
          <DialogTitle>Offload easy calls</DialogTitle>
          <DialogDescription>
            By default glass only measures: every call goes, unchanged, to the provider your agent chose. With offload
            on, easy chat calls of the agents you pick are answered by an OpenAI-compatible endpoint you name — a model
            server on this machine or one on your network. Whenever that endpoint is unreachable, busy, too slow or
            fails before answering, the call goes to its own provider exactly as before.
          </DialogDescription>
        </DialogHeader>

        {/* The form scrolls; the footer stays below it, never over its last rows. */}
        <div className="flex-1 min-h-0 overflow-y-auto -mx-6 px-6">
          <OffloadForm editor={editor} view={view} variant="glass" />
        </div>

        <DialogFooter className="flex-shrink-0 items-center gap-2 border-t pt-3 sm:justify-between">
          <span className="text-xs text-muted-foreground">
            {view.counters && `since the daemon started: ${view.counters.offloaded} offloaded · ${view.counters.fellBack} fell back · ${view.counters.downgraded} demoted`}
            {editor.err && <span className="block text-destructive">{editor.err}</span>}
          </span>
          <div className="flex gap-2">
            <Button variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button>
            <Button onClick={save} disabled={!editor.dirty || editor.busy !== ''} data-testid="offload-save">{editor.busy === 'save' ? 'Saving…' : 'Save'}</Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
