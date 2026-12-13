// KM roadmap P5 — an entity's trust, as km-core computed and stored it
// (`metadata.trust`: score + the components it was built from), with the
// entity's cite. Shared by the VKB entity panel (Confidence sub-tab) and the
// VOKB node details. Renders nothing when the entity carries no trust yet:
// the OKB has none until OKM stores it, and inventing one here would be a
// second, disagreeing trust model.

export interface StoredTrust {
  score: number
  authority?: number
  freshness?: number
  verification?: number | null
  confirmations?: number
  feedback?: number
  basis?: { authority?: string; freshness?: string; verification?: string | null }
  computedAt?: string
}

/** `metadata.trust` when it is a usable trust record. */
export function readTrust(metadata: Record<string, unknown> | undefined | null): StoredTrust | null {
  let t: unknown = metadata?.trust
  if (typeof t === 'string' && t.startsWith('{')) {
    try { t = JSON.parse(t) } catch { return null }
  }
  if (!t || typeof t !== 'object') return null
  const rec = t as Record<string, unknown>
  return typeof rec.score === 'number' && Number.isFinite(rec.score) ? (rec as unknown as StoredTrust) : null
}

const FRESHNESS_BASIS: Record<string, string> = {
  churn: 'churn-gated',
  age: 'age',
  review: 'since last review',
  overdue: 'review overdue',
}

/** km-core TRUST_FLOOR: below it, retrieval does not inject the entity. */
export const TRUST_FLOOR = 0.35

function band(score: number): { label: string; cls: string } {
  if (score < TRUST_FLOOR) return { label: 'Below floor', cls: 'bg-red-100 text-red-800 dark:bg-red-900/40 dark:text-red-200' }
  if (score < 0.6) return { label: 'Low', cls: 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-200' }
  if (score < 0.8) return { label: 'Moderate', cls: 'bg-sky-100 text-sky-800 dark:bg-sky-900/40 dark:text-sky-200' }
  return { label: 'High', cls: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-200' }
}

const pct = (n: number | null | undefined): string =>
  typeof n === 'number' && Number.isFinite(n) ? `${Math.round(n * 100)}%` : '—'

export interface TrustBlockProps {
  metadata: Record<string, unknown> | undefined | null
  /** `kb://<kb>/<entityType>/<id>`, shown so a reader can cite it. */
  cite?: string
}

export function TrustBlock({ metadata, cite }: TrustBlockProps) {
  const trust = readTrust(metadata)
  if (!trust) return null
  const b = band(trust.score)
  const rows: Array<[string, string, string | undefined]> = [
    ['Authority', pct(trust.authority), trust.basis?.authority],
    ['Freshness', pct(trust.freshness), FRESHNESS_BASIS[trust.basis?.freshness ?? 'age'] ?? trust.basis?.freshness],
    ['Verification', trust.verification == null ? 'not checkable' : pct(trust.verification), trust.basis?.verification ?? undefined],
    ['Confirmations', String(trust.confirmations ?? 0), undefined],
    ['Feedback', typeof trust.feedback === 'number' ? (trust.feedback >= 0 ? `+${trust.feedback}` : String(trust.feedback)) : '—', undefined],
  ]
  return (
    <div data-testid="trust-block" className="rounded border border-border px-2.5 py-2 text-xs space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <span className="font-semibold">Trust</span>
        <span data-testid="trust-score" className={`rounded px-1.5 py-0.5 font-medium tabular-nums ${b.cls}`}>
          {b.label} · {pct(trust.score)}
        </span>
      </div>
      <dl className="grid grid-cols-[auto_auto_1fr] gap-x-2 gap-y-0.5 tabular-nums">
        {rows.map(([k, v, why]) => (
          <div key={k} className="contents">
            <dt className="text-muted-foreground">{k}</dt>
            <dd>{v}</dd>
            <dd className="text-muted-foreground truncate" title={why}>{why ?? ''}</dd>
          </div>
        ))}
      </dl>
      {cite && (
        <div className="pt-1 border-t border-border">
          <span className="text-muted-foreground">Cite </span>
          <code data-testid="trust-cite" className="font-mono break-all select-all">{cite}</code>
        </div>
      )}
      {trust.computedAt && (
        <div className="text-[10px] text-muted-foreground">computed {trust.computedAt.slice(0, 16).replace('T', ' ')}</div>
      )}
    </div>
  )
}
