// VOKB's Cross-Pipeline Correlations rail section, ported from OKM viewer/src/
// components/KnowledgeGraph/CorrelationPanel.tsx. Only the wiring changed:
// correlations live in ./okmState, entities come from ./model.
/**
 * CorrelationPanel
 *
 * Collapsible sidebar panel for triggering cross-pipeline correlation
 * analysis and displaying results.
 */

import React, { useState } from 'react';
import type { ApiClient } from '@/api/ApiClient';
import type { System } from '@/config/system-endpoints';
import { CorrelationDetail } from './CorrelationDetail';
import { useVokbGraph } from './model';
import type { Correlation } from './okmClient';
import { useOkmClient, useOkmCorrelations } from './okmState';

const TYPE_LABELS: Record<string, string> = {
  shared_infrastructure: 'Infra',
  similar_root_cause: 'Root Cause',
  temporal_co_occurrence: 'Temporal',
};

const TYPE_COLORS: Record<string, string> = {
  shared_infrastructure: 'bg-purple-100 text-purple-700 dark:bg-purple-900 dark:text-purple-300',
  similar_root_cause: 'bg-red-100 text-red-700 dark:bg-red-900 dark:text-red-300',
  temporal_co_occurrence: 'bg-blue-100 text-blue-700 dark:bg-blue-900 dark:text-blue-300',
};

export const CorrelationPanel: React.FC<{ apiClient: ApiClient; system: System }> = ({ apiClient, system }) => {
  const okbClient = useOkmClient(apiClient);
  const correlations = useOkmCorrelations((s) => s.correlations);
  const correlationsLoading = useOkmCorrelations((s) => s.correlationsLoading);
  const runCorrelations = useOkmCorrelations((s) => s.runCorrelations);
  const { entities } = useVokbGraph(apiClient, system);
  const [expanded, setExpanded] = useState(false);
  const [selectedCorrelation, setSelectedCorrelation] = useState<Correlation | null>(null);

  // Check which domains are present — correlation requires both raas AND kpifw
  const domains = new Set(entities.map((e) => e.domain).filter(Boolean));
  const hasBothDomains = domains.has('raas') && domains.has('kpifw');
  const presentDomains = Array.from(domains).join(', ') || 'none';

  const resolveName = (nodeId: string): string => {
    const entity = entities.find((e) => e.key === nodeId);
    return entity?.name || nodeId;
  };

  return (
    <div className="bg-white dark:bg-gray-800 rounded-lg shadow p-2">
      <button
        onClick={() => setExpanded(!expanded)}
        className="w-full flex items-center justify-between text-xs font-semibold text-gray-700 dark:text-gray-300"
      >
        <span>Cross-Pipeline Correlations</span>
        <span className="flex items-center gap-1">
          {correlations.length > 0 && (
            <span className="bg-purple-100 text-purple-700 dark:bg-purple-900 dark:text-purple-300 text-[10px] px-1.5 py-0.5 rounded-full">
              {correlations.length}
            </span>
          )}
          <span className="text-gray-400 dark:text-gray-500 text-[10px]">{expanded ? '\u25B2' : '\u25BC'}</span>
        </span>
      </button>

      {expanded && (
        <div className="mt-1.5 space-y-1.5">
          {!hasBothDomains && (
            <div className="text-[10px] text-amber-600 dark:text-amber-400 bg-amber-50 dark:bg-amber-900/30 rounded px-2 py-1.5">
              Requires both RaaS and KPI-FW data. Currently only: {presentDomains}
            </div>
          )}
          <button
            onClick={() => void runCorrelations(okbClient)}
            disabled={correlationsLoading || !hasBothDomains}
            className="w-full text-xs px-2 py-1 border border-gray-300 dark:border-gray-600 rounded hover:bg-gray-50 dark:hover:bg-gray-700 dark:text-gray-300 disabled:opacity-50 disabled:cursor-not-allowed flex items-center justify-center gap-1"
            title={!hasBothDomains ? 'Needs entities from both raas and kpifw domains' : undefined}
          >
            {correlationsLoading ? (
              <>
                <span className="inline-block w-3 h-3 border-2 border-gray-300 border-t-blue-500 rounded-full animate-spin" />
                <span>Analyzing...</span>
              </>
            ) : (
              'Run Analysis'
            )}
          </button>

          {correlations.length === 0 && !correlationsLoading ? (
            <p className="text-[10px] text-gray-400 dark:text-gray-500">No correlations found yet</p>
          ) : (
            correlations.map((c, i) => (
              <button
                key={`${c.source}-${c.target}-${i}`}
                className="w-full text-left px-1 py-0.5 rounded bg-gray-50 dark:bg-gray-700 hover:bg-blue-50 dark:hover:bg-gray-600 cursor-pointer transition-colors"
                onClick={() => setSelectedCorrelation(c)}
                title="Click for detailed correlation analysis"
              >
                <div className="flex items-center gap-1 text-xs text-gray-700 dark:text-gray-300">
                  <span className="truncate flex-1" title={resolveName(c.source)}>
                    {resolveName(c.source)}
                  </span>
                  <span className="text-gray-400 dark:text-gray-500 flex-shrink-0">&rarr;</span>
                  <span className="truncate flex-1" title={resolveName(c.target)}>
                    {resolveName(c.target)}
                  </span>
                </div>
                <div className="flex items-center gap-1 mt-0.5">
                  <span className={`text-[10px] px-1 py-0.5 rounded ${TYPE_COLORS[c.correlationType] || 'bg-gray-100 text-gray-500 dark:bg-gray-600 dark:text-gray-400'}`}>
                    {TYPE_LABELS[c.correlationType] || c.correlationType}
                  </span>
                  <span className="text-[10px] text-gray-400 dark:text-gray-500">
                    {(c.confidence * 100).toFixed(0)}%
                  </span>
                </div>
              </button>
            ))
          )}
        </div>
      )}

      {selectedCorrelation && (
        <CorrelationDetail
          correlation={selectedCorrelation}
          onClose={() => setSelectedCorrelation(null)}
          apiClient={apiClient}
          system={system}
        />
      )}
    </div>
  );
};
