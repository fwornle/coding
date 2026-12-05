// VOKB's Trending Patterns rail section, ported from OKM viewer/src/components/
// KnowledgeGraph/TrendingPanel.tsx. Only the wiring changed: patterns come from
// ./okmState, a click writes the unified selection. OKM's ids carry a layer
// prefix ("pattern:<uuid>"), which VOKB passed on and so selected nothing; they
// are resolved to the entity id here.
/**
 * TrendingPanel
 *
 * Collapsible sidebar panel showing trending patterns from Redux state.
 * Clicking a pattern navigates to it in the graph.
 */

import React, { useState } from 'react';
import { entityIdOf, type ApiClient } from '@/api/ApiClient';
import { selectInViewer } from './navigation';
import { useTrendingPatterns } from './okmState';

/** Score dot color: green = rising, amber = stable, gray = flat */
function scoreColor(score: number): string {
  if (score > 1.5) return 'bg-green-500';
  if (score > 1.0) return 'bg-amber-400';
  return 'bg-gray-300';
}

function scoreBadgeClass(score: number): string {
  if (score > 1.5) return 'bg-green-100 text-green-700 dark:bg-green-900 dark:text-green-300';
  if (score > 1.0) return 'bg-amber-100 text-amber-700 dark:bg-amber-900 dark:text-amber-300';
  return 'bg-gray-100 text-gray-500 dark:bg-gray-700 dark:text-gray-400';
}

export const TrendingPanel: React.FC<{ apiClient: ApiClient }> = ({ apiClient }) => {
  const trendingPatterns = useTrendingPatterns(apiClient);
  const [expanded, setExpanded] = useState(false);

  return (
    <div className="bg-white dark:bg-gray-800 rounded-lg shadow p-2">
      <button
        onClick={() => setExpanded(!expanded)}
        className="w-full flex items-center justify-between text-xs font-semibold text-gray-700 dark:text-gray-300"
      >
        <span>Trending Patterns</span>
        <span className="flex items-center gap-1">
          {trendingPatterns.length > 0 && (
            <span className="bg-blue-100 text-blue-700 dark:bg-blue-900 dark:text-blue-300 text-[10px] px-1.5 py-0.5 rounded-full">
              {trendingPatterns.length}
            </span>
          )}
          <span className="text-gray-400 dark:text-gray-500 text-[10px]">{expanded ? '\u25B2' : '\u25BC'}</span>
        </span>
      </button>

      {expanded && (
        <div className="mt-1.5 space-y-1">
          {trendingPatterns.length === 0 ? (
            <div className="text-[10px] text-gray-400 dark:text-gray-500 space-y-1 px-1">
              <p>No recurring patterns detected yet.</p>
              <p className="text-gray-300 dark:text-gray-600">
                Patterns appear here when the same failure modes are ingested multiple times.
                Run more RCA analyses to build occurrence data.
              </p>
            </div>
          ) : (
            trendingPatterns.map((pattern) => {
              const name = pattern.entity?.name ?? pattern.nodeId;
              const trends = pattern.trends;
              const allZero = trends && trends.last7Days === 0 && trends.last30Days === 0 && trends.last90Days === 0;

              return (
                <button
                  key={pattern.nodeId}
                  onClick={() => {
                    selectInViewer(entityIdOf(pattern.nodeId));
                  }}
                  className="w-full flex items-center justify-between text-left px-1 py-0.5 rounded hover:bg-gray-50 dark:hover:bg-gray-700 transition-colors"
                >
                  <span className="flex items-center gap-1.5 flex-1 min-w-0 mr-1">
                    <span className={`w-1.5 h-1.5 rounded-full flex-shrink-0 ${scoreColor(pattern.trendScore)}`} />
                    <span className="text-xs text-gray-700 dark:text-gray-300 truncate" title={name}>
                      {name}
                    </span>
                  </span>
                  <span className="flex items-center gap-1 flex-shrink-0">
                    <span className={`text-[10px] px-1.5 py-0.5 rounded-full font-medium ${scoreBadgeClass(pattern.trendScore)}`}>
                      {pattern.trendScore.toFixed(1)}
                    </span>
                    {trends && (
                      <span
                        className={`text-[10px] ${allZero ? 'text-gray-300 dark:text-gray-600' : 'text-gray-400 dark:text-gray-500'}`}
                        title={allZero
                          ? 'No occurrences recorded yet \u2014 counts update on new ingestions (7d / 30d / 90d)'
                          : `Occurrences: ${trends.last7Days} in 7 days, ${trends.last30Days} in 30 days, ${trends.last90Days} in 90 days`
                        }
                      >
                        {trends.last7Days}/{trends.last30Days}/{trends.last90Days}
                      </span>
                    )}
                  </span>
                </button>
              );
            })
          )}
        </div>
      )}
    </div>
  );
};
