/**
 * The data side of the LLM Routing dialog's "This machine" section
 * (machine-offload-settings.tsx): the shape rapid-llm-proxy answers for
 * GET /api/llm/routing → `machine`, the operator's draft, and the
 * PUT /api/llm/routing/machine body built from it.
 */

export const MACHINE_BANDS = ['small', 'medium', 'high'] as const
export type MachineBand = typeof MACHINE_BANDS[number]
export const FOREGROUND_KEYS = ['max_input_tokens', 'timeout_ms', 'max_in_flight'] as const
export type ForegroundKey = typeof FOREGROUND_KEYS[number]

export interface MachineField<T> {
  value: T
  team: T
  source: 'team' | 'machine'
}

export interface MachineTargetView {
  provider: string
  enabled: MachineField<boolean | null>
  scope: MachineField<string[] | null>
  offloadBands: MachineField<unknown>
  foreground: Record<ForegroundKey, MachineField<number | null>>
  providerSettings: {
    baseUrl: MachineField<string | null>
    availableModels: MachineField<string[] | null>
    models: Record<MachineBand, MachineField<string | null>>
    /** null = the model's own default (qwen3.8-27b thinks). */
    thinking: Record<MachineBand, MachineField<boolean | null>>
    timeoutMs: MachineField<number | Record<string, number> | null>
  }
}

/** GET /api/llm/routing → `machine` (rapid-llm-proxy machine-settings.mjs). */
export interface MachineView {
  path: string | null
  exists: boolean
  /** applied | none | last-good | team-only — the last two mean the overlay did not load. */
  state: string
  error: string | null
  targets: MachineTargetView[]
}

/**
 * What the operator touched, per value. A key that is absent is untouched; null
 * means "back to the team value".
 */
export interface MachineDraft {
  models: Partial<Record<MachineBand, string | null>>
  thinking: Partial<Record<MachineBand, boolean | null>>
  foreground: Partial<Record<ForegroundKey, number | null>>
}

export const EMPTY_MACHINE_DRAFT: MachineDraft = { models: {}, thinking: {}, foreground: {} }

/** The effective value and source of one field once the draft is applied. */
export function effective<T>(f: MachineField<T>, touched: boolean, draft: T | null | undefined): { value: T; source: 'team' | 'machine' } {
  if (!touched) return { value: f.value, source: f.source }
  if (draft === null || draft === undefined) return { value: f.team, source: 'team' }
  return { value: draft as T, source: JSON.stringify(draft) === JSON.stringify(f.team) ? 'team' : 'machine' }
}

/** Whether the draft changes `f` at all (a reset of a team value, or the same value again, does not). */
function changes<T>(f: MachineField<T>, draft: T | null | undefined): boolean {
  if (draft === undefined) return false
  if (draft === null) return f.source === 'machine'
  return JSON.stringify(draft) !== JSON.stringify(f.value)
}

/**
 * The PUT /api/llm/routing/machine body for `draft` on `target`, or null when
 * nothing changes. A band model the provider does not list in available_models
 * would be refused by the proxy's loader, so picking one of the endpoint's other
 * models also adds it to this machine's available_models.
 */
export function machineEditBody(target: MachineTargetView | null, draft: MachineDraft): Record<string, unknown> | null {
  if (!target) return null
  const ps = target.providerSettings
  const models: Record<string, string | null> = {}
  const thinking: Record<string, boolean | null> = {}
  const foreground: Record<string, number | null> = {}
  for (const b of MACHINE_BANDS) {
    if (b in draft.models && changes(ps.models[b], draft.models[b])) models[b] = draft.models[b] ?? null
    if (b in draft.thinking && changes(ps.thinking[b], draft.thinking[b])) thinking[b] = draft.thinking[b] ?? null
  }
  for (const k of FOREGROUND_KEYS) {
    if (k in draft.foreground && changes(target.foreground[k], draft.foreground[k])) foreground[k] = draft.foreground[k] ?? null
  }
  const provider: Record<string, unknown> = {}
  if (Object.keys(models).length) {
    provider.models = models
    const listed = ps.availableModels.value ?? []
    const picked = Object.values(models).filter((m): m is string => !!m && !listed.includes(m))
    if (picked.length) provider.available_models = [...listed, ...new Set(picked)]
  }
  if (Object.keys(thinking).length) provider.thinking = thinking
  const body: Record<string, unknown> = {}
  if (Object.keys(provider).length) body.providers = { [target.provider]: provider }
  if (Object.keys(foreground).length) {
    body.semantic_routing = { targets: { [target.provider]: { foreground } } }
  }
  return Object.keys(body).length ? body : null
}
