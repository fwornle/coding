// VOKB's correlation detail modal, ported from OKM viewer/src/components/
// KnowledgeGraph/CorrelationDetail.tsx. Only the wiring changed: entities and
// edges come from the unified graph (./model), navigation writes the unified
// selection.
/**
 * CorrelationDetail Modal
 *
 * Full-screen overlay showing detailed cross-pipeline correlation analysis.
 * Displays source/target entities side-by-side, shared concepts,
 * correlation explanation, and entity navigation.
 */

import React, { useMemo, useCallback } from 'react';
import type { ApiClient } from '@/api/ApiClient';
import type { System } from '@/config/system-endpoints';
import { useVokbGraph, type ViewerEntity } from './model';
import { selectInViewer } from './navigation';
import type { Correlation } from './okmClient';

interface CorrelationDetailProps {
  correlation: Correlation;
  onClose: () => void;
  apiClient: ApiClient;
  system: System;
}

// Readable labels and explanations for correlation types
const TYPE_META: Record<string, { label: string; color: string; badgeClass: string; explanation: string }> = {
  shared_infrastructure: {
    label: 'Shared Infrastructure',
    color: 'purple',
    badgeClass: 'bg-purple-100 text-purple-700 border-purple-200 dark:bg-purple-900 dark:text-purple-300 dark:border-purple-700',
    explanation:
      'Both patterns share common infrastructure components (services, nodes, or platforms). Failures in one pipeline may cascade to the other through these shared dependencies.',
  },
  similar_root_cause: {
    label: 'Similar Root Cause',
    color: 'red',
    badgeClass: 'bg-red-100 text-red-700 border-red-200 dark:bg-red-900 dark:text-red-300 dark:border-red-700',
    explanation:
      'Both patterns share the same ontology class, suggesting structurally similar failure modes. A root cause fix in one pipeline may also resolve failures in the other.',
  },
  temporal_co_occurrence: {
    label: 'Temporal Co-occurrence',
    color: 'blue',
    badgeClass: 'bg-blue-100 text-blue-700 border-blue-200 dark:bg-blue-900 dark:text-blue-300 dark:border-blue-700',
    explanation:
      'Both patterns occurred within overlapping 7-day time windows. This temporal proximity suggests they may be triggered by the same upstream event or environmental change.',
  },
};

const DOMAIN_STYLES: Record<string, { label: string; badgeClass: string }> = {
  raas: { label: 'RaaS', badgeClass: 'bg-green-100 text-green-700 dark:bg-green-900 dark:text-green-300' },
  kpifw: { label: 'KPI-FW', badgeClass: 'bg-indigo-100 text-indigo-700 dark:bg-indigo-900 dark:text-indigo-300' },
  general: { label: 'General', badgeClass: 'bg-gray-100 text-gray-700 dark:bg-gray-700 dark:text-gray-300' },
};

/** Confidence level label */
function confidenceLabel(c: number): { text: string; className: string } {
  if (c >= 0.7) return { text: 'High', className: 'text-green-600 dark:text-green-400' };
  if (c >= 0.4) return { text: 'Medium', className: 'text-amber-600 dark:text-amber-400' };
  return { text: 'Low', className: 'text-gray-500 dark:text-gray-400' };
}

export const CorrelationDetail: React.FC<CorrelationDetailProps> = ({ correlation, onClose, apiClient, system }) => {
  const { entities, edges } = useVokbGraph(apiClient, system);

  // Resolve source and target entities
  const sourceEntity = useMemo(
    () => entities.find((e) => e.key === correlation.source) || null,
    [entities, correlation.source]
  );
  const targetEntity = useMemo(
    () => entities.find((e) => e.key === correlation.target) || null,
    [entities, correlation.target]
  );

  // Find shared neighbor entities (connected to both source and target, excluding correlation edges)
  const sharedNeighbors = useMemo(() => {
    const srcNeighbors = new Set<string>();
    const tgtNeighbors = new Set<string>();
    for (const edge of edges) {
      if (edge.type === 'CORRELATED_WITH') continue;
      if (edge.source === correlation.source) srcNeighbors.add(edge.target);
      if (edge.target === correlation.source) srcNeighbors.add(edge.source);
      if (edge.source === correlation.target) tgtNeighbors.add(edge.target);
      if (edge.target === correlation.target) tgtNeighbors.add(edge.source);
    }
    const shared = [...srcNeighbors].filter((n) => tgtNeighbors.has(n));
    return shared
      .map((key) => entities.find((e) => e.key === key))
      .filter(Boolean) as ViewerEntity[];
  }, [edges, entities, correlation.source, correlation.target]);

  // Find direct edges for each entity (non-correlation, deduped)
  const getEntityEdges = useCallback(
    (entityKey: string): { type: string; neighborName: string; neighborKey: string; direction: string }[] => {
      const seen = new Set<string>();
      const result: { type: string; neighborName: string; neighborKey: string; direction: string }[] = [];
      for (const edge of edges) {
        if (edge.type === 'CORRELATED_WITH') continue;
        let neighbor: string | null = null;
        let dir = '';
        if (edge.source === entityKey) { neighbor = edge.target; dir = 'out'; }
        else if (edge.target === entityKey) { neighbor = edge.source; dir = 'in'; }
        if (!neighbor) continue;
        const dedupKey = `${edge.type}|${neighbor}`;
        if (seen.has(dedupKey)) continue;
        seen.add(dedupKey);
        const entity = entities.find((e) => e.key === neighbor);
        result.push({
          type: edge.type,
          neighborName: entity?.name || neighbor,
          neighborKey: neighbor,
          direction: dir,
        });
      }
      return result.slice(0, 12); // cap for readability
    },
    [edges, entities]
  );

  const navigateToEntity = useCallback(
    (key: string) => {
      selectInViewer(key);
      onClose();
    },
    [onClose]
  );

  const typeMeta = TYPE_META[correlation.correlationType] || TYPE_META.shared_infrastructure;
  const conf = confidenceLabel(correlation.confidence);

  const sourceEdges = useMemo(
    () => getEntityEdges(correlation.source),
    [getEntityEdges, correlation.source]
  );
  const targetEdges = useMemo(
    () => getEntityEdges(correlation.target),
    [getEntityEdges, correlation.target]
  );

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black bg-opacity-50" onClick={onClose}>
      <div
        className="bg-white dark:bg-gray-800 rounded-xl shadow-2xl w-full max-w-4xl mx-4 max-h-[85vh] overflow-hidden flex flex-col"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="border-b border-gray-200 dark:border-gray-700 px-6 py-4 flex items-center justify-between flex-shrink-0">
          <div>
            <h3 className="text-lg font-bold text-gray-900 dark:text-gray-100">Correlation Analysis</h3>
            <div className="flex items-center gap-2 mt-1">
              <span className={`text-xs px-2 py-0.5 rounded-full border font-medium ${typeMeta.badgeClass}`}>
                {typeMeta.label}
              </span>
              <span className={`text-xs font-medium ${conf.className}`}>
                {(correlation.confidence * 100).toFixed(0)}% confidence ({conf.text})
              </span>
            </div>
          </div>
          <button
            onClick={onClose}
            className="text-gray-400 hover:text-gray-600 dark:hover:text-gray-300 text-2xl leading-none px-2"
            aria-label="Close"
          >
            &times;
          </button>
        </div>

        {/* Scrollable body */}
        <div className="flex-1 overflow-y-auto p-6 space-y-5">
          {/* Explanation */}
          <div className="bg-gray-50 dark:bg-gray-700 rounded-lg p-4 text-sm text-gray-700 dark:text-gray-300 leading-relaxed">
            {typeMeta.explanation}
          </div>

          {/* Shared Concepts */}
          {correlation.sharedConcepts.length > 0 && (
            <div>
              <h4 className="text-sm font-semibold text-gray-600 dark:text-gray-400 mb-2 uppercase tracking-wide">
                Shared Concepts
              </h4>
              <div className="flex flex-wrap gap-2">
                {correlation.sharedConcepts.map((concept, i) => {
                  // If a concept matches a known entity, make it clickable
                  const matchedEntity = entities.find(
                    (e) => e.name.toLowerCase() === concept.toLowerCase()
                  );
                  return matchedEntity ? (
                    <button
                      key={i}
                      onClick={() => navigateToEntity(matchedEntity.key)}
                      className="px-3 py-1.5 bg-purple-50 dark:bg-purple-900/30 text-purple-700 dark:text-purple-300 text-sm rounded-lg border border-purple-200 dark:border-purple-700 hover:bg-purple-100 dark:hover:bg-purple-900/50 transition-colors cursor-pointer font-medium"
                      title={`Navigate to ${matchedEntity.name}`}
                    >
                      {concept}
                    </button>
                  ) : (
                    <span
                      key={i}
                      className="px-3 py-1.5 bg-gray-100 dark:bg-gray-700 text-gray-700 dark:text-gray-300 text-sm rounded-lg border border-gray-200 dark:border-gray-600 font-medium"
                    >
                      {concept}
                    </span>
                  );
                })}
              </div>
            </div>
          )}

          {/* Side-by-side entity cards */}
          <div className="grid grid-cols-2 gap-4">
            {/* Source entity */}
            <EntityCard
              entity={sourceEntity}
              entityKey={correlation.source}
              label="Source"
              entityEdges={sourceEdges}
              sharedNeighborKeys={new Set(sharedNeighbors.map((n) => n.key))}
              onNavigate={navigateToEntity}
            />

            {/* Target entity */}
            <EntityCard
              entity={targetEntity}
              entityKey={correlation.target}
              label="Target"
              entityEdges={targetEdges}
              sharedNeighborKeys={new Set(sharedNeighbors.map((n) => n.key))}
              onNavigate={navigateToEntity}
            />
          </div>

          {/* Shared neighbors (bridge entities) */}
          {sharedNeighbors.length > 0 && (
            <div>
              <h4 className="text-sm font-semibold text-gray-600 dark:text-gray-400 mb-2 uppercase tracking-wide">
                Bridge Entities ({sharedNeighbors.length})
              </h4>
              <p className="text-xs text-gray-500 dark:text-gray-400 mb-2">
                Entities connected to both sides of this correlation — the shared infrastructure or context linking these patterns.
              </p>
              <div className="grid grid-cols-2 gap-2">
                {sharedNeighbors.slice(0, 8).map((entity) => (
                  <button
                    key={entity.key}
                    onClick={() => navigateToEntity(entity.key)}
                    className="text-left px-3 py-2 bg-amber-50 dark:bg-amber-900/30 rounded-lg border border-amber-200 dark:border-amber-700 hover:bg-amber-100 dark:hover:bg-amber-900/50 transition-colors"
                  >
                    <div className="text-sm font-medium text-gray-900 dark:text-gray-100 truncate">{entity.name}</div>
                    <div className="flex gap-1 mt-0.5">
                      <span className="text-[10px] px-1.5 py-0.5 bg-white dark:bg-gray-700 text-gray-500 dark:text-gray-400 rounded">
                        {entity.entityType}
                      </span>
                      {entity.domain && (
                        <span className={`text-[10px] px-1.5 py-0.5 rounded ${DOMAIN_STYLES[entity.domain]?.badgeClass || 'bg-gray-100 text-gray-500 dark:bg-gray-700 dark:text-gray-400'}`}>
                          {DOMAIN_STYLES[entity.domain]?.label || entity.domain}
                        </span>
                      )}
                    </div>
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="border-t border-gray-200 dark:border-gray-700 px-6 py-3 flex justify-end flex-shrink-0">
          <button
            onClick={onClose}
            className="px-4 py-2 text-sm font-medium text-gray-700 dark:text-gray-300 bg-white dark:bg-gray-700 border border-gray-300 dark:border-gray-600 rounded-md hover:bg-gray-50 dark:hover:bg-gray-600"
          >
            Close
          </button>
        </div>
      </div>
    </div>
  );
};

// --- Entity Card subcomponent ---

interface EntityCardProps {
  entity: ViewerEntity | null;
  entityKey: string;
  label: string;
  entityEdges: { type: string; neighborName: string; neighborKey: string; direction: string }[];
  sharedNeighborKeys: Set<string>;
  onNavigate: (key: string) => void;
}

const EDGE_TYPE_LABELS: Record<string, string> = {
  DERIVED_FROM: 'derived from', PART_OF: 'part of', CONTAINS: 'contains',
  HAS_TYPE: 'has type', HAS_VERSION: 'has version',
  CAUSED_BY: 'caused by', CAUSED: 'caused', HAS_ROOT_CAUSE: 'has root cause',
  HAS_SYMPTOM: 'has symptom', INDICATES: 'indicates',
  OBSERVED_IN: 'observed in', LOCATED_IN: 'located in', DEPLOYED_ON: 'deployed on',
  RUNS_ON: 'runs on', RUNS_IN: 'runs in', MANAGED_BY: 'managed by',
  READS: 'reads', PROCESSES: 'processes', CONSUMED_BY: 'consumed by',
  STORED_IN: 'stored in', USES: 'uses',
  RESOLVES: 'resolves', MITIGATES: 'mitigates', APPLIED_TO: 'applied to',
  APPLIES_TO: 'applies to', MATCHES: 'matches',
  CORRELATED_WITH: 'correlated with', DEPENDS_ON: 'depends on', AFFECTS: 'affects',
  RELATES_TO: 'relates to', MEASURES_ON: 'measures on',
};

const EntityCard: React.FC<EntityCardProps> = ({
  entity,
  entityKey,
  label,
  entityEdges,
  sharedNeighborKeys,
  onNavigate,
}) => {
  if (!entity) {
    return (
      <div className="bg-gray-50 dark:bg-gray-700 rounded-lg border border-gray-200 dark:border-gray-600 p-4">
        <div className="text-xs font-medium text-gray-400 dark:text-gray-500 uppercase mb-1">{label}</div>
        <div className="text-sm text-gray-500 dark:text-gray-400 italic">Entity not found: {entityKey}</div>
      </div>
    );
  }

  const domainStyle = DOMAIN_STYLES[entity.domain] || DOMAIN_STYLES.general;
  const descSegments = entity.description ? entity.description.split(' | ').filter(Boolean) : [];

  return (
    <div className="bg-white dark:bg-gray-800 rounded-lg border border-gray-200 dark:border-gray-700 shadow-sm overflow-hidden">
      {/* Card header */}
      <div className="bg-gray-50 dark:bg-gray-700 px-4 py-2 border-b border-gray-100 dark:border-gray-600 flex items-center justify-between">
        <span className="text-[10px] font-semibold text-gray-400 dark:text-gray-500 uppercase tracking-wider">{label}</span>
        <span className={`text-[10px] px-1.5 py-0.5 rounded font-medium ${domainStyle.badgeClass}`}>
          {domainStyle.label}
        </span>
      </div>

      <div className="p-4 space-y-3">
        {/* Entity name + type */}
        <div>
          <button
            onClick={() => onNavigate(entity.key)}
            className="text-sm font-bold text-blue-700 dark:text-blue-400 hover:text-blue-900 dark:hover:text-blue-300 hover:underline text-left"
            title="Navigate to this entity in the graph"
          >
            {entity.name}
          </button>
          <div className="flex gap-1 mt-1">
            <span className="text-[10px] px-1.5 py-0.5 bg-blue-100 text-blue-700 dark:bg-blue-900 dark:text-blue-300 rounded">{entity.entityType}</span>
            {entity.ontologyClass && entity.ontologyClass !== entity.entityType && (
              <span className="text-[10px] px-1.5 py-0.5 bg-purple-100 text-purple-700 dark:bg-purple-900 dark:text-purple-300 rounded">{entity.ontologyClass}</span>
            )}
            <span className={`text-[10px] px-1.5 py-0.5 rounded ${entity.layer === 'pattern' ? 'bg-amber-100 text-amber-700 dark:bg-amber-900 dark:text-amber-300' : 'bg-blue-50 text-blue-600 dark:bg-blue-900/50 dark:text-blue-300'}`}>
              {entity.layer}
            </span>
          </div>
        </div>

        {/* Description */}
        {descSegments.length > 0 && (
          <div className="text-xs text-gray-600 dark:text-gray-400 leading-relaxed">
            {descSegments.length === 1 ? (
              <p>{descSegments[0]}</p>
            ) : (
              <ul className="list-disc pl-3 space-y-0.5">
                {descSegments.slice(0, 3).map((seg, i) => <li key={i}>{seg.trim()}</li>)}
                {descSegments.length > 3 && (
                  <li className="text-gray-400 dark:text-gray-500 italic">...and {descSegments.length - 3} more</li>
                )}
              </ul>
            )}
          </div>
        )}

        {/* Key relationships */}
        {entityEdges.length > 0 && (
          <div>
            <div className="text-[10px] font-semibold text-gray-400 dark:text-gray-500 uppercase tracking-wider mb-1">
              Connections ({entityEdges.length})
            </div>
            <div className="space-y-0.5 max-h-32 overflow-y-auto">
              {entityEdges.map((edge, i) => {
                const isShared = sharedNeighborKeys.has(edge.neighborKey);
                return (
                  <button
                    key={i}
                    onClick={() => onNavigate(edge.neighborKey)}
                    className={`w-full text-left text-[11px] rounded px-2 py-1 flex items-center gap-1 transition-colors ${
                      isShared
                        ? 'bg-amber-50 hover:bg-amber-100 border border-amber-200 dark:bg-amber-900/30 dark:hover:bg-amber-900/50 dark:border-amber-700'
                        : 'bg-gray-50 hover:bg-blue-50 dark:bg-gray-700 dark:hover:bg-gray-600'
                    }`}
                    title={`${EDGE_TYPE_LABELS[edge.type] || edge.type}: ${edge.neighborName}`}
                  >
                    <span className="text-gray-400 dark:text-gray-500 text-[10px] flex-shrink-0">
                      {edge.direction === 'out' ? '\u2192' : '\u2190'}
                    </span>
                    <span className="text-[10px] text-gray-400 dark:text-gray-500 flex-shrink-0 w-16 truncate">
                      {EDGE_TYPE_LABELS[edge.type] || edge.type}
                    </span>
                    <span className={`truncate font-medium ${isShared ? 'text-amber-800 dark:text-amber-300' : 'text-gray-700 dark:text-gray-300'}`}>
                      {edge.neighborName}
                    </span>
                    {isShared && (
                      <span className="text-[9px] text-amber-500 dark:text-amber-400 flex-shrink-0 ml-auto" title="Bridge entity (shared)">
                        bridge
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
