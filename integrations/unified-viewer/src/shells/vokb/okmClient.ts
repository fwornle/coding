// OKM's own API (/api/okm/* plus the /api/v1 extras VOKB uses), ported from
// OKM viewer/src/api/okbClient.ts. The graph itself (entities, relations,
// ontology, clusters, search) comes through the shared ApiClient; this client
// carries the OKM-only routes the VOKB panels call. Changes from the original:
// the base URL is passed in (the profile's endpoint, not window/localhost),
// the shared Logger is used, and loadFullGraph / the singleton are gone.

// --- Types ---

export interface OkbStats {
  nodeCount: number;
  edgeCount: number;
  evidenceCount: number;
  patternCount: number;
  orphanCount: number;
  componentCount: number;
  connectivity: number;
  lastUpdated: string;
  activeSnapshot: { hash: string; message: string; date: string } | null;
}

export interface SearchResult {
  nodeId: string;
  name: string;
  entityType: string;
  layer: string;
  score: number;
  description: string;
}

export interface Cluster {
  id: number;
  nodeIds: string[];
  size: number;
}

export interface TrendResult {
  last7Days: number;
  last30Days: number;
  last90Days: number;
}

export interface TrendingPattern {
  nodeId: string;
  entity: {
    id: string;
    name: string;
    entityType: string;
    description?: string;
  };
  trendScore: number;
  trends: TrendResult;
}

export interface Correlation {
  source: string;
  target: string;
  correlationType: 'shared_infrastructure' | 'similar_root_cause' | 'temporal_co_occurrence';
  confidence: number;
  sharedConcepts: string[];
}

/** Server-side confidence breakdown for an entity */
export interface ConfidenceBreakdown {
  score: number;
  label: 'High' | 'Moderate' | 'Low';
  factors: {
    base: number;
    confirmationBonus: number;
    runDiversityBonus: number;
    evidenceBackingBonus: number;
    qualityBonus: number;
    temporalDecay: number;
    segmentConsensusBonus: number;
  };
  segmentScores: Array<{
    index: number;
    textPreview: string;
    score: number;
    confirmationCount: number;
    uniqueRunCount: number;
    quality: string;
  }>;
}

// --- Client ---

import { Logger } from '@/lib/logging';
import type { OntologyHierarchy } from '@/graph/okb/ontologyLevels';

const LogCategories = Logger.Categories;

export interface SourceDocument {
  runId: string;
  domain: string;
  paragraphs: string[];
  evidenceLinks: Array<{
    label: string;
    url: string;
    type: string;
    paragraph?: number;
  }>;
  storedAt: string;
  /** Set when OKM resolved a bare batch run to this item. */
  resolvedFrom?: string;
}

/** One item of a batch run that might be the cited document. */
export interface SourceDocumentCandidate {
  runId: string;
  domain: string;
  paragraphCount: number;
  /** The item's first paragraph, cut to 120 characters. */
  title: string;
  storedAt: string;
}

export type SourceDocumentResult = SourceDocument | { runId: string; candidates: SourceDocumentCandidate[] };

export function isSourceDocumentCandidates(r: SourceDocumentResult): r is { runId: string; candidates: SourceDocumentCandidate[] } {
  return Array.isArray((r as { candidates?: unknown }).candidates);
}

export class OkmClient {
  private baseUrl: string;
  private static readonly FETCH_TIMEOUT_MS = 30_000;
  private static readonly MAX_RETRIES = 2;
  private static readonly RETRY_DELAY_MS = 1_000;
  /**
   * A full correlation analysis over the whole graph takes minutes, and the
   * server answers only when it is done.
   */
  private static readonly ANALYSIS_TIMEOUT_MS = 10 * 60_000;

  constructor(baseUrl: string) {
    this.baseUrl = baseUrl;
  }

  get base(): string {
    return this.baseUrl;
  }

  /**
   * Fetch with AbortController timeout.
   */
  private fetchWithTimeout(url: string, init?: RequestInit, timeoutMs = OkmClient.FETCH_TIMEOUT_MS): Promise<Response> {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
    return fetch(url, { ...init, signal: controller.signal }).finally(() => clearTimeout(timeoutId));
  }

  /**
   * Retry wrapper: retries on TypeError (network failure) or timeout with
   * exponential backoff. For reads only: a write that timed out may still be
   * running on the server, and retrying it starts it again behind the first
   * (a correlation run retried twice kept the server busy for minutes).
   */
  private async withRetry<T>(label: string, fn: () => Promise<T>): Promise<T> {
    let lastError: unknown;
    for (let attempt = 0; attempt <= OkmClient.MAX_RETRIES; attempt++) {
      try {
        return await fn();
      } catch (err) {
        lastError = err;
        const isRetryable = err instanceof TypeError || (err instanceof DOMException && err.name === 'AbortError');
        if (!isRetryable || attempt === OkmClient.MAX_RETRIES) break;
        const delay = OkmClient.RETRY_DELAY_MS * Math.pow(2, attempt);
        Logger.warn(LogCategories.API, `${label} attempt ${attempt + 1} failed, retrying in ${delay}ms`, err);
        await new Promise((r) => setTimeout(r, delay));
      }
    }
    throw lastError;
  }

  private async get<T>(path: string): Promise<T> {
    const url = `${this.baseUrl}${path}`;
    Logger.debug(LogCategories.API, `GET ${url}`);

    const response = await this.withRetry(`GET ${path}`, () => this.fetchWithTimeout(url));

    if (!response.ok) {
      Logger.error(LogCategories.API, `GET ${path} failed: ${response.status} ${response.statusText}`);
      throw new Error(`OKB API error: ${response.status} ${response.statusText}`);
    }

    const json = await response.json();

    // Unwrap {success, data} envelope if present
    if (json && typeof json === 'object' && 'success' in json && 'data' in json) {
      if (!json.success) {
        Logger.error(LogCategories.API, `GET ${path} returned failure`, json.error);
        throw new Error(json.error || 'OKB API returned failure');
      }
      Logger.debug(LogCategories.API, `GET ${path} success (envelope unwrapped)`);
      return json.data as T;
    }

    // Health endpoint and others may return raw JSON
    Logger.debug(LogCategories.API, `GET ${path} success (raw)`, json);
    return json as T;
  }

  /** POST once — never retried (see withRetry). */
  private async post<T>(path: string, timeoutMs?: number): Promise<T> {
    const url = `${this.baseUrl}${path}`;
    Logger.debug(LogCategories.API, `POST ${url}`);

    const response = await this.fetchWithTimeout(
      url,
      { method: 'POST', headers: { 'Content-Type': 'application/json' } },
      timeoutMs,
    );

    if (!response.ok) {
      Logger.error(LogCategories.API, `POST ${path} failed: ${response.status} ${response.statusText}`);
      throw new Error(`OKB API error: ${response.status} ${response.statusText}`);
    }

    const json = await response.json();

    // Unwrap {success, data} envelope if present
    if (json && typeof json === 'object' && 'success' in json && 'data' in json) {
      if (!json.success) {
        Logger.error(LogCategories.API, `POST ${path} returned failure`, json.error);
        throw new Error(json.error || 'OKB API returned failure');
      }
      Logger.debug(LogCategories.API, `POST ${path} success (envelope unwrapped)`);
      return json.data as T;
    }

    Logger.debug(LogCategories.API, `POST ${path} success (raw)`, json);
    return json as T;
  }

  /**
   * Search entities by query string.
   */
  async search(q: string, limit?: number): Promise<SearchResult[]> {
    const params = new URLSearchParams({ q });
    if (limit !== undefined) params.set('limit', String(limit));

    const data = await this.get<{ results: SearchResult[]; total: number }>(
      `/api/v1/search?${params.toString()}`
    );
    return data.results || [];
  }

  /**
   * Get Louvain clusters.
   */
  async getClusters(resolution?: number): Promise<Cluster[]> {
    const params = resolution !== undefined ? `?resolution=${resolution}` : '';
    const data = await this.get<{ clusters: Cluster[]; count: number; modularity: number }>(
      `/api/v1/clusters${params}`
    );
    return data.clusters || [];
  }

  /**
   * Ontology hierarchy: the seven upper categories in display order and every
   * class with parent, category and domain (GET /api/okm/ontology).
   */
  async getOntologyHierarchy(): Promise<OntologyHierarchy> {
    return this.get<OntologyHierarchy>('/api/okm/ontology');
  }

  /**
   * Get available ontology classes.
   */
  async getOntologyClasses(): Promise<string[]> {
    return this.get<string[]>('/api/v1/ontology/classes');
  }

  /**
   * Get graph statistics.
   * Server returns {nodes, edges, ...} but we normalize to {nodeCount, edgeCount, ...}.
   */
  async getStats(): Promise<OkbStats> {
    const raw = await this.get<Record<string, any>>('/api/v1/stats');
    return {
      nodeCount: raw.nodes ?? raw.nodeCount ?? 0,
      edgeCount: raw.edges ?? raw.edgeCount ?? 0,
      evidenceCount: raw.evidenceCount ?? 0,
      patternCount: raw.patternCount ?? 0,
      orphanCount: raw.orphanCount ?? 0,
      componentCount: raw.componentCount ?? 0,
      connectivity: raw.connectivity ?? 0,
      lastUpdated: raw.lastUpdated ?? new Date().toISOString(),
      activeSnapshot: raw.activeSnapshot ?? null,
    };
  }

  /**
   * Health check.
   */
  async checkHealth(): Promise<{ status: string }> {
    return this.get<{ status: string }>('/api/health');
  }

  /**
   * Get trending patterns, with `asOf`: the last ingestion, which the server
   * measures the 7/30/90-day windows back from (null on an older server, or
   * when no pattern has occurrences).
   */
  async getTrendingPatterns(limit?: number): Promise<{ asOf: string | null; patterns: TrendingPattern[] }> {
    const params = limit !== undefined ? `?limit=${limit}` : '';
    const data = await this.get<{ patterns: TrendingPattern[]; asOf?: string | null }>(
      `/api/okm/patterns/trending${params}`
    );
    return { asOf: data.asOf ?? null, patterns: data.patterns || [] };
  }

  /**
   * Run cross-pipeline correlation analysis.
   */
  async analyzeCorrelations(): Promise<{ correlations: Correlation[]; edgesCreated: number }> {
    return this.post<{ correlations: Correlation[]; edgesCreated: number }>(
      '/api/okm/analyze/correlations',
      OkmClient.ANALYSIS_TIMEOUT_MS,
    );
  }

  // --- LLM Settings & Metrics ---

  async getLlmSettings(): Promise<{
    current: {
      quality: string;
      providerPriority: string[];
      models: { fast: string; standard: string; premium: string };
      providerModels?: Record<string, Record<string, string>>;
      taskTiers?: Record<string, string>;
    };
    availableProviders: string[];
    qualityLevels: string[];
  }> {
    return this.get('/api/okm/llm/settings');
  }

  async updateLlmSettings(settings: {
    quality?: string;
    providerPriority?: string[];
    models?: Partial<{ fast: string; standard: string; premium: string }>;
    providerModels?: Record<string, Record<string, string>>;
    taskTiers?: Record<string, string>;
  }): Promise<{ quality: string; providerPriority: string[]; models: { fast: string; standard: string; premium: string } }> {
    const url = `${this.baseUrl}/api/okm/llm/settings`;
    Logger.debug(LogCategories.API, `PUT ${url}`);

    const response = await this.withRetry(`PUT /api/okm/llm/settings`, () =>
      this.fetchWithTimeout(url, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(settings),
      })
    );

    if (!response.ok) {
      throw new Error(`OKB API error: ${response.status} ${response.statusText}`);
    }

    const json = await response.json();
    if (json && typeof json === 'object' && 'success' in json && 'data' in json) {
      if (!json.success) throw new Error(json.error || 'Failed to update settings');
      return json.data;
    }
    return json;
  }

  async getLlmMetrics(): Promise<Record<string, unknown>> {
    return this.get('/api/okm/llm/metrics');
  }

  async getLlmHistory(limit = 50, offset = 0): Promise<{
    total: number;
    entries: Array<{
      id: string;
      timestamp: string;
      type: 'single' | 'batch';
      itemCount: number;
      settings: { quality: string; provider: string; model: string };
      results: { extractedCount: number; mergedCount: number; storedCount: number; errors: string[] };
      tokens: { input: number; output: number; total: number };
      llmCalls: number;
      durationMs: number;
    }>;
  }> {
    return this.get(`/api/okm/llm/history?limit=${limit}&offset=${offset}`);
  }

  // --- Snapshots & Restore (KB Version Switching) ---

  async getSnapshots(): Promise<{
    snapshots: Array<{
      commitHash: string;
      date: string;
      message: string;
      counts: Record<string, { nodes: number; edges: number }>;
      totalNodes: number;
      totalEdges: number;
    }>;
  }> {
    return this.get('/api/okm/snapshots');
  }

  async restoreSnapshot(commitHash: string): Promise<{
    previousNodes: number;
    previousEdges: number;
    restoredNodes: number;
    restoredEdges: number;
    source: string;
  }> {
    const url = `${this.baseUrl}/api/okm/restore`;
    Logger.info(LogCategories.API, `POST ${url} (restore to ${commitHash.slice(0, 7)})`);

    // Not retried: a restore that timed out may still be running (see withRetry).
    const response = await this.fetchWithTimeout(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ commitHash }),
    });

    if (!response.ok) {
      const text = await response.text().catch(() => '');
      Logger.error(LogCategories.API, `POST /api/okm/restore failed: ${response.status}`, text);
      throw new Error(`Restore failed: ${response.status} ${response.statusText}`);
    }

    const json = await response.json();
    if (json && typeof json === 'object' && 'success' in json && 'data' in json) {
      if (!json.success) throw new Error(json.error || 'Restore failed');
      return json.data;
    }
    return json;
  }

  // --- Source Documents (Evidence Traceability) ---

  /**
   * Fetch a source document by run ID.
   *
   * Entities from a batch ingest (before OKM recorded each item's own id) cite
   * the bare batch run, which stores one document per item (`<runId>:<n>`).
   * With `entityId`, OKM uses that entity's clues to pick the item; when they
   * leave several, the answer is `candidates` for the reader to choose from.
   */
  async getSourceDocument(runId: string, entityId?: string): Promise<SourceDocumentResult> {
    const q = entityId ? `?entity=${encodeURIComponent(entityId)}` : '';
    return this.get(`/api/okm/source-documents/${encodeURIComponent(runId)}${q}`);
  }

  // --- RCA Operations ---

  /** Check if an ingestion is currently in progress on the server */
  async rcaStatus(): Promise<{ isIngesting: boolean }> {
    return this.get('/api/okm/rca/status');
  }

  /** List available RCA directories with metadata */
  async listRcaDirs(): Promise<{ dirs: Array<{ name: string; path: string; pipeline: string; findingCount: number; timestamp: string }> }> {
    return this.get('/api/okm/rca/dirs');
  }

  /** Trigger RCA ingestion from disk (returns 202, progress via SSE) */
  async rcaIngest(pipeline: 'raas' | 'kpifw' | 'e2e', dir?: string, force?: boolean): Promise<{ jobId: string; total: number; dir: string }> {
    const response = await fetch(`${this.baseUrl}/api/okm/rca/ingest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pipeline, dir, force }),
    });
    const data = await response.json();
    if (!response.ok || !data.success) throw new Error(data.error || `HTTP ${response.status}`);
    return data.data;
  }

  /** Subscribe to ingestion progress events (SSE) */
  subscribeProgress(): EventSource {
    return new EventSource(`${this.baseUrl}/api/okm/ingest/progress`);
  }

  // --- RaaS Job Proxy ---

  /**
   * Fetch RaaS job details through the backend proxy.
   * Direct RaaS API URLs require AWS SigV4 auth and return 404 in the browser.
   * This routes through: viewer → OKB backend → host LLM proxy → raas-api CLI.
   */
  async fetchRaasJob(uuid: string): Promise<Record<string, unknown>> {
    return this.get(`/api/okm/proxy/raas-job/${encodeURIComponent(uuid)}`);
  }

  // --- Confidence ---

  /**
   * Fetch server-side confidence breakdown for an entity.
   * Falls back to null if the endpoint is unavailable (e.g. older server).
   */
  async getEntityConfidence(entityKey: string): Promise<ConfidenceBreakdown | null> {
    try {
      return await this.get<ConfidenceBreakdown>(`/api/okm/entities/${encodeURIComponent(entityKey)}/confidence`);
    } catch {
      Logger.warn(LogCategories.API, `Confidence endpoint unavailable for ${entityKey}, falling back to client-side`);
      return null;
    }
  }
}

