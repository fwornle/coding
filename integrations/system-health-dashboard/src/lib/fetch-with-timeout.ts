/**
 * fetchJsonWithTimeout — a JSON GET that gives up after `timeoutMs` and fails with
 * a message naming the service, so a page can say WHICH backend did not answer
 * instead of showing its loading skeleton indefinitely.
 *
 * Three failures, three messages:
 *   - no answer within the budget   → "<service> did not answer within 10 s"
 *   - connection refused / reset    → "<service> is unreachable"
 *   - an HTTP error status          → "<service> answered HTTP 502: <details>"
 * The dashboard's own proxies answer `{ error, details }` on failure (server.js),
 * the obs-api experiment/kgbench routes `{ error, message }`; whichever of
 * details/message is present is included because it is what says why.
 */

export class ServiceFetchError extends Error {
  readonly kind: 'timeout' | 'unreachable' | 'http'
  readonly status: number | null

  constructor(message: string, kind: ServiceFetchError['kind'], status: number | null = null) {
    super(message)
    this.name = 'ServiceFetchError'
    this.kind = kind
    this.status = status
  }
}

export interface FetchWithTimeoutOptions {
  /** Shown in the message, e.g. "The health API (localhost:3033)". */
  service: string
  timeoutMs?: number
  /** Aborts early too, e.g. when the page unmounts. */
  signal?: AbortSignal
}

export async function fetchJsonWithTimeout<T>(url: string, { service, timeoutMs = 10_000, signal }: FetchWithTimeoutOptions): Promise<T> {
  const timeout = AbortSignal.timeout(timeoutMs)
  const combined = signal ? AbortSignal.any([timeout, signal]) : timeout
  let res: Response
  try {
    res = await fetch(url, { signal: combined })
  } catch (err) {
    if (timeout.aborted) {
      throw new ServiceFetchError(`${service} did not answer within ${Math.round(timeoutMs / 1000)} s`, 'timeout')
    }
    if (signal?.aborted) throw err
    throw new ServiceFetchError(`${service} is unreachable`, 'unreachable')
  }
  if (!res.ok) {
    let details = ''
    try {
      const body = await res.json() as { error?: unknown; details?: unknown; message?: unknown }
      details = [body.error, body.details, body.message].filter((x) => typeof x === 'string' && x).join(': ')
    } catch { /* not JSON */ }
    throw new ServiceFetchError(`${service} answered HTTP ${res.status}${details ? `: ${details}` : ''}`, 'http', res.status)
  }
  return await res.json() as T
}
