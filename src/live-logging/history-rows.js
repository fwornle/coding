/**
 * history-rows — km-core Observation / Digest / Insight entities in the row
 * shapes the dashboard contract and the JSON export use.
 *
 * One mapping for both readers: `ObservationExporter` (the derived
 * `observation-export/*.json`) and obs-api's `/api/coding/*` routes, which
 * read the store directly since the store keeps the full history. Before,
 * the routes read the JSON and the JSON was the only copy of anything older
 * than the 7-day retention window.
 *
 * Ids:
 *   - an observation row's id is its graph id (v7);
 *   - a digest row's id is its legacy id when it has one (insights'
 *     `digest_ids` and every deep link use those), else its graph id;
 *   - a digest's `observation_ids` metadata holds the observations' LEGACY
 *     ids (the writer hands those out). `digestRow` resolves them to graph
 *     ids so they match the observation rows. Matching the raw legacy ids
 *     against graph ids is what made the old exporter strip every recent
 *     digest's provenance as "dangling".
 *
 * @module history-rows
 */

import { isRawFallbackSummary } from './raw-fallback.js';

/**
 * Does this observation belong in the export and the dashboard list?
 * `quality: 'low'` is the dud filter; a `[Raw]` fallback is a receipt of a
 * real turn captured while the LLM proxy was down, so it stays visible (see
 * the 2026-09-23 audit note in ObservationExporter).
 *
 * @param {{quality?: string|null, summary?: string|null}} row
 */
export function keepObservation(row) {
  return row.quality !== 'low' || isRawFallbackSummary(row.summary);
}

/** @param {any} entity */
export function observationRow(entity) {
  const m = (entity && entity.metadata) || {};
  return {
    id: entity.id,
    summary: entity.description || entity.name || '',
    agent: m.agent || entity.agent || 'unknown',
    project: m.project || m.team || null,
    source: m.source || null,
    quality: m.quality || 'normal',
    // 'progress' tags mid-turn snapshots (rendered faintly / filterable).
    kind: m.kind || null,
    // Where the agent ran — 'box' | 'strict' | 'host'; null for older rows.
    runtime: m.runtime || null,
    createdAt: entity.createdAt || null,
    digestedAt: m.digestedAt || null,
    llm: m.llmModel ? { model: m.llmModel, provider: m.llmProvider || null } : null,
    modifiedFiles: Array.isArray(m.modifiedFiles) ? m.modifiedFiles : null,
  };
}

/**
 * legacy-or-graph id → graph id, over a set of Observation entities.
 * @param {Iterable<any>} observations
 * @returns {Map<string, string>}
 */
export function observationIdIndex(observations) {
  const index = new Map();
  for (const e of observations) {
    if (!e || !e.id) continue;
    index.set(e.id, e.id);
    const legacy = e.legacyId && e.legacyId.id;
    if (typeof legacy === 'string' && legacy && !index.has(legacy)) index.set(legacy, e.id);
  }
  return index;
}

/**
 * @param {any} entity
 * @param {Map<string, string>} [obsIndex] - from `observationIdIndex`; refs it
 *   cannot resolve are dropped (the observation is gone, or was a dud the
 *   list never shows). Without an index the refs pass through unchanged.
 */
export function digestRow(entity, obsIndex) {
  const m = (entity && entity.metadata) || {};
  // km-core keeps the legacy SQLite names (snake_case) for these fields.
  const refs = Array.isArray(m.observation_ids) ? m.observation_ids
    : Array.isArray(m.observationIds) ? m.observationIds : [];
  const observationIds = obsIndex
    ? [...new Set(refs.map((r) => obsIndex.get(r)).filter(Boolean))]
    : refs;
  return {
    id: (entity.legacyId && entity.legacyId.id) || entity.id,
    date: m.date || (entity.createdAt || '').slice(0, 10),
    theme: m.theme || entity.name || '',
    summary: m.summary || entity.description || '',
    observationIds,
    agents: Array.isArray(m.agents) ? m.agents : [],
    filesTouched: Array.isArray(m.files_touched) ? m.files_touched
      : Array.isArray(m.filesTouched) ? m.filesTouched : [],
    quality: m.quality || 'normal',
    createdAt: m.createdAt || entity.createdAt || null,
    metadata: m,
    project: m.project || m.team || null,
  };
}

/** @param {any} entity */
export function insightRow(entity) {
  const m = (entity && entity.metadata) || {};
  return {
    // The graph id (legacy ids can be topic strings or null for online
    // insights), so deep links resolve.
    id: entity.id,
    topic: m.topic || entity.name || '',
    summary: m.summary || entity.description || '',
    confidence: typeof m.confidence === 'number' ? m.confidence : 0,
    digestIds: Array.isArray(m.digest_ids) ? m.digest_ids
      : Array.isArray(m.digestIds) ? m.digestIds : [],
    lastUpdated: m.last_updated || entity.updatedAt || entity.createdAt || null,
    createdAt: m.createdAt || entity.createdAt || null,
    metadata: m,
    project: m.project || m.team || null,
  };
}
