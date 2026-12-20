// PATTERN SOURCES:
//   integrations/system-health-dashboard/src/store/middleware/apiMiddleware.ts:10-30 (fetch+throw idiom)
//   integrations/system-health-dashboard/src/pages/digests.tsx:29-34 (envelope `body.data` shape)
//   lib/km-core/src/api/handlers/ontology.ts:50-68 (canonical /api/v1 routes)
//   45-PATTERNS.md § ApiClient.ts (the class structure)
//
// km-core /api/v1 REST client + Phase 44 typed-views endpoints.
//
// The `?withDisplay=true` ontology branch targets Plan 04's extension (the server
// side lands later). Until Plan 04 ships, the existing handler returns a string
// array — we transparently map it to `[{name: s}]` so the graph renderer in Plan
// 02 sees a uniform shape regardless of which side ships first.

import type { Digest, Insight, Observation, ConfidencePayload } from './schemas'
import { ConfidencePayloadSchema } from './schemas'
import { canonicalizeRelationType } from '@/graph/relation-types'

/** Observation/Digest history the graph loads (see listEntities). */
const HISTORY_DAYS = 14

interface ApiSuccess<T> { success: true; data: T }
interface ApiError { success: false; error: string }

/**
 * km-core canonical entity shape (Phase 44 /api/v1/entities).
 *
 * Kept byte-aligned with `graph/types.ts` Entity — the two are duplicated so
 * `graph/` stays dependency-free for fast vitest runs, which means they must be
 * changed together. Both mirror km-core's `EntityWireSchema`
 * (lib/km-core/src/api/contracts.ts:157). See the long note on the graph/ copy
 * for why the index signature and the phantom provenance fields are gone.
 */
export interface Entity {
  id: string
  name: string
  entityType?: string
  ontologyClass: string
  layer?: 'evidence' | 'pattern'
  description?: string | null
  createdAt?: string
  updatedAt?: string
  metadata?: Record<string, unknown>
}

/** km-core canonical relation shape (Phase 44 /api/v1/relations). */
export interface Relation {
  from: string
  to: string
  type?: string
  [k: string]: unknown
}

/**
 * One predefined entry from config/teams/ (obs-api GET /api/teams).
 *
 * `kind` is load-bearing and must not be flattened away: a 'team' is an owner,
 * a 'project' is a body of work (the contract is stated on TeamOntologyConfig
 * in src/knowledge-management/types.ts). The rail renders them as separate
 * groups for exactly that reason.
 *
 * `id` is the lowercased team name, which is what entity `metadata.team`
 * carries — the config spells ReSi, the graph spells resi.
 */
export interface TeamRegistryEntry {
  id: string
  label: string
  kind: 'team' | 'project'
  description: string
  /** The project ids this team covers (its repos', T6). Absent on backends
   *  that predate it — the team then covers the project named like it. */
  projects?: string[]
}

/** One clustering rule for dynamically created views (config/teams/view-groups.json). */
export interface ViewGroupRule {
  id: string
  label: string
  /** JavaScript regex SOURCE, matched case-insensitively against a team id. */
  match: string
  description: string
}

export interface TeamRegistry {
  teams: TeamRegistryEntry[]
  viewGroups: ViewGroupRule[]
  /**
   * The installation's tenant — what an entity with no team and no project
   * belongs to (see graph/team-of.ts). null when the backend does not know:
   * the OKB backend, an unconfigured install, an unreachable registry.
   */
  scope: string | null
  /**
   * The user's team selection (`active:` in ~/.coding/teams.yaml, edited in
   * Dashboard → Teams). Empty = all teams. The viewer starts from it.
   */
  active: string[]
}

/** The "no registry" answer — see ApiClient.listTeams, which never rejects. */
export const EMPTY_TEAM_REGISTRY: TeamRegistry = { teams: [], viewGroups: [], scope: null, active: [] }

/**
 * listRelations return shape. `total` always equals `relations.length`: both
 * backends (km-core and OKM HEAD) serve the whole edge set on /api/v1 and the
 * viewer renders all of it.
 */
export interface RelationsResult {
  relations: Relation[]
  total: number
}

/** One hit from `GET /api/v1/search`. */
export interface SearchResult {
  nodeId: string
  name: string
  entityType: string
  layer: string
  score: number
  description?: string
}

/** Entity id of a search hit: OKM prefixes it with the layer ("pattern:<uuid>"). */
export function entityIdOf(nodeId: string): string {
  const m = /^(?:evidence|pattern):(.+)$/.exec(nodeId)
  return m ? m[1] : nodeId
}

/** One community from `GET /api/v1/clusters`. */
export interface GraphCluster {
  id: number | string
  nodeIds: string[]
  size?: number
}

/** Ontology class — pre-Plan-04 returns `string[]`, post-Plan-04 returns objects. */
export interface OntologyClass {
  name: string
  level?: number
  parent?: string | null
  display?: {
    color?: string
    icon?: string
    shape?: string
  }
}

/**
 * Phase 55 — confidence payload returned by `/api/v1/entities/:id/confidence`.
 * UI-SPEC §18 row 8. Backend wired in Plan 55-06; the EntityDetailPanel
 * Confidence sub-tab consumes this lazily and falls back to a client
 * heuristic on 404 / network error (UI-SPEC §16).
 *
 * 2026-09-25: the shape used to be DECLARED here as
 * `{ overall: { score, label }, segments: [{ runId, score, label }] }` and had
 * never matched the wire. It now comes from `api/schemas.ts`, derived from the
 * handler, and is parsed rather than cast — see the note there.
 */
export type { ConfidenceSegment, ConfidencePayload } from './schemas'

/** Phase 44 typed-view envelope shape (matches Pitfall 2 envelope in typed-views.test.js). */
export interface TypedViewEnvelope<T> {
  data: T[]
  total: number
  limit: number
  offset: number
}

/** A failed entity write. `transient` marks the causes worth retrying —
 *  today only obs-api's hydration gate, which answers 503 until the graph
 *  store is open. A caller should say "starting up, try again" for those and
 *  surface everything else as a real failure. */
export class EntityUpdateError extends Error {
  readonly transient: boolean
  constructor(message: string, transient: boolean) {
    super(message)
    this.name = 'EntityUpdateError'
    this.transient = transient
  }
}

/**
 * `GET /api/v1/enrich/sources/preview` — the enrichment finding set.
 *
 * `findings` is CAPPED server-side (200 rows) while `total` is not, so the
 * panel must enumerate from `findings` and count from `total`; `truncated`
 * says when those two disagree.
 */
export interface SourceEnrichmentFinding {
  id: string
  name: string
  ontologyClass: string | null
  /** How many refs this row would gain (0 when only occurrences apply). */
  sourceRefs: number
  occurrences: number
  /** Which derivations fired: `insight-document`, `evidence-edge`, or both. */
  from: string[]
}

export interface SourceEnrichmentCounts {
  docsOnly: number
  edgesOnly: number
  both: number
  skippedMarker: number
  noSource: number
}

export interface SourceEnrichmentPreview {
  total: number
  counts: SourceEnrichmentCounts
  /** Insight documents on disk, and active entities considered. */
  docCount: number
  entityCount: number
  truncated: boolean
  findings: SourceEnrichmentFinding[]
}

export interface SourceEnrichmentAccepted {
  accepted: boolean
  /** True when this call joined a run already in flight. */
  attached: boolean
  dryRun: boolean
  jobId: number | null
}

export interface SourceEnrichmentResult {
  dryRun: boolean
  written: number
  planned: number
  counts: SourceEnrichmentCounts
  failureCount?: number
  failures?: Array<{ id: string; name: string; error: string }>
}

export interface SourceEnrichmentStatus {
  inflight: {
    startedAt: string | null
    progress: { done: number; total: number; dryRun: boolean } | null
  } | null
  lastJob: {
    id: number | null
    finishedAt: string | null
    result: SourceEnrichmentResult | null
    error: { message: string } | null
  }
}

// ── KM roadmap P1: changesets (`/api/v1/changesets`, km-core CurationGate) ──

export type ChangeSetStatus =
  | 'proposed' | 'applied' | 'held' | 'accepted' | 'rejected' | 'discarded' | 'failed' | 'reverted'

/** One write op inside a changeset (km-core BatchOp, as JSON). */
export type ChangeSetOp =
  | { type: 'putEntity'; entity: Partial<Entity> & { name: string; entityType: string } }
  | { type: 'deleteEntity'; id: string }
  | { type: 'addRelation'; relation: Relation }
  | { type: 'removeRelation'; relation: Relation }
  | { type: 'mergeAttributes'; id: string; attributes: Record<string, unknown> }

/** An ontology class edit (km-core OntologyOp, P6), kind `ontology` only. */
export type OntologyOp =
  | {
      type: 'putClass'
      file: string
      className: string
      classDef: { extends?: string; description: string; category?: string; relationships: Record<string, string[]> }
    }
  | { type: 'deleteClass'; file: string; className: string }

export interface ChangeSet {
  id: string
  source: string
  kind: string
  ops: ChangeSetOp[]
  ontologyOps?: OntologyOp[]
  provenance: { provider: string; model: string; runId: string; timestamp: string }
  rationale: string
  evidence: Array<{ kind: string; ref: string; excerpt?: string }>
  groupId?: string
  layer?: string
  createdAt: string
  status: ChangeSetStatus
  decision?: { action: 'apply' | 'hold' | 'discard'; rule: number; reason: string; similarity?: number | null; similarTo?: string; at: string }
  review?: { by: string; at: string; note?: string }
  appliedAt?: string
  error?: string
  /** What revert puts back. Present on an applied/accepted changeset that can
   *  be undone; absent once reverted, and on changesets from before undo existed. */
  undo?: unknown
  /** Each revert: who, when, and whether it went back to review (`hold`). */
  reverts?: Array<{ by: string; at: string; note?: string; hold: boolean }>
  /** Kind `source-edit` (km-core ≥ 0.2.3): edits to Confluence, a pack or code. */
  sourceEdits?: SourceEdit[]
  /** The alignment finding a source-edit changeset came from. */
  finding?: AlignFinding
  /** What carrying out an accepted source-edit did (km-core ≥ 0.2.4; `align apply`). */
  outcomes?: SourceEditOutcome[]
  /** The gap miner's check before proposing (lib/kb-gaps/verify.mjs). */
  verification?: ChangeSetVerification
}

/**
 * A draft checked before it was proposed: the questions that triggered it
 * asked again with the draft as an unsaved candidate, and its code claims
 * checked against the repo. `failed` drafts are normally not proposed.
 */
export interface ChangeSetVerification {
  status: 'verified' | 'unverified' | 'failed'
  reason: string
  at: string
  questions: Array<{
    question: string
    injected?: boolean
    rank?: number | null
    similarity?: number
    droppedAt?: string | null
    error?: string
  }>
  claims?: { total: number; verified: number; failing: string[] }
}

/** One attempt at carrying out an accepted source edit. `edit` -1 = the changeset as a whole. */
export interface SourceEditOutcome {
  edit: number
  action: string
  status: 'done' | 'failed' | 'skipped'
  ref?: string
  error?: string
  by: string
  at: string
}

/** What accepting a source-alignment finding does, per source kind and finding kind. */
export type AlignActions = Record<string, Record<string, string>>

/** The KB's source-alignment settings (written by the config button). */
export interface AlignSettings {
  settings: { actions?: AlignActions }
  by: string
  at: string
}

/** An edit to a source outside the graph (km-core SourceEdit). */
export interface SourceEdit {
  target: { kind: string; source: string; itemId: string; title?: string; url?: string; locator?: Record<string, unknown> }
  current: string
  proposed: string
  action: string
}

/** One side of an alignment finding (coding lib/align). */
export interface AlignSide {
  role: 'target' | 'other'
  source: string
  sourceKind: string
  itemId: string
  title?: string
  url?: string
  locator?: { lines?: [number, number]; pageId?: string; version?: string; path?: string; commit?: string; [k: string]: unknown }
  quote: string
  quoteVerified: boolean
}

export interface AlignFinding {
  id: string
  kind: string
  topic: string
  priority: string
  sides: AlignSide[]
  supports: { side: string; reason: string; by: 'judge' | 'precedence' | 'one-reading' }
  readings: { agree: boolean | null; first?: { supports: string; reason: string }; second?: { real: boolean; supports: string; reason: string } | 'pending' | null }
}

export type ChangeSetSummary = { kb: string; heldOldestAt: string | null } & Record<ChangeSetStatus, number>

/** The backend has no /changesets routes (gate not configured there yet). */
export class ChangesetsUnavailableError extends Error {
  constructor(base: string) {
    super(`${base} does not serve /api/v1/changesets`)
    this.name = 'ChangesetsUnavailableError'
  }
}

export interface ApiClientOptions {
  /** The backend mounts `/api/v1/enrich/*` (obs-api does, OKM does not).
   *  Defaults to true. */
  sourceEnrichment?: boolean
}

export class ApiClient {
  // Both backends serve the same /api/v1 contract: km-core (obs-api :12436)
  // and OKM HEAD (:8090, which also mounts /api/okm/* for its own panels).
  constructor(
    private readonly baseUrl: string,
    private readonly options: ApiClientOptions = {},
  ) {}

  /** Expose baseUrl for diagnostics + error-banner copy. */
  get base(): string {
    return this.baseUrl
  }

  private async get<T>(path: string): Promise<T> {
    const url = `${this.baseUrl}${path}`
    const res = await fetch(url, { headers: { Accept: 'application/json' } })
    if (!res.ok) {
      throw new Error(`${url} → HTTP ${res.status}`)
    }
    const body = (await res.json()) as ApiSuccess<T> | ApiError
    if (!body.success) {
      throw new Error(body.error)
    }
    return body.data
  }

  /**
   * Merge fields into one entity's metadata. THE FIRST WRITE THIS CLIENT MAKES.
   *
   * Every other method here is a GET, and that was true of the whole app until
   * 2026-09-25. So the shape of this one sets a precedent, and it is kept as
   * small as it can be:
   *
   *   - ONE endpoint. `PUT /api/v1/entities/:id` is live on obs-api (km-core
   *     is mounted without `readOnly`, observations-api-server.mjs:2532-2547)
   *     and merges via `mergeAttributes`, so a partial body is a partial
   *     update and unrelated fields are untouched.
   *   - NO optimistic update. The caller refetches. An optimistic write that
   *     later fails leaves the UI asserting something the store does not
   *     contain, and this app's whole problem right now is surfaces that
   *     disagree with their data.
   *   - 503 IS NOT FAILURE. `kmRouter` returns 503 until the store finishes
   *     hydrating (observations-api-server.mjs:2504-2509). Rendering that as
   *     an error teaches people the button is broken when it is merely early,
   *     so it gets its own marker for the caller to branch on.
   *
   * @throws {EntityUpdateError} with `transient: true` on 503.
   */
  async updateEntityMetadata(
    id: string,
    patch: Record<string, unknown>,
  ): Promise<void> {
    const safeId = encodeURIComponent(id)
    // READ-MODIFY-WRITE, and it is not optional.
    //
    // `mergeAttributes` merges TOP-LEVEL attributes, so `{metadata: {...}}`
    // replaces the whole metadata object rather than merging into it. Sending
    // just the field to change therefore DELETES every other key. Measured,
    // the hard way: one PUT of `{metadata:{parentId}}` took an entity from 15
    // metadata keys to 1, destroying `provenance`, `ontology`,
    // `parentEntityName` and the rest. (Restored from a snapshot; the entity
    // is intact. The lesson stays.)
    //
    // So read the current metadata and send the union. A GET-then-PUT is racy
    // in principle, but the alternative is a write that is destructive by
    // construction, and nothing else in this deployment writes entities.
    const current = await this.get<{ metadata?: Record<string, unknown> } | null>(
      `/api/v1/entities/${safeId}`,
    )
    if (current === null) {
      throw new EntityUpdateError(`No entity ${id} — nothing was written.`, false)
    }
    const metadata = { ...(current.metadata ?? {}), ...patch }
    const url = `${this.baseUrl}${`/api/v1/entities/${safeId}`}`
    const res = await fetch(url, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ metadata }),
    })
    if (res.status === 503) {
      throw new EntityUpdateError('The knowledge store is still starting up.', true)
    }
    if (!res.ok) {
      throw new EntityUpdateError(`${url} → HTTP ${res.status}`, false)
    }
    const body = (await res.json()) as ApiSuccess<unknown> | ApiError
    if (!body.success) {
      throw new EntityUpdateError(body.error, false)
    }
    // The handler answers `{success:true, data:null}` for an id it does not
    // hold, rather than 404 — deliberately, so a smoke probe can tell
    // "route missing" from "row missing" (entities.ts:168-171). For a write
    // that distinction inverts: a 200 that changed nothing is the one outcome
    // a caller must not read as success.
    if (body.data === null) {
      throw new EntityUpdateError(`No entity ${id} — nothing was written.`, false)
    }
    // VERIFY, because a 200 here does not mean the field landed. The handler
    // answers `{success:true,data:null}` for an id it does not hold rather
    // than 404, and a merge that silently dropped the patch would look
    // identical to one that applied it. A write nobody checked is how this
    // feature reported placing 11 rows while placing none.
    const written = (body.data as { metadata?: Record<string, unknown> } | undefined)?.metadata ?? {}
    for (const [key, value] of Object.entries(patch)) {
      if (written[key] !== value) {
        throw new EntityUpdateError(
          `${id}: server accepted the write but ${key} did not change.`,
          false,
        )
      }
    }
  }

  listEntities(): Promise<Entity[]> {
    // Opt out of km-core's default 1000-entity clip (entities.js:64 — "clip to
    // 1000 if no caller limit AND large"). Without it, a graph with >1000 nodes
    // silently drops the overflow; any node beyond the cap (e.g. a freshly-
    // created hierarchy parent) and its edges vanish from the render, re-
    // surfacing as a phantom "island". The graph viewer needs the full set.
    //
    // NOTE: the handler's documented `limit=0` opt-out is broken — it computes
    // `hasCallerLimit = callerLimit > 0`, so 0 falls through to the default
    // clip. We pass an explicit large cap instead until km-core honors 0.
    // OKM HEAD accepts the same parameter.
    //
    // historyDays: the coding store keeps the full observation/digest history.
    // The graph draws neither class; it only maps a recent session's rows to
    // their visible ancestors (LslTimelineStrip), so it asks for the recent
    // window instead of downloading years of history. A backend that does not
    // know the parameter ignores it.
    return this.get<Entity[]>(`/api/v1/entities?limit=1000000&historyDays=${HISTORY_DAYS}`)
  }

  async listRelations(): Promise<RelationsResult> {
    // Phase 44 wire shape is the graphology edge envelope:
    //   { key, source, target, attributes: { type, metadata, createdAt } }
    // (km-core/api/handlers/relations.js emits via relationToWire per
    // 44-CONTEXT-amendment.md). Normalize to {from, to, type} here so the
    // graph-builder's `r.from`/`r.to` reads keep working — otherwise every
    // edge is silently dropped at graph-build time because `r.from` is
    // undefined and `graph.hasNode(undefined)` is false.
    const raw = await this.get<Array<{
      key?: string
      source?: string
      target?: string
      from?: string
      to?: string
      type?: string
      attributes?: { type?: string; metadata?: unknown; createdAt?: string }
    }>>(`/api/v1/relations?historyDays=${HISTORY_DAYS}`)
    // OKM HEAD returns the byte-identical graphology edge shape km-core does.
    const mapped: Relation[] = raw.map((r) => ({
      from: r.source ?? r.from ?? '',
      to: r.target ?? r.to ?? '',
      type: canonicalizeRelationType(r.attributes?.type ?? r.type),
    }))

    return { relations: mapped, total: mapped.length }
  }

  /**
   * Phase 45 Plan 04 extension. Targets `?withDisplay=true` by default.
   * BC fallback: if the server still returns `string[]` (current pre-Plan-04
   * shape), map to `[{name: s}]` so callers see a uniform OntologyClass[].
   */
  async listOntologyClasses(): Promise<OntologyClass[]> {
    const raw = await this.get<unknown>('/api/v1/ontology/classes?withDisplay=true')
    if (Array.isArray(raw) && raw.length > 0 && typeof raw[0] === 'string') {
      // Pre-Plan-04 shape — wrap so consumers can rely on `.name`.
      return (raw as string[]).map((name) => ({ name }))
    }
    return raw as OntologyClass[]
  }

  /**
   * Louvain communities of the graph (`GET /api/v1/clusters`). OKM serves it;
   * VOKB draws them as halos and uses them as layout hints.
   */
  async listClusters(): Promise<GraphCluster[]> {
    const data = await this.get<{ clusters?: GraphCluster[] }>('/api/v1/clusters')
    return Array.isArray(data?.clusters) ? data.clusters : []
  }

  /**
   * Server-side entity search (`GET /api/v1/search?q=&limit=`). OKM returns
   * `nodeId` with a layer prefix ("pattern:<uuid>"); `entityIdOf` strips it.
   */
  async search(q: string, limit = 10): Promise<SearchResult[]> {
    const params = new URLSearchParams({ q, limit: String(limit) })
    const data = await this.get<{ results?: SearchResult[] } | SearchResult[]>(`/api/v1/search?${params}`)
    return Array.isArray(data) ? data : (data?.results ?? [])
  }

  /** `GET /api/health` → true when the server answers 2xx. Never rejects. */
  // ── changesets ──────────────────────────────────────────────────────────

  private async changesetsGet<T>(path: string): Promise<T> {
    const url = `${this.baseUrl}/api/v1/changesets${path}`
    const res = await fetch(url, { headers: { Accept: 'application/json' } })
    if (res.status === 404) {
      const body = await res.json().catch(() => null) as { error?: string } | null
      // An unknown id says so ("changeset <id> not found"); any other 404 is
      // the route itself missing — the backend has no curation gate.
      if (body?.error && /^changeset .+ not found$/.test(body.error)) throw new Error(body.error)
      throw new ChangesetsUnavailableError(this.baseUrl)
    }
    if (!res.ok) throw new Error(`${url} → HTTP ${res.status}`)
    const body = (await res.json()) as ApiSuccess<T> | ApiError
    if (!body.success) throw new Error(body.error)
    return body.data
  }

  private async changesetsPost<T>(path: string, payload: unknown): Promise<T> {
    const url = `${this.baseUrl}/api/v1/changesets${path}`
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(payload),
    })
    const body = (await res.json().catch(() => null)) as (ApiSuccess<T> | ApiError) | null
    if (!body) throw new Error(`${url} → HTTP ${res.status}`)
    if (!body.success) throw new Error(body.error)
    return body.data
  }

  /** Newest first. `status` may be one status or several. */
  async listChangesets(opts: { status?: ChangeSetStatus | ChangeSetStatus[]; limit?: number; source?: string } = {}): Promise<ChangeSet[]> {
    const q = new URLSearchParams()
    if (opts.status) q.set('status', Array.isArray(opts.status) ? opts.status.join(',') : opts.status)
    if (opts.source) q.set('source', opts.source)
    if (opts.limit) q.set('limit', String(opts.limit))
    const qs = q.toString()
    return this.changesetsGet<ChangeSet[]>(qs ? `?${qs}` : '')
  }

  async changesetSummary(): Promise<ChangeSetSummary> {
    return this.changesetsGet<ChangeSetSummary>('/summary')
  }

  async acceptChangeset(id: string, by: string, note?: string): Promise<ChangeSet> {
    return this.changesetsPost<ChangeSet>(`/${encodeURIComponent(id)}/accept`, { by, ...(note ? { note } : {}) })
  }

  async rejectChangeset(id: string, by: string, note?: string): Promise<ChangeSet> {
    return this.changesetsPost<ChangeSet>(`/${encodeURIComponent(id)}/reject`, { by, ...(note ? { note } : {}) })
  }

  /** One entity by id, or null when this graph has none by that id. */
  async getEntity(id: string): Promise<Entity | null> {
    const url = `${this.baseUrl}/api/v1/entities/${encodeURIComponent(id)}`
    const res = await fetch(url, { headers: { Accept: 'application/json' } })
    if (res.status === 404) return null
    if (!res.ok) throw new Error(`${url} → HTTP ${res.status}`)
    const body = (await res.json()) as ApiSuccess<Entity | null> | ApiError
    if (!body.success) throw new Error(body.error)
    return body.data ?? null
  }

  /**
   * Undo an applied or accepted changeset. `hold` puts it back in the review
   * queue instead of marking it reverted; `force` reverts even though an item
   * it touched has changed since (the server refuses otherwise, with a 409).
   */
  async revertChangeset(
    id: string,
    by: string,
    opts: { note?: string; hold?: boolean; force?: boolean } = {},
  ): Promise<ChangeSet> {
    return this.changesetsPost<ChangeSet>(`/${encodeURIComponent(id)}/revert`, {
      by,
      ...(opts.note ? { note: opts.note } : {}),
      ...(opts.hold ? { hold: true } : {}),
      ...(opts.force ? { force: true } : {}),
    })
  }

  /**
   * Source alignment's settings in this KB, or null: none saved yet, or a
   * km-core older than 0.2.4 (which reads `settings` as a changeset id).
   */
  async getAlignSettings(): Promise<AlignSettings | null> {
    const url = `${this.baseUrl}/api/v1/changesets/settings/source-alignment`
    const res = await fetch(url, { headers: { Accept: 'application/json' } })
    if (res.status === 404) return null
    if (!res.ok) throw new Error(`${url} → HTTP ${res.status}`)
    const body = (await res.json()) as ApiSuccess<AlignSettings | null> | ApiError
    if (!body.success) throw new Error(body.error)
    return body.data ?? null
  }

  async putAlignSettings(settings: { actions: AlignActions }, by: string): Promise<AlignSettings> {
    const url = `${this.baseUrl}/api/v1/changesets/settings/source-alignment`
    const res = await fetch(url, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'x-reviewer': by },
      body: JSON.stringify({ settings, by }),
    })
    const body = (await res.json().catch(() => null)) as (ApiSuccess<AlignSettings> | ApiError) | null
    if (!body) throw new Error(res.status === 404 ? 'This KB cannot store settings yet (its km-core is older than 0.2.4).' : `${url} → HTTP ${res.status}`)
    if (!body.success) throw new Error(body.error)
    return body.data
  }

  /**
   * Accept held changesets in one bulk accept. `batch` names the bulk accept
   * when one selection is sent in several requests (to show progress), so the
   * server still records — and the evaluation gate judges — them as one.
   */
  async acceptChangesets(ids: string[], by: string, batch?: string): Promise<Array<{ id: string; status: string; error?: string }>> {
    return this.changesetsPost('/accept-bulk', { ids, by, ...(batch ? { batch } : {}) })
  }

  async health(): Promise<boolean> {
    try {
      const res = await fetch(`${this.baseUrl}/api/health`, { headers: { Accept: 'application/json' } })
      return res.ok
    } catch {
      return false
    }
  }

  /** Back-compat path — explicit pre-Plan-04 shape (array of class-name strings). */
  listOntologyClassesNoDisplay(): Promise<string[]> {
    return this.get<string[]>('/api/v1/ontology/classes')
  }


  /**
   * The predefined team/project registry (config/teams/, served by obs-api at
   * GET /api/teams) plus the grouping rules for dynamically created views.
   *
   * Not on `/api/v1`: it reads config, not
   * the graph store, and must answer while the store is still hydrating.
   *
   * NEVER REJECTS. Only the coding backend mounts this route — OKM Express
   * (:8090) 404s it — and a registry is an enhancement to the Teams rail, not a
   * precondition for it. An empty registry degrades to the historical
   * behaviour: every team the data mentions renders as a dynamic view.
   */
  async listTeams(): Promise<TeamRegistry> {
    try {
      const res = await fetch(`${this.baseUrl}/api/teams`, {
        headers: { Accept: 'application/json' },
      })
      if (!res.ok) return EMPTY_TEAM_REGISTRY
      const body = (await res.json()) as Partial<TeamRegistry>
      return {
        teams: Array.isArray(body.teams) ? body.teams : [],
        viewGroups: Array.isArray(body.viewGroups) ? body.viewGroups : [],
        scope: typeof body.scope === 'string' && body.scope.length > 0 ? body.scope : null,
        active: Array.isArray(body.active) ? body.active.filter((t): t is string => typeof t === 'string') : [],
      }
    } catch {
      return EMPTY_TEAM_REGISTRY
    }
  }

  /**
   * Write the user's team selection (`active:`) — the viewer's half of the
   * two-way sync with Dashboard → Teams (obs-api forwards to the health
   * coordinator, the one writer). Resolves false when the backend has no such
   * route (OKB) or the write failed; never rejects.
   */
  async setActiveTeams(active: string[]): Promise<boolean> {
    try {
      const res = await fetch(`${this.baseUrl}/api/teams/active`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ active }),
      })
      return res.ok
    } catch {
      return false
    }
  }

  /**
   * Phase 55 Plan 09 — lazy fetch the Confidence sub-tab bands.
   * Backend wired in Plan 55-06 (UI-SPEC §18 row 8). The EntityDetailPanel
   * Confidence sub-tab calls this once per `selectedNodeId`; on rejection
   * (404 / network), it falls back to the client heuristic per NodeDetails.tsx
   * :165-213 (UI-SPEC §16).
   */
  /**
   * Is source enrichment reachable on this backend?
   *
   * The three `/api/v1/enrich/*` routes live on obs-api only; OKM (:8090)
   * does not mount them, so the panel section must not render there rather
   * than offer a button that 404s. The system profile says which.
   */
  get supportsSourceEnrichment(): boolean {
    return this.options.sourceEnrichment ?? true
  }

  /**
   * The enrichment finding set: which entities would gain `sourceRefs` /
   * `occurrences`, and from which derivation. Writes nothing.
   *
   * The server computes this from the graph it already holds in memory, so it
   * is cheap; it is still fetched on expand rather than on mount, because a
   * closed accordion should cost nothing.
   */
  async previewSourceEnrichment(): Promise<SourceEnrichmentPreview> {
    return this.get<SourceEnrichmentPreview>('/api/v1/enrich/sources/preview')
  }

  /**
   * Start an enrichment run. `dryRun` defaults to TRUE on the server, so the
   * write path requires passing `false` explicitly — a stray POST rehearses
   * rather than writes.
   *
   * Returns as soon as the job is accepted (202). Progress is read from
   * `sourceEnrichmentStatus()`; the run is a module-level singleton server-side,
   * so a second call while one is in flight attaches to it instead of starting
   * a second pass over the same rows.
   */
  async runSourceEnrichment(opts: { dryRun: boolean }): Promise<SourceEnrichmentAccepted> {
    const url = `${this.baseUrl}/api/v1/enrich/sources`
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ dryRun: opts.dryRun }),
    })
    if (res.status === 503) {
      throw new EntityUpdateError('The knowledge store is still starting up.', true)
    }
    if (res.status === 409) {
      // A wave / consolidation / roll-up is writing the same rows. Not an
      // error in the code — a real reason to wait, and it says which one.
      const body = (await res.json().catch(() => ({}))) as { error?: string }
      throw new EntityUpdateError(body.error ?? 'Another pass is writing these rows.', true)
    }
    if (!res.ok) {
      throw new EntityUpdateError(`${url} → HTTP ${res.status}`, false)
    }
    return (await res.json()) as SourceEnrichmentAccepted
  }

  /**
   * Live status of the enrichment job. Unenveloped, like the other job status
   * routes on obs-api (`/api/insights/parent-synthesis/status`), so it does not
   * go through `get()`.
   */
  async sourceEnrichmentStatus(): Promise<SourceEnrichmentStatus> {
    const url = `${this.baseUrl}/api/v1/enrich/sources/status`
    const res = await fetch(url, { headers: { Accept: 'application/json' } })
    if (!res.ok) throw new Error(`${url} → HTTP ${res.status}`)
    return (await res.json()) as SourceEnrichmentStatus
  }

  async getEntityConfidence(id: string): Promise<ConfidencePayload> {
    const safeId = encodeURIComponent(id)
    const raw = await this.get<unknown>(`/api/v1/entities/${safeId}/confidence`)
    // PARSED, not cast. A cast is what let the declared shape disagree with the
    // server for months while both sides' tests passed. A parse failure here
    // rejects, and the caller already treats a rejection as "use the client
    // heuristic" — so a future wire change degrades to an approximate number
    // instead of rendering NaN.
    return ConfidencePayloadSchema.parse(raw)
  }

  // Phase 44 typed views (camelCase wire shape per Plan 44-16 lock).
  // Path is system-specific — `/api/coding/*` for A. Other systems will mount
  // their own typed-view paths in later phases; coding is what's live today.
  listDigests(limit = 50): Promise<TypedViewEnvelope<Digest>> {
    return this.get<TypedViewEnvelope<Digest>>(`/api/coding/digests?limit=${limit}`)
  }

  listInsights(limit = 50): Promise<TypedViewEnvelope<Insight>> {
    return this.get<TypedViewEnvelope<Insight>>(`/api/coding/insights?limit=${limit}`)
  }

  listObservations(limit = 50): Promise<TypedViewEnvelope<Observation>> {
    return this.get<TypedViewEnvelope<Observation>>(`/api/coding/observations?limit=${limit}`)
  }
}
