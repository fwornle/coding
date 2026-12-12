// VOKB's Issue Triage view, ported from OKM viewer/src/components/
// KnowledgeGraph/IssueTriage.tsx. The JSX and the RCA-chain / evidence walks
// are VOKB's; only the wiring changed: entities and edges come from the
// unified graph through ./model, trending patterns from ./okmState, and
// "View in Graph" writes the unified selection and switches the mode.
// One deliberate difference: OKM's trending ids carry a layer prefix
// ("pattern:<uuid>"), which VOKB passed on and so selected nothing; they are
// resolved to the entity id here (as the rail's search hits are).

import React, { useMemo, useState } from 'react';
import { entityIdOf, type ApiClient } from '@/api/ApiClient';
import type { System } from '@/config/system-endpoints';
import { useVokbGraph, type ViewerEntity } from './model';
import { showInGraph } from './navigation';
import { openCorrectionOf } from '@/graph/okb/openCorrections';
import { useTrendingAsOf, useTrendingPatterns } from './okmState';

/* ---- Evidence link types & display metadata (shared with NodeDetails) ---- */
type EvidenceLinkType =
  | 'argo_workflow' | 'argo_logs' | 'raas_job' | 'cloudwatch'
  | 'grafana' | 's3' | 'github' | 'session' | 'mkdocs'
  | 'confluence' | 'jira' | 'codebeamer' | 'adr' | 'other';

interface SourceRef {
  type: EvidenceLinkType;
  url: string;
  label?: string;
  addedAt?: string;
}

const EVIDENCE_TYPE_ICONS: Record<EvidenceLinkType, string> = {
  argo_workflow: '\u2699',  // ⚙
  argo_logs: '\u2699',      // ⚙
  raas_job: '\uD83D\uDCCB', // 📋
  cloudwatch: '\u2601',     // ☁
  grafana: '\uD83D\uDCCA',  // 📊
  s3: '\uD83D\uDCE6',       // 📦
  github: '\u27E8\u27E9',   // ⟨⟩
  session: '\uD83D\uDD17',  // 🔗
  mkdocs: '\uD83D\uDCD6',   // 📖
  confluence: '\uD83D\uDCC4', // 📄
  jira: '\uD83C\uDFAF',     // 🎯
  codebeamer: '\uD83D\uDCDD', // 📝
  adr: '\u2696',             // ⚖
  other: '\uD83D\uDD39',    // 🔹
};

const EVIDENCE_TYPE_LABELS: Record<EvidenceLinkType, string> = {
  argo_workflow: 'Argo Workflows',
  argo_logs: 'Argo Logs',
  raas_job: 'RaaS Jobs',
  cloudwatch: 'CloudWatch',
  grafana: 'Grafana',
  s3: 'S3 Objects',
  github: 'GitHub',
  session: 'Sessions',
  mkdocs: 'Documentation',
  confluence: 'Confluence',
  jira: 'Jira',
  codebeamer: 'CodeBeamer',
  adr: 'Architecture Decisions',
  other: 'Other',
};

/* ------------------------------------------------------------------ */
/* RCA-chain-aware Issue Triage Dashboard                             */
/*                                                                    */
/* Layout:  Left panel  = Incident list (+ trending patterns)         */
/*          Right panel = Selected incident's full RCA chain:         */
/*              Incident → Symptoms → Root Causes → Resolutions       */
/* ------------------------------------------------------------------ */

/* Edge types that form an RCA chain (directional from source) */
const RCA_EDGE_TYPES = new Set([
  'HAS_SYMPTOM', 'HAS_ROOT_CAUSE', 'CAUSED', 'CAUSED_BY',
  'INDICATES', 'MITIGATED_BY', 'MITIGATES', 'ADDRESSES',
  'MATCHES', 'DERIVED_FROM', 'AFFECTS', 'APPLIED_TO',
]);

/* Entity types we group into the RCA chain sections */
const SECTION_ORDER = ['Symptom', 'FailurePattern', 'RootCause', 'Resolution', 'Risk', 'Decision'] as const;
type SectionType = (typeof SECTION_ORDER)[number];

const SECTION_META: Record<SectionType, { label: string; color: string; icon: string }> = {
  Symptom:        { label: 'Symptoms',         color: '#ef4444', icon: '🔴' },
  FailurePattern: { label: 'Failure Patterns',  color: '#f59e0b', icon: '🟡' },
  RootCause:      { label: 'Root Causes',       color: '#8b5cf6', icon: '🟣' },
  Resolution:     { label: 'Resolutions',       color: '#10b981', icon: '🟢' },
  Risk:           { label: 'Risks',             color: '#f97316', icon: '🟠' },
  Decision:       { label: 'Decisions',         color: '#3b82f6', icon: '🔵' },
};

interface ChainItem {
  entity: ViewerEntity;
  edgeType: string;
  direction: 'outgoing' | 'incoming';
}

export const IssueTriage: React.FC<{ apiClient: ApiClient; system: System }> = ({ apiClient, system }) => {
  const { entities, edges } = useVokbGraph(apiClient, system);
  const trendingPatterns = useTrendingPatterns(apiClient);
  const trendingAsOf = useTrendingAsOf(apiClient);
  const [searchTerm, setSearchTerm] = useState('');
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [trendingExpanded, setTrendingExpanded] = useState(false);


  /* ---- Adjacency index (built once when edges change) ---- */
  const adjacency = useMemo(() => {
    const adj: Record<string, Array<{ neighborId: string; edgeType: string; direction: 'outgoing' | 'incoming' }>> = {};
    for (const e of edges) {
      const t = e.type || 'related';
      if (!adj[e.source]) adj[e.source] = [];
      if (!adj[e.target]) adj[e.target] = [];
      adj[e.source].push({ neighborId: e.target, edgeType: t, direction: 'outgoing' });
      adj[e.target].push({ neighborId: e.source, edgeType: t, direction: 'incoming' });
    }
    return adj;
  }, [edges]);

  /* ---- Entity index (by KEY, since edges use prefixed keys) ---- */
  const entityByKey = useMemo(() => {
    const m = new Map<string, ViewerEntity>();
    for (const e of entities) m.set(e.key, e);
    return m;
  }, [entities]);

  /* ---- Incidents: entities with entityType containing 'Incident' ---- */
  // Open corrections (a page that contradicts the code, ...) are documentation
  // to fix, not operational incidents: they stay in the graph, ringed.
  const isIncident = (e: ViewerEntity): boolean => {
    const t = (e.entityType || '').toLowerCase();
    return t === 'incident' || t === 'failureincident';
  };
  const correctionCount = useMemo(
    () => entities.filter((e) => isIncident(e) && openCorrectionOf(e)).length,
    [entities],
  );
  const incidents = useMemo(() => {
    return entities
      .filter((e) => isIncident(e) && !openCorrectionOf(e))
      .sort((a, b) => {
        const da = a.metadata?.lastSeen as string || a.updatedAt || a.createdAt || '';
        const db = b.metadata?.lastSeen as string || b.updatedAt || b.createdAt || '';
        return db.localeCompare(da);
      });
  }, [entities]);

  /* ---- Filter by search ---- */
  const filtered = useMemo(() => {
    if (!searchTerm) return incidents;
    const q = searchTerm.toLowerCase();
    return incidents.filter(
      (e) =>
        (e.name || '').toLowerCase().includes(q) ||
        (e.metadata?.description as string || '').toLowerCase().includes(q) ||
        (e.domain || '').toLowerCase().includes(q)
    );
  }, [incidents, searchTerm]);

  /* ---- RCA chain for selected incident (uses entity.key for adjacency) ---- */
  const rcaChain = useMemo((): Map<SectionType, ChainItem[]> => {
    const sections = new Map<SectionType, ChainItem[]>();
    if (!selectedKey) return sections;

    // BFS up to 2 hops from the incident
    const visited = new Set<string>([selectedKey]);
    const queue: Array<{ nodeKey: string; depth: number }> = [{ nodeKey: selectedKey, depth: 0 }];

    while (queue.length > 0) {
      const { nodeKey, depth } = queue.shift()!;
      if (depth >= 2) continue;

      const neighbors = adjacency[nodeKey] || [];
      for (const { neighborId, edgeType, direction } of neighbors) {
        if (visited.has(neighborId)) continue;
        // Only follow RCA-relevant edges (or all edges from the incident itself)
        if (depth > 0 && !RCA_EDGE_TYPES.has(edgeType)) continue;

        const neighbor = entityByKey.get(neighborId);
        if (!neighbor) continue;
        visited.add(neighborId);

        // Classify into section
        const section = SECTION_ORDER.find(
          (s) => (neighbor.entityType || '').toLowerCase() === s.toLowerCase()
        );
        if (section) {
          if (!sections.has(section)) sections.set(section, []);
          sections.get(section)!.push({ entity: neighbor, edgeType, direction });
        }

        // Continue BFS for root causes → resolutions
        if (section === 'RootCause' || section === 'Symptom' || section === 'FailurePattern') {
          queue.push({ nodeKey: neighborId, depth: depth + 1 });
        }
      }
    }
    return sections;
  }, [selectedKey, adjacency, entityByKey]);

  const selectedEntity = selectedKey ? entityByKey.get(selectedKey) : undefined;

  /* ---- Collect evidence links via broad neighbourhood walk ---- */
  /*
   * The direct RCA chain (2-hop, RCA edges only) often contains only
   * doc-sourced entities.  Operational links (Argo, Grafana, RaaS) live on
   * entities ingested from RCA findings which may be connected via non-RCA
   * edge types or sit a few more hops away.
   *
   * Strategy: BFS up to 3 hops following ALL edge types, collecting every
   * sourceRef we encounter.  We also pull in same-domain entities that share
   * a name token with the incident (lightweight fuzzy match) so that even
   * loosely-connected operational evidence is surfaced.
   */
  const evidenceLinks = useMemo((): Map<EvidenceLinkType, SourceRef[]> => {
    const grouped = new Map<EvidenceLinkType, SourceRef[]>();
    if (!selectedKey) return grouped;

    const seen = new Set<string>();          // dedup URLs
    const visitedNodes = new Set<string>();   // dedup BFS

    const collectRefs = (ent: ViewerEntity) => {
      const refs = (ent.metadata?.sourceRefs || ent.metadata?.source_refs || []) as SourceRef[];
      for (const ref of refs) {
        if (!ref.url || seen.has(ref.url)) continue;
        seen.add(ref.url);
        const t = ref.type || 'other';
        if (!grouped.has(t)) grouped.set(t, []);
        grouped.get(t)!.push(ref);
      }
    };

    // 1) BFS from incident — 3 hops, ALL edge types
    const queue: Array<{ key: string; depth: number }> = [{ key: selectedKey, depth: 0 }];
    visitedNodes.add(selectedKey);

    while (queue.length > 0) {
      const { key, depth } = queue.shift()!;
      const ent = entityByKey.get(key);
      if (ent) collectRefs(ent);
      if (depth >= 3) continue;
      for (const { neighborId } of (adjacency[key] || [])) {
        if (visitedNodes.has(neighborId)) continue;
        visitedNodes.add(neighborId);
        queue.push({ key: neighborId, depth: depth + 1 });
      }
    }

    // Evidence comes from the BFS neighbourhood + the entity's own sourceRefs.
    // No domain-wide sweep — it pulls unrelated evidence from hundreds of entities.

    return grouped;
  }, [selectedKey, entityByKey, adjacency, entities]);

  /* ---- Connection count per incident (by key) ---- */
  const connectionCount = (key: string) => (adjacency[key] || []).length;

  /* ---- Helpers ---- */
  const handleViewInGraph = (nodeKey: string) => {
    showInGraph(entityIdOf(nodeKey));
  };

  const formatDate = (d?: string) => {
    if (!d) return '';
    const date = new Date(d);
    const now = new Date();
    const diffH = Math.floor((now.getTime() - date.getTime()) / 3600000);
    if (diffH < 1) return 'just now';
    if (diffH < 24) return `${diffH}h ago`;
    const diffD = Math.floor(diffH / 24);
    if (diffD < 7) return `${diffD}d ago`;
    return date.toLocaleDateString();
  };

  const getDescription = (e: ViewerEntity): string => {
    const md = e.metadata || {};
    return (md.description as string) || (md.insight as string) || '';
  };

  /* ================================================================ */
  return (
    <div className="absolute inset-0 overflow-hidden flex">
      {/* ---- LEFT PANEL: Incident list ---- */}
      <div className="w-[380px] flex-shrink-0 border-r border-gray-200 dark:border-gray-700 flex flex-col bg-white dark:bg-gray-800">
        {/* Search */}
        <div className="p-3 border-b border-gray-200 dark:border-gray-700">
          <input
            type="text"
            placeholder="Search incidents..."
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            className="w-full px-3 py-2 text-sm border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-700 text-gray-900 dark:text-gray-100 placeholder-gray-400 focus:ring-2 focus:ring-blue-500 focus:border-blue-500"
          />
          <p className="text-xs text-gray-500 dark:text-gray-400 mt-1">
            {filtered.length} of {incidents.length} incidents{correctionCount > 0 ? ` (${correctionCount} documentation corrections are in the graph, not listed here)` : ''}
          </p>
        </div>

        {/* Trending patterns (expandable) */}
        {trendingPatterns.length > 0 && (
          <div className="p-3 border-b border-gray-200 dark:border-gray-700 bg-amber-50 dark:bg-amber-900/20">
            <button
              onClick={() => setTrendingExpanded(!trendingExpanded)}
              className="w-full text-left text-xs font-semibold text-amber-700 dark:text-amber-400 uppercase tracking-wider mb-2 flex items-center justify-between"
            >
              <span title={trendingAsOf ? `Measured back from the last ingestion, ${trendingAsOf}` : undefined}>
                Trending Patterns ({trendingPatterns.length})
              </span>
              <span className="text-amber-500">{trendingExpanded ? '▲' : '▼'}</span>
            </button>
            <div className="space-y-1">
              {(trendingExpanded ? trendingPatterns : trendingPatterns.slice(0, 5)).map((p, i) => (
                <button
                  key={`tp-${p.nodeId || i}`}
                  onClick={() => handleViewInGraph(p.nodeId)}
                  className="w-full text-left flex items-center justify-between px-2 py-1 rounded hover:bg-amber-100 dark:hover:bg-amber-900/40 text-xs"
                >
                  <span className="text-gray-700 dark:text-gray-300 truncate flex-1">
                    {p.entity?.name || p.nodeId}
                  </span>
                  <span className="font-mono text-amber-600 dark:text-amber-400 ml-2">
                    {p.trendScore?.toFixed(1)}
                  </span>
                </button>
              ))}
            </div>
          </div>
        )}

        {/* Incident list */}
        <div className="flex-1 overflow-y-auto">
          {filtered.length === 0 ? (
            <div className="p-6 text-center text-gray-400 text-sm">
              {incidents.length === 0
                ? 'No incidents in knowledge base. Ingest RCA data to populate.'
                : 'No incidents match your search.'}
            </div>
          ) : (
            filtered.map((inc, idx) => {
              const conns = connectionCount(inc.key);
              const desc = getDescription(inc);
              return (
                <button
                  key={`inc-${inc.key || idx}`}
                  onClick={() => setSelectedKey(inc.key)}
                  className={`w-full text-left p-3 border-b border-gray-100 dark:border-gray-700/50 hover:bg-gray-50 dark:hover:bg-gray-700/50 transition-colors ${
                    selectedKey === inc.key ? 'bg-blue-50 dark:bg-blue-900/20 border-l-2 border-l-blue-500' : ''
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <span className="text-sm font-medium text-gray-900 dark:text-gray-100 leading-tight">
                      {inc.name}
                    </span>
                    <span className="text-xs text-gray-400 flex-shrink-0 whitespace-nowrap">
                      {formatDate(inc.metadata?.lastSeen as string || inc.updatedAt)}
                    </span>
                  </div>
                  {desc && (
                    <p className="text-xs text-gray-500 dark:text-gray-400 mt-1 line-clamp-2 leading-relaxed">
                      {desc.slice(0, 120)}
                    </p>
                  )}
                  <div className="flex items-center gap-2 mt-1.5">
                    <span className="text-xs px-1.5 py-0.5 rounded bg-gray-100 dark:bg-gray-700 text-gray-500 dark:text-gray-400">
                      {conns} connections
                    </span>
                    {inc.domain && (
                      <span className="text-xs text-gray-400">{inc.domain}</span>
                    )}
                  </div>
                </button>
              );
            })
          )}
        </div>
      </div>

      {/* ---- RIGHT PANEL: RCA Chain ---- */}
      <div className="flex-1 overflow-y-auto bg-gray-50 dark:bg-gray-900 p-6">
        {!selectedEntity ? (
          <div className="flex items-center justify-center h-full text-gray-400 dark:text-gray-500">
            <div className="text-center max-w-md">
              <svg className="w-16 h-16 mx-auto mb-4 opacity-30" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
              </svg>
              <p className="text-lg font-medium">Select an incident to investigate</p>
              <p className="text-sm mt-1 text-gray-400">
                Each incident shows its RCA chain: symptoms, root causes, and known resolutions.
              </p>
            </div>
          </div>
        ) : (
          <div className="max-w-3xl mx-auto">
            {/* Incident header */}
            <div className="bg-white dark:bg-gray-800 rounded-lg shadow-sm p-5 mb-6">
              <div className="flex items-start justify-between">
                <div className="flex-1 min-w-0">
                  <h2 className="text-lg font-semibold text-gray-900 dark:text-gray-100">
                    {selectedEntity.name}
                  </h2>
                  <div className="flex items-center gap-2 mt-1.5 flex-wrap">
                    <span className="text-xs px-2 py-0.5 rounded-full bg-red-100 dark:bg-red-900/30 text-red-700 dark:text-red-400 font-medium">
                      {selectedEntity.entityType}
                    </span>
                    {selectedEntity.domain && (
                      <span className="text-xs px-2 py-0.5 rounded-full bg-blue-100 dark:bg-blue-900/30 text-blue-700 dark:text-blue-400">
                        {selectedEntity.domain}
                      </span>
                    )}
                    <span className="text-xs text-gray-400">
                      {formatDate(selectedEntity.metadata?.lastSeen as string || selectedEntity.updatedAt)}
                    </span>
                  </div>
                </div>
                <button
                  onClick={() => handleViewInGraph(selectedEntity.key)}
                  className="text-xs px-3 py-1.5 bg-blue-600 text-white rounded-md hover:bg-blue-700 transition-colors flex-shrink-0 ml-3"
                >
                  View in Graph
                </button>
              </div>
              {getDescription(selectedEntity) && (
                <p className="mt-3 text-sm text-gray-600 dark:text-gray-300 leading-relaxed">
                  {getDescription(selectedEntity)}
                </p>
              )}
            </div>

            {/* RCA Chain sections */}
            {rcaChain.size === 0 ? (
              <div className="text-center text-gray-400 py-12">
                <p className="text-sm">No RCA chain found for this incident.</p>
                <p className="text-xs mt-1">This incident may not have connected symptoms, root causes, or resolutions yet.</p>
              </div>
            ) : (
              <div className="space-y-6">
                {SECTION_ORDER.map((section) => {
                  const items = rcaChain.get(section);
                  if (!items || items.length === 0) return null;
                  const meta = SECTION_META[section];
                  return (
                    <div key={section}>
                      <h3 className="text-xs font-semibold uppercase tracking-wider mb-3 flex items-center gap-2" style={{ color: meta.color }}>
                        <span>{meta.icon}</span>
                        <span>{meta.label}</span>
                        <span className="text-gray-400 font-normal">({items.length})</span>
                      </h3>
                      <div className="space-y-2">
                        {items.map((item, i) => {
                          const desc = getDescription(item.entity);
                          return (
                            <div
                               key={`${section}-${item.entity.key}-${i}`}

                              className="bg-white dark:bg-gray-800 rounded-lg shadow-sm p-4 border-l-4 hover:shadow-md transition-shadow cursor-pointer group"
                              style={{ borderLeftColor: meta.color }}
                               onClick={() => handleViewInGraph(item.entity.key)}
                            >
                              <div className="flex items-start justify-between gap-2">
                                <div className="flex-1 min-w-0">
                                  <span className="text-sm font-medium text-gray-900 dark:text-gray-100">
                                    {item.entity.name}
                                  </span>
                                  <span className="text-xs text-gray-400 ml-2 font-mono">
                                    {item.edgeType.replace(/_/g, ' ').toLowerCase()}
                                  </span>
                                </div>
                                <span className="text-xs text-blue-500 opacity-0 group-hover:opacity-100 transition-opacity flex-shrink-0">
                                  view in graph →
                                </span>
                              </div>
                              {desc && (
                                <p className="text-xs text-gray-500 dark:text-gray-400 mt-1.5 leading-relaxed line-clamp-3">
                                  {desc.slice(0, 300)}
                                </p>
                              )}
                              {item.entity.domain && (
                                <span className="inline-block text-xs text-gray-400 mt-1.5">
                                  {item.entity.domain}
                                </span>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            {/* Sources & Evidence Links */}
            {evidenceLinks.size > 0 && (
              <div className="mt-6">
                <h3 className="text-xs font-semibold uppercase tracking-wider mb-3 text-gray-500 dark:text-gray-400 flex items-center gap-2">
                  <span>🔗</span>
                  <span>Sources &amp; Evidence</span>
                  <span className="text-gray-400 font-normal">
                    ({Array.from(evidenceLinks.values()).reduce((s, a) => s + a.length, 0)})
                  </span>
                </h3>
                <div className="bg-white dark:bg-gray-800 rounded-lg shadow-sm p-4 space-y-4">
                  {Array.from(evidenceLinks.entries())
                  .sort(([a], [b]) => {
                    // Operational types first, documentation types last
                    const OP: EvidenceLinkType[] = ['argo_workflow','argo_logs','raas_job','grafana','cloudwatch','s3','github'];
                    const aIdx = OP.indexOf(a); const bIdx = OP.indexOf(b);
                    if (aIdx !== -1 && bIdx !== -1) return aIdx - bIdx;
                    if (aIdx !== -1) return -1;
                    if (bIdx !== -1) return 1;
                    return 0;
                  })
                  .map(([type, refs]) => (
                    <div key={type}>
                      <div className="text-xs font-medium text-gray-500 dark:text-gray-400 mb-1.5 flex items-center gap-1.5">
                        <span>{EVIDENCE_TYPE_ICONS[type] || '🔹'}</span>
                        <span>{EVIDENCE_TYPE_LABELS[type] || type}</span>
                        <span className="text-gray-400">({refs.length})</span>
                      </div>
                      <div className="space-y-1 ml-5">
                        {refs.map((ref, i) => (
                          <a
                            key={`ev-${type}-${i}`}
                            href={ref.url}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="block text-xs text-blue-600 dark:text-blue-400 hover:underline truncate"
                            title={ref.url}
                          >
                            {ref.label || ref.url.replace(/^https?:\/\//, '').slice(0, 80)}
                          </a>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
};

export default IssueTriage;
