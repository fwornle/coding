// Ported from OKM viewer/src/components/IngestionStats.tsx. Markup and behaviour are
// VOKB's; only the wiring changed: OKM calls go through ./okmClient (one client
// per API base instead of VOKB's module singleton); the active snapshot
// comes from the stats query, and logs use the unified Logger categories.
/**
 * IngestionStats — Modal showing ingestion run history with token usage,
 * settings, and performance metrics. Includes KB Snapshots tab for version switching.
 * Pure Tailwind — no shadcn/ui dependency.
 */

import React, { useState, useEffect, useCallback } from 'react';
import type { ApiClient } from '@/api/ApiClient';
import type { System } from '@/config/system-endpoints';
import { Logger } from '@/lib/logging';
import { useViewerStats } from '@/panels/useViewerStats';
import { useOkmClient } from './okmState';

const LogCategories = Logger.Categories;

interface IngestionStatsProps {
  apiClient: ApiClient;
  system: System;
  isOpen: boolean;
  onClose: () => void;
  onGraphReload?: () => void;
}

interface HistoryEntry {
  id: string;
  timestamp: string;
  type: 'single' | 'batch';
  itemCount: number;
  settings: { quality: string; provider: string; model: string };
  results: { extractedCount: number; mergedCount: number; storedCount: number; errors: string[] };
  tokens: { input: number; output: number; total: number };
  llmCalls: number;
  durationMs: number;
}

interface Snapshot {
  commitHash: string;
  date: string;
  message: string;
  counts: Record<string, { nodes: number; edges: number }>;
  totalNodes: number;
  totalEdges: number;
}

type TabId = 'history' | 'snapshots';

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  return `${(ms / 60_000).toFixed(1)}m`;
}

function formatTokens(n: number): string {
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(1)}k`;
  return `${(n / 1_000_000).toFixed(2)}M`;
}

function formatTime(iso: string): string {
  try {
    const d = new Date(iso);
    return d.toLocaleString(undefined, {
      month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
    });
  } catch {
    return iso;
  }
}

const qualityColors: Record<string, string> = {
  fast: '#22c55e',
  standard: '#3b82f6',
  thorough: '#a855f7',
};

export const IngestionStats: React.FC<IngestionStatsProps> = ({ apiClient, system, isOpen, onClose, onGraphReload }) => {
  const okbClient = useOkmClient(apiClient);
  // VOKB's graphSlice copied activeSnapshot from /stats on every load and set
  // it on restore; here the stats query is the one source (refetched by
  // onGraphReload after a restore).
  const statsQ = useViewerStats(apiClient, system);
  const activeSnapshotHash =
    (statsQ.data as { activeSnapshot?: { hash: string } | null } | undefined)?.activeSnapshot?.hash ?? null;
  const [entries, setEntries] = useState<HistoryEntry[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<TabId>('history');

  // Snapshot state
  const [snapshots, setSnapshots] = useState<Snapshot[]>([]);
  const [snapshotsLoading, setSnapshotsLoading] = useState(false);
  const [snapshotsError, setSnapshotsError] = useState<string | null>(null);
  const [restoringHash, setRestoringHash] = useState<string | null>(null);
  const [restoreResult, setRestoreResult] = useState<string | null>(null);

  // ESC key to close
  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onClose(); }
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, onClose]);

  const loadData = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await okbClient.getLlmHistory(100);
      setEntries(data.entries);
      setTotal(data.total);
    } catch (err: any) {
      setError(err.message);
      Logger.error(LogCategories.API, 'Failed to load ingestion history', err);
    } finally {
      setLoading(false);
    }
  }, []);

  const loadSnapshots = useCallback(async () => {
    setSnapshotsLoading(true);
    setSnapshotsError(null);
    try {
      const data = await okbClient.getSnapshots();
      setSnapshots(data.snapshots);
    } catch (err: any) {
      setSnapshotsError(err.message);
      Logger.error(LogCategories.API, 'Failed to load snapshots', err);
    } finally {
      setSnapshotsLoading(false);
    }
  }, []);

  const handleRestore = useCallback(async (commitHash: string) => {
    setRestoringHash(commitHash);
    setRestoreResult(null);
    try {
      const result = await okbClient.restoreSnapshot(commitHash);
      setRestoreResult(
        `Restored: ${result.previousNodes} → ${result.restoredNodes} nodes, ` +
        `${result.previousEdges} → ${result.restoredEdges} edges`
      );
      // The server records the active snapshot (cleared to LIVE when restoring
      // the latest one); the reload below refetches /stats, which carries it.
      Logger.info(LogCategories.API, `KB restored from ${commitHash.slice(0, 7)}`, result);
      // Reload the graph in the viewer
      if (onGraphReload) onGraphReload();
    } catch (err: any) {
      setRestoreResult(`Error: ${err.message}`);
      Logger.error(LogCategories.API, `Failed to restore from ${commitHash}`, err);
    } finally {
      setRestoringHash(null);
    }
  }, [onGraphReload, okbClient]);

  useEffect(() => {
    if (isOpen) {
      Logger.info(LogCategories.PANELS, 'IngestionStats modal opened');
      loadData();
      loadSnapshots();
    }
  }, [isOpen, loadData, loadSnapshots]);

  const handleClose = () => {
    Logger.info(LogCategories.PANELS, 'IngestionStats modal closed');
    onClose();
  };

  if (!isOpen) return null;

  // Aggregate stats
  const totals = entries.reduce(
    (acc, e) => ({
      runs: acc.runs + 1,
      items: acc.items + e.itemCount,
      extracted: acc.extracted + e.results.extractedCount,
      stored: acc.stored + e.results.storedCount,
      merged: acc.merged + e.results.mergedCount,
      tokensIn: acc.tokensIn + e.tokens.input,
      tokensOut: acc.tokensOut + e.tokens.output,
      tokensTotal: acc.tokensTotal + e.tokens.total,
      llmCalls: acc.llmCalls + e.llmCalls,
      durationMs: acc.durationMs + e.durationMs,
      errors: acc.errors + e.results.errors.length,
    }),
    { runs: 0, items: 0, extracted: 0, stored: 0, merged: 0, tokensIn: 0, tokensOut: 0, tokensTotal: 0, llmCalls: 0, durationMs: 0, errors: 0 },
  );

  // Provider breakdown
  const providerCounts: Record<string, { runs: number; tokens: number }> = {};
  for (const e of entries) {
    const p = e.settings.provider;
    if (!providerCounts[p]) providerCounts[p] = { runs: 0, tokens: 0 };
    providerCounts[p].runs++;
    providerCounts[p].tokens += e.tokens.total;
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40" onClick={handleClose}>
      <div
        className="bg-white dark:bg-gray-800 rounded-xl shadow-2xl w-full max-w-3xl max-h-[85vh] overflow-hidden flex flex-col"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="px-6 py-4 border-b border-gray-200 dark:border-gray-700 flex-shrink-0">
          <div className="flex items-center justify-between">
            <div>
              <h2 className="text-lg font-semibold flex items-center gap-2">
                <span className="text-gray-500 dark:text-gray-400">Stats</span> Ingestion History
              </h2>
              <p className="text-sm text-gray-500 dark:text-gray-400 mt-0.5">
                {total} runs recorded &middot; {snapshots.length} snapshots
              </p>
            </div>
            <button onClick={handleClose} className="text-gray-400 hover:text-gray-600 dark:hover:text-gray-300 p-1">
              <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
              </svg>
            </button>
          </div>

          {/* Tabs */}
          <div className="flex gap-1 mt-3">
            <button
              className={`px-3 py-1.5 text-sm rounded-lg transition-colors ${
                activeTab === 'history'
                  ? 'bg-gray-800 dark:bg-gray-600 text-white'
                  : 'text-gray-600 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-700'
              }`}
              onClick={() => setActiveTab('history')}
            >
              History
            </button>
            <button
              className={`px-3 py-1.5 text-sm rounded-lg transition-colors ${
                activeTab === 'snapshots'
                  ? 'bg-gray-800 dark:bg-gray-600 text-white'
                  : 'text-gray-600 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-700'
              }`}
              onClick={() => setActiveTab('snapshots')}
            >
              Snapshots ({snapshots.length})
            </button>
          </div>
        </div>

        {activeTab === 'history' ? (
          /* ---- HISTORY TAB ---- */
          loading ? (
            <div className="p-6 flex items-center justify-center">
              <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-blue-600" />
            </div>
          ) : error ? (
            <div className="p-6">
              <div className="p-3 bg-red-50 dark:bg-red-900/30 rounded-lg border border-red-200 dark:border-red-700">
                <p className="text-sm text-red-700 dark:text-red-300">{error}</p>
              </div>
            </div>
          ) : (
            <>
              {/* Summary cards */}
              <div className="px-6 py-3 grid grid-cols-5 gap-3 border-b border-gray-200 dark:border-gray-700 flex-shrink-0">
                <SummaryCard label="Runs" value={String(totals.runs)} />
                <SummaryCard label="Entities" value={String(totals.stored)} sub={`${totals.merged} merged`} />
                <SummaryCard label="Tokens In" value={formatTokens(totals.tokensIn)} />
                <SummaryCard label="Tokens Out" value={formatTokens(totals.tokensOut)} />
                <SummaryCard label="Total Time" value={formatDuration(totals.durationMs)} sub={`${totals.llmCalls} LLM calls`} />
              </div>

              {/* Provider breakdown */}
              {Object.keys(providerCounts).length > 0 && (
                <div className="px-6 py-2 border-b border-gray-200 dark:border-gray-700 flex-shrink-0">
                  <div className="flex items-center gap-3 overflow-x-auto">
                    <span className="text-xs text-gray-400 dark:text-gray-500 flex-shrink-0">By provider:</span>
                    {Object.entries(providerCounts)
                      .sort((a, b) => b[1].runs - a[1].runs)
                      .map(([provider, stats]) => (
                        <span key={provider} className="text-xs px-2 py-0.5 bg-gray-100 dark:bg-gray-700 rounded-full text-gray-600 dark:text-gray-400 flex-shrink-0">
                          {provider}: {stats.runs} runs, {formatTokens(stats.tokens)} tok
                        </span>
                      ))}
                  </div>
                </div>
              )}

              {/* History list */}
              <div className="flex-1 overflow-y-auto min-h-0">
                {entries.length === 0 ? (
                  <div className="p-6 text-center text-gray-400 dark:text-gray-500">
                    <p>No ingestion runs recorded yet.</p>
                    <p className="text-xs mt-1">Run an ingestion to see stats here.</p>
                  </div>
                ) : (
                  <div className="divide-y divide-gray-100 dark:divide-gray-700">
                    {entries.map((entry) => (
                      <div
                        key={entry.id}
                        className="px-6 py-2.5 hover:bg-gray-50 dark:hover:bg-gray-700/50 cursor-pointer transition-colors"
                        onClick={() => setExpandedId(expandedId === entry.id ? null : entry.id)}
                      >
                        {/* Compact row */}
                        <div className="flex items-center gap-3 text-sm">
                          {/* Quality badge */}
                          <span
                            className="w-2 h-2 rounded-full flex-shrink-0"
                            style={{ backgroundColor: qualityColors[entry.settings.quality] || '#666' }}
                          />
                          {/* Timestamp */}
                          <span className="text-xs text-gray-500 dark:text-gray-400 w-28 flex-shrink-0">
                            {formatTime(entry.timestamp)}
                          </span>
                          {/* Type + count */}
                          <span className="text-xs font-mono px-1.5 py-0.5 bg-gray-100 dark:bg-gray-700 rounded text-gray-600 dark:text-gray-400 flex-shrink-0">
                            {entry.type === 'batch' ? `batch(${entry.itemCount})` : 'single'}
                          </span>
                          {/* Provider/Model */}
                          <span className="text-xs text-gray-600 dark:text-gray-400 truncate flex-shrink-0 max-w-[120px]">
                            {entry.settings.provider}/{entry.settings.model}
                          </span>
                          {/* Stats */}
                          <span className="text-xs text-gray-500 dark:text-gray-400 ml-auto flex-shrink-0">
                            {entry.results.storedCount} stored
                          </span>
                          <span className="text-xs text-gray-400 dark:text-gray-500 flex-shrink-0">
                            {formatTokens(entry.tokens.total)} tok
                          </span>
                          <span className="text-xs text-gray-400 dark:text-gray-500 flex-shrink-0 w-14 text-right">
                            {formatDuration(entry.durationMs)}
                          </span>
                          {/* Error indicator */}
                          {entry.results.errors.length > 0 && (
                            <span className="text-xs text-red-500 flex-shrink-0">
                              {entry.results.errors.length} err
                            </span>
                          )}
                        </div>

                        {/* Expanded detail */}
                        {expandedId === entry.id && (
                          <div className="mt-2 ml-5 p-3 bg-gray-50 dark:bg-gray-700/50 rounded-lg text-xs space-y-2">
                            <div className="grid grid-cols-3 gap-4">
                              <div>
                                <span className="text-gray-400">Extracted:</span>{' '}
                                <span className="font-medium text-gray-700 dark:text-gray-300">{entry.results.extractedCount}</span>
                              </div>
                              <div>
                                <span className="text-gray-400">Merged:</span>{' '}
                                <span className="font-medium text-gray-700 dark:text-gray-300">{entry.results.mergedCount}</span>
                              </div>
                              <div>
                                <span className="text-gray-400">Stored:</span>{' '}
                                <span className="font-medium text-gray-700 dark:text-gray-300">{entry.results.storedCount}</span>
                              </div>
                              <div>
                                <span className="text-gray-400">Tokens In:</span>{' '}
                                <span className="font-medium text-gray-700 dark:text-gray-300">{formatTokens(entry.tokens.input)}</span>
                              </div>
                              <div>
                                <span className="text-gray-400">Tokens Out:</span>{' '}
                                <span className="font-medium text-gray-700 dark:text-gray-300">{formatTokens(entry.tokens.output)}</span>
                              </div>
                              <div>
                                <span className="text-gray-400">LLM Calls:</span>{' '}
                                <span className="font-medium text-gray-700 dark:text-gray-300">{entry.llmCalls}</span>
                              </div>
                            </div>
                            <div>
                              <span className="text-gray-400">Quality:</span>{' '}
                              <span className="font-medium" style={{ color: qualityColors[entry.settings.quality] }}>
                                {entry.settings.quality}
                              </span>
                            </div>
                            {entry.results.errors.length > 0 && (
                              <div className="mt-1 p-2 bg-red-50 dark:bg-red-900/30 rounded border border-red-200 dark:border-red-700">
                                <p className="text-red-600 dark:text-red-400 font-medium mb-1">Errors:</p>
                                {entry.results.errors.map((err, i) => (
                                  <p key={i} className="text-red-500 dark:text-red-400 truncate">{err}</p>
                                ))}
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Footer */}
              <div className="px-6 py-3 border-t border-gray-200 dark:border-gray-700 flex justify-between items-center flex-shrink-0">
                <div className="flex gap-2">
                  <span className="text-xs px-2 py-1 border dark:border-gray-600 rounded-full text-gray-600 dark:text-gray-400">
                    {formatTokens(totals.tokensTotal)} total tokens
                  </span>
                </div>
                <button
                  onClick={handleClose}
                  className="px-4 py-1.5 bg-gray-800 text-white text-sm rounded-lg hover:bg-gray-700"
                >
                  Done
                </button>
              </div>
            </>
          )
        ) : (
          /* ---- SNAPSHOTS TAB ---- */
          snapshotsLoading ? (
            <div className="p-6 flex items-center justify-center">
              <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-blue-600" />
            </div>
          ) : snapshotsError ? (
            <div className="p-6">
              <div className="p-3 bg-red-50 dark:bg-red-900/30 rounded-lg border border-red-200 dark:border-red-700">
                <p className="text-sm text-red-700 dark:text-red-300">{snapshotsError}</p>
              </div>
            </div>
          ) : (
            <>
              {/* Restore result banner */}
              {restoreResult && (
                <div className={`px-6 py-2 border-b flex-shrink-0 ${
                  restoreResult.startsWith('Error')
                    ? 'bg-red-50 dark:bg-red-900/20 border-red-200 dark:border-red-700'
                    : 'bg-green-50 dark:bg-green-900/20 border-green-200 dark:border-green-700'
                }`}>
                  <p className={`text-xs ${
                    restoreResult.startsWith('Error')
                      ? 'text-red-700 dark:text-red-300'
                      : 'text-green-700 dark:text-green-300'
                  }`}>
                    {restoreResult}
                  </p>
                </div>
              )}

              {/* Snapshots list */}
              <div className="flex-1 overflow-y-auto min-h-0">
                {snapshots.length === 0 ? (
                  <div className="p-6 text-center text-gray-400 dark:text-gray-500">
                    <p>No KB snapshots found in git history.</p>
                    <p className="text-xs mt-1">Commit KB exports to create snapshots.</p>
                  </div>
                ) : (
                  <div className="divide-y divide-gray-100 dark:divide-gray-700">
                    {snapshots.map((snap) => {
                      const isActive = snap.commitHash === activeSnapshotHash;
                      return (
                      <div
                        key={snap.commitHash}
                        className={`px-6 py-3 transition-colors ${
                          isActive
                            ? 'bg-green-50 dark:bg-green-900/20 border-l-2 border-green-500'
                            : 'hover:bg-gray-50 dark:hover:bg-gray-700/50'
                        }`}
                      >
                        <div className="flex items-center gap-3">
                          {/* Commit hash */}
                          <span className={`text-xs font-mono px-1.5 py-0.5 rounded flex-shrink-0 ${
                            isActive
                              ? 'bg-green-100 dark:bg-green-800/40 text-green-700 dark:text-green-300'
                              : 'bg-gray-100 dark:bg-gray-700 text-gray-600 dark:text-gray-400'
                          }`}>
                            {snap.commitHash.slice(0, 7)}
                          </span>
                          {/* Date */}
                          <span className="text-xs text-gray-500 dark:text-gray-400 w-28 flex-shrink-0">
                            {formatTime(snap.date)}
                          </span>
                          {/* Message */}
                          <span className="text-sm text-gray-700 dark:text-gray-300 truncate flex-1">
                            {snap.message}
                          </span>
                          {/* Node/Edge counts */}
                          {snap.totalNodes >= 0 && (
                            <span className="text-xs text-gray-500 dark:text-gray-400 flex-shrink-0">
                              {snap.totalNodes}n / {snap.totalEdges}e
                            </span>
                          )}
                          {/* Restore button or Active badge */}
                          {isActive ? (
                            <span className="text-xs px-2.5 py-1 rounded-lg flex-shrink-0 bg-green-100 dark:bg-green-800/40 text-green-700 dark:text-green-300 font-medium">
                              Active
                            </span>
                          ) : (
                          <button
                            disabled={restoringHash !== null}
                            onClick={() => handleRestore(snap.commitHash)}
                            className={`text-xs px-2.5 py-1 rounded-lg flex-shrink-0 transition-colors ${
                              restoringHash === snap.commitHash
                                ? 'bg-blue-100 dark:bg-blue-900/30 text-blue-500 cursor-wait'
                                : 'bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed'
                            }`}
                          >
                            {restoringHash === snap.commitHash ? 'Restoring...' : 'Restore'}
                          </button>
                          )}
                        </div>
                        {/* Domain breakdown */}
                        {snap.totalNodes >= 0 && Object.keys(snap.counts).length > 0 && (
                          <div className="flex gap-3 mt-1.5 ml-16">
                            {Object.entries(snap.counts)
                              .filter(([, c]) => c.nodes > 0)
                              .map(([domain, c]) => (
                                <span key={domain} className="text-xs text-gray-400 dark:text-gray-500">
                                  {domain}: {c.nodes}n
                                </span>
                              ))}
                          </div>
                        )}
                      </div>
                    ); })}
                  </div>
                )}
              </div>

              {/* Footer */}
              <div className="px-6 py-3 border-t border-gray-200 dark:border-gray-700 flex justify-between items-center flex-shrink-0">
                <span className="text-xs text-gray-400 dark:text-gray-500">
                  Snapshots are git commits that touched KB exports
                </span>
                <button
                  onClick={handleClose}
                  className="px-4 py-1.5 bg-gray-800 text-white text-sm rounded-lg hover:bg-gray-700"
                >
                  Done
                </button>
              </div>
            </>
          )
        )}
      </div>
    </div>
  );
};

const SummaryCard: React.FC<{ label: string; value: string; sub?: string }> = ({ label, value, sub }) => (
  <div className="p-2 bg-gray-50 dark:bg-gray-700 rounded-lg text-center">
    <p className="text-lg font-bold text-gray-800 dark:text-gray-100">{value}</p>
    <p className="text-xs text-gray-500 dark:text-gray-400">{label}</p>
    {sub && <p className="text-xs text-gray-400 dark:text-gray-500">{sub}</p>}
  </div>
);

export default IngestionStats;
