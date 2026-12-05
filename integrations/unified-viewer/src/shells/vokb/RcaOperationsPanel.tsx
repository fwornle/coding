// Ported from OKM viewer/src/components/RcaOperationsPanel.tsx. Markup and behaviour are
// VOKB's; only the wiring changed: OKM calls go through ./okmClient (one client
// per API base instead of VOKB's module singleton).
/**
 * RcaOperationsPanel
 *
 * Collapsible sidebar panel for RCA ingestion operations.
 * Shows available RCA data directories, lets the user trigger ingestion,
 * and displays real-time progress via SSE.
 */

import React, { useState, useEffect, useRef, useCallback } from 'react';
import type { ApiClient } from '@/api/ApiClient';
import { useOkmClient } from './okmState';

interface RcaDir {
  name: string;
  path: string;
  pipeline: string;
  findingCount: number;
  timestamp: string;
}

interface ProgressEvent {
  type: 'start' | 'finding' | 'complete' | 'error' | 'phase';
  pipeline: string;
  current?: number;
  total?: number;
  fileName?: string;
  extracted?: number;
  merged?: number;
  stored?: number;
  totalMerged?: number;
  totalExtracted?: number;
  totalStored?: number;
  errorCount?: number;
  durationMs?: number;
  error?: string;
  skipped?: boolean;
  stage?: 'extract' | 'dedup' | 'store' | 'synthesize' | 'resolve';
  stageStatus?: 'start' | 'done';
  stageDurationMs?: number;
  provider?: string;
  model?: string;
}

type StageState = 'pending' | 'active' | 'done';
interface PipelineStage {
  id: 'extract' | 'dedup' | 'store' | 'synthesize' | 'resolve';
  label: string;
  state: StageState;
  durationMs?: number;
  provider?: string;
  model?: string;
  startedAt?: number;
}

interface RcaOperationsPanelProps {
  apiClient: ApiClient;
  onGraphReload: () => void;
}

// Tier color scheme (matches LlmSettingsControl)
const TIER_COLORS: Record<string, { active: string; done: string; doneDark: string }> = {
  fast:     { active: 'bg-green-500',  done: 'bg-green-100 text-green-700', doneDark: 'dark:bg-green-900/30 dark:text-green-400' },
  standard: { active: 'bg-blue-500',   done: 'bg-blue-100 text-blue-700',   doneDark: 'dark:bg-blue-900/30 dark:text-blue-400' },
  premium:  { active: 'bg-purple-500', done: 'bg-purple-100 text-purple-700', doneDark: 'dark:bg-purple-900/30 dark:text-purple-400' },
};
const DEFAULT_TIER_COLORS = TIER_COLORS['standard'];

// Map pipeline stage IDs to taskTier config keys
const STAGE_TO_TIER_KEY: Record<string, string> = {
  extract: 'entity_extraction',
  dedup: 'deduplication_matching',
  resolve: 'deduplication_matching', // reuses dedup tier
  synthesize: 'description_synthesis',
};

export const RcaOperationsPanel: React.FC<RcaOperationsPanelProps> = ({ apiClient, onGraphReload }) => {
  const okbClient = useOkmClient(apiClient);
  const [expanded, setExpanded] = useState(false);
  const [dirs, setDirs] = useState<RcaDir[]>([]);
  const [loading, setLoading] = useState(false);
  const [isIngesting, setIsIngesting] = useState(false);
  const [progress, setProgress] = useState<ProgressEvent | null>(null);
  const [completedEvent, setCompletedEvent] = useState<ProgressEvent | null>(null);
  const [errors, setErrors] = useState<string[]>([]);
  const [forceReIngest, setForceReIngest] = useState(false);
  const [taskTiers, setTaskTiers] = useState<Record<string, string>>({});
  const [stages, setStages] = useState<PipelineStage[]>([
    { id: 'extract', label: 'Extract', state: 'pending' },
    { id: 'dedup', label: 'Dedup', state: 'pending' },
    { id: 'store', label: 'Store', state: 'pending' },
    { id: 'synthesize', label: 'Synthesize', state: 'pending' },
    { id: 'resolve', label: 'Resolve', state: 'pending' },
  ]);
  const [tick, setTick] = useState(0);
  const eventSourceRef = useRef<EventSource | null>(null);
  const lastEventTimeRef = useRef<number>(0);

  const loadDirs = useCallback(async () => {
    setLoading(true);
    try {
      const result = await okbClient.listRcaDirs();
      setDirs(result.dirs);
    } catch {
      setDirs([]);
    }
    setLoading(false);
  }, []);

  const cleanup = useCallback(() => {
    eventSourceRef.current?.close();
    eventSourceRef.current = null;
    setIsIngesting(false);
  }, []);

  const handleSSEMessage = useCallback((event: MessageEvent) => {
    try {
      // The stream also sends { type: 'connected', isIngesting } (not a ProgressEvent).
      const data = JSON.parse(event.data) as Omit<ProgressEvent, 'type'> & { type: string; isIngesting?: boolean };
      lastEventTimeRef.current = Date.now();

      // Handle the 'connected' event — bootstrap UI state if server says ingestion is active
      if (data.type === 'connected') {
        if (data.isIngesting) {
          setIsIngesting(true);
          setExpanded(true); // Auto-expand so the user sees progress
        }
        return;
      }

      if (data.type === 'phase' && data.stage && data.stageStatus) {
        setStages(prev => prev.map(s => {
          if (s.id === data.stage) {
            return {
              ...s,
              state: data.stageStatus === 'start' ? 'active' as StageState : 'done' as StageState,
              durationMs: data.stageDurationMs,
              provider: data.provider ?? s.provider,
              model: data.model ?? s.model,
              startedAt: data.stageStatus === 'start' ? Date.now() : s.startedAt,
            };
          }
          return s;
        }));
        return;
      }

      setProgress(data as ProgressEvent);

      // When a 'start' event arrives (first real event), ensure panel is visible
      if (data.type === 'start') {
        setIsIngesting(true);
        setExpanded(true);
        setCompletedEvent(null);
        setErrors([]);
        // Fetch task tiers for tier-aware stage colors
        okbClient.getLlmSettings().then(settings => {
          if (settings?.current?.taskTiers) setTaskTiers(settings.current.taskTiers);
        }).catch(() => {});
      }

      // Reset per-finding stages when a new finding starts processing
      // (preserve resolve — it's a global post-pass, not per-finding)
      if (data.type === 'finding') {
        setStages(prev => prev.map(s =>
          s.id === 'resolve' ? s : { ...s, state: 'pending' as StageState, durationMs: undefined, startedAt: undefined }
        ));
      }

      if (data.type === 'error' && (data as ProgressEvent).error) {
        setErrors(prev => [...prev, `${(data as ProgressEvent).fileName}: ${(data as ProgressEvent).error}`]);
      }
      if (data.type === 'complete') {
        setCompletedEvent(data as ProgressEvent);
        setIsIngesting(false);
        eventSourceRef.current?.close();
        eventSourceRef.current = null;
        onGraphReload();
      }
    } catch { /* ignore */ }
  }, [onGraphReload]);

  const handleSSEError = useCallback(() => {
    if (Date.now() - lastEventTimeRef.current > 30_000) {
      cleanup();
    }
  }, [cleanup]);

  // Poll server for in-flight ingestion (catches API-triggered / external ingests)
  useEffect(() => {
    const check = async () => {
      try {
        const status = await okbClient.rcaStatus();
        if (status?.isIngesting && !eventSourceRef.current) {
          setIsIngesting(true);
          setExpanded(true); // Auto-expand panel so progress is visible immediately
          lastEventTimeRef.current = Date.now();
          const es = okbClient.subscribeProgress();
          eventSourceRef.current = es;
          es.onmessage = handleSSEMessage;
          es.onerror = handleSSEError;
        }
      } catch { /* ignore */ }
    };
    check();
    const interval = setInterval(check, 2000); // Check every 2s for faster pickup of external ingests
    return () => clearInterval(interval);
  }, [handleSSEMessage, handleSSEError]);

  // Load RCA directories when panel expands
  useEffect(() => {
    if (expanded) loadDirs();
  }, [expanded]);

  // Cleanup SSE on unmount
  useEffect(() => {
    return () => {
      eventSourceRef.current?.close();
    };
  }, []);

  // Tick every second for elapsed timer on active stages
  useEffect(() => {
    if (!isIngesting) return;
    const interval = setInterval(() => setTick(t => t + 1), 1000);
    return () => clearInterval(interval);
  }, [isIngesting]);

  // Stale ingestion detector: if isIngesting but no SSE event for 120s, reset
  useEffect(() => {
    if (!isIngesting) return;
    const interval = setInterval(() => {
      if (lastEventTimeRef.current > 0 && Date.now() - lastEventTimeRef.current > 120_000) {
        setIsIngesting(false);
        setProgress(null);
        eventSourceRef.current?.close();
        eventSourceRef.current = null;
      }
    }, 10_000);
    return () => clearInterval(interval);
  }, [isIngesting]);

  const startIngestion = useCallback(async (pipeline: 'raas' | 'kpifw' | 'e2e', dir?: string) => {
    if (isIngesting) return;

    setIsIngesting(true);
    setProgress(null);
    setCompletedEvent(null);
    setErrors([]);
    setStages([
      { id: 'extract', label: 'Extract', state: 'pending' },
      { id: 'dedup', label: 'Dedup', state: 'pending' },
      { id: 'store', label: 'Store', state: 'pending' },
      { id: 'synthesize', label: 'Synthesize', state: 'pending' },
      { id: 'resolve', label: 'Resolve', state: 'pending' },
    ]);
    lastEventTimeRef.current = Date.now();

    // Connect SSE before triggering
    const es = okbClient.subscribeProgress();
    eventSourceRef.current = es;
    es.onmessage = handleSSEMessage;
    es.onerror = handleSSEError;

    // Trigger ingestion
    try {
      await okbClient.rcaIngest(pipeline, dir, forceReIngest || undefined);
    } catch (err) {
      cleanup();
      setErrors([`Failed to start: ${(err as Error).message}`]);
    }
  }, [isIngesting, onGraphReload, cleanup, forceReIngest]);

  const progressPct = progress?.current && progress?.total
    ? Math.round((progress.current / progress.total) * 100)
    : 0;

  // Group dirs by pipeline — E2E dirs appear as both raas and kpifw entries with the same name
  const rcaDirs = dirs.filter(d => d.findingCount > 0);
  const dirNames = rcaDirs.map(d => d.name);
  const e2eDirNames = new Set(dirNames.filter((n, i) => dirNames.indexOf(n) !== i));
  const e2eDirs = rcaDirs.filter(d => e2eDirNames.has(d.name) && d.pipeline === 'raas'); // Use raas entry as the representative
  const kpifwDirs = rcaDirs.filter(d => d.pipeline === 'kpifw' && !e2eDirNames.has(d.name));
  const raasDirs = rcaDirs.filter(d => d.pipeline === 'raas' && !e2eDirNames.has(d.name));

  return (
    <div className="bg-white dark:bg-gray-800 rounded-lg shadow p-2">
      <button
        onClick={() => setExpanded(!expanded)}
        className="w-full flex items-center justify-between text-xs font-semibold text-gray-700 dark:text-gray-300"
      >
        <span>RCA Operations</span>
        <span className="flex items-center gap-1">
          {isIngesting && (
            <span className="bg-blue-100 text-blue-700 dark:bg-blue-900 dark:text-blue-300 text-[10px] px-1.5 py-0.5 rounded-full animate-pulse">
              {progress?.current && progress?.total
                ? `${progress.current}/${progress.total}`
                : 'ingesting'}
            </span>
          )}
          <span className="text-gray-400 dark:text-gray-500 text-[10px]">{expanded ? '\u25B2' : '\u25BC'}</span>
        </span>
      </button>

      {/* Progress UI — ALWAYS visible when ingesting, regardless of panel expansion */}
      {isIngesting && (
        <div className="mt-2 space-y-1">
          <div className="w-full bg-gray-200 dark:bg-gray-700 rounded-full h-2 overflow-hidden">
            {progressPct > 0 ? (
              <div
                className="bg-blue-500 h-2 rounded-full transition-all duration-500"
                style={{ width: `${progressPct}%` }}
              />
            ) : (
              <div className="bg-blue-400 h-2 rounded-full animate-pulse" style={{ width: '5%' }} />
            )}
          </div>
          <div className="flex justify-between text-[10px] text-gray-500 dark:text-gray-400">
            <span>
              {!progress ? 'Connecting...' :
               progress.type === 'start' ? `Processing finding 1/${progress.total} (LLM extraction ~30s each)...` :
               progress.type === 'finding' && progress.skipped ? `${progress.current}/${progress.total} — ${progress.fileName} skipped` :
               progress.type === 'finding' && progress.current === progress.total ? `${progress.current}/${progress.total} — done` :
               progress.type === 'finding' ? `${progress.current}/${progress.total} — ${progress.fileName}` :
               progress.type === 'error' ? `Error: ${progress.fileName}` :
               'Processing...'}
            </span>
            <span>{progressPct > 0 ? `${progressPct}%` : ''}</span>
          </div>
          {/* Pipeline stage indicator */}
          <div className="flex items-center gap-0.5 mt-0.5">
            {stages.map((stage, idx) => {
              const elapsed = stage.state === 'active' && stage.startedAt
                ? Math.round((Date.now() - stage.startedAt) / 1000) + tick * 0 // tick forces re-render
                : undefined;
              const hoverParts: string[] = [];
              if (stage.provider) hoverParts.push(`Provider: ${stage.provider}`);
              if (stage.model) hoverParts.push(`Model: ${stage.model}`);
              if (stage.durationMs != null) hoverParts.push(`Duration: ${(stage.durationMs / 1000).toFixed(1)}s`);
              if (elapsed != null) hoverParts.push(`Elapsed: ${elapsed}s`);
              // Tier-aware colors: map stage to taskTier key, look up tier, get colors
              const tierKey = STAGE_TO_TIER_KEY[stage.id];
              const tier = tierKey ? (taskTiers[tierKey] || 'standard') : 'standard';
              const colors = TIER_COLORS[tier] || DEFAULT_TIER_COLORS;
              return (
                <React.Fragment key={stage.id}>
                  {idx > 0 && <span className="text-[8px] text-gray-400 dark:text-gray-500">{'\u2192'}</span>}
                  <span
                    className={`text-[9px] px-1 py-0.5 rounded font-medium transition-all duration-300 ${
                      stage.state === 'active'
                        ? `${colors.active} text-white animate-pulse`
                        : stage.state === 'done'
                        ? `${colors.done} ${colors.doneDark}`
                        : 'bg-gray-100 text-gray-400 dark:bg-gray-700 dark:text-gray-500'
                    }`}
                    title={hoverParts.length > 0 ? hoverParts.join('\n') : undefined}
                  >
                    {stage.label}
                    {stage.state === 'active' && elapsed != null && (
                      <span className="ml-0.5 tabular-nums">{elapsed}s</span>
                    )}
                    {stage.state === 'done' && stage.durationMs != null && (
                      <span className="ml-0.5 opacity-70">{(stage.durationMs / 1000).toFixed(0)}s</span>
                    )}
                  </span>
                </React.Fragment>
              );
            })}
          </div>

          {progress?.totalExtracted !== undefined && (
            <div className="text-[10px] text-gray-500 dark:text-gray-400">
              {progress.totalExtracted} extracted, {progress.totalStored ?? 0} stored
            </div>
          )}
          <button
            onClick={cleanup}
            className="text-[10px] text-red-500 hover:text-red-700 dark:text-red-400"
          >
            Cancel
          </button>
        </div>
      )}

      {/* Completion summary — also always visible */}
      {completedEvent && !isIngesting && (
        <div className="mt-2 bg-green-50 dark:bg-green-900/20 border border-green-200 dark:border-green-800 rounded p-1.5 text-[10px]">
          <span className="font-semibold text-green-700 dark:text-green-400">Done: </span>
          <span className="text-green-600 dark:text-green-300">
            {completedEvent.totalExtracted} extracted, {completedEvent.totalStored} stored
            {completedEvent.totalMerged ? `, ${completedEvent.totalMerged} merged` : ''}
            {completedEvent.errorCount ? `, ${completedEvent.errorCount} errors` : ''}
            {completedEvent.durationMs ? ` (${Math.round(completedEvent.durationMs / 1000)}s)` : ''}
          </span>
        </div>
      )}

      {/* Error list — also always visible */}
      {errors.length > 0 && (
        <div className="mt-2 bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 rounded p-1.5 text-[10px] max-h-20 overflow-y-auto">
          {errors.map((e, i) => (
            <div key={i} className="text-red-600 dark:text-red-400">{e}</div>
          ))}
        </div>
      )}

      {expanded && (
        <div className="mt-2 space-y-2">

          {/* Loading indicator */}
          {loading && <div className="text-[10px] text-gray-400">Loading directories...</div>}

          {/* Force re-ingest toggle */}
          <label className="flex items-center gap-1.5 cursor-pointer">
            <input
              type="checkbox"
              checked={forceReIngest}
              onChange={(e) => setForceReIngest(e.target.checked)}
              className="w-3 h-3 rounded border-gray-300 dark:border-gray-600"
            />
            <span className="text-[10px] text-gray-600 dark:text-gray-400">Force re-ingest</span>
            {forceReIngest && (
              <span className="text-[10px] text-amber-500 dark:text-amber-400">(re-runs full pipeline)</span>
            )}
          </label>

          {/* KPI-FW section */}
          {kpifwDirs.length > 0 && (
            <div>
              <div className="text-[10px] font-semibold text-gray-600 dark:text-gray-400 mb-1">KPI-FW</div>
              {kpifwDirs.map(dir => (
                <div key={dir.name} className="flex items-center justify-between gap-1 mb-1">
                  <div className="text-[10px] text-gray-600 dark:text-gray-400 truncate flex-1" title={dir.name}>
                    {dir.timestamp.split('T')[0]} ({dir.findingCount} findings)
                  </div>
                  <button
                    onClick={() => startIngestion('kpifw', dir.path)}
                    disabled={isIngesting}
                    className="text-[10px] px-1.5 py-0.5 bg-blue-500 text-white rounded hover:bg-blue-600 disabled:opacity-50 disabled:cursor-not-allowed whitespace-nowrap"
                  >
                    Ingest
                  </button>
                </div>
              ))}
            </div>
          )}

          {/* RaaS section */}
          {raasDirs.length > 0 && (
            <div>
              <div className="text-[10px] font-semibold text-gray-600 dark:text-gray-400 mb-1">RaaS</div>
              {raasDirs.map(dir => (
                <div key={dir.name} className="flex items-center justify-between gap-1 mb-1">
                  <div className="text-[10px] text-gray-600 dark:text-gray-400 truncate flex-1" title={dir.name}>
                    {dir.timestamp.split('T')[0]} ({dir.findingCount} findings)
                  </div>
                  <button
                    onClick={() => startIngestion('raas', dir.path)}
                    disabled={isIngesting}
                    className="text-[10px] px-1.5 py-0.5 bg-blue-500 text-white rounded hover:bg-blue-600 disabled:opacity-50 disabled:cursor-not-allowed whitespace-nowrap"
                  >
                    Ingest
                  </button>
                </div>
              ))}
            </div>
          )}

          {/* E2E RCA section — directories containing both RaaS and KPI-FW findings */}
          {e2eDirs.length > 0 && (
            <div>
              <div className="text-[10px] font-semibold text-gray-600 dark:text-gray-400 mb-1">E2E RCA</div>
              {e2eDirs.map(dir => {
                const kpifwEntry = rcaDirs.find(d => d.name === dir.name && d.pipeline === 'kpifw');
                const raasCount = dir.findingCount;
                const kpifwCount = kpifwEntry?.findingCount ?? 0;
                return (
                  <div key={dir.name} className="mb-1.5">
                    <div className="text-[10px] text-gray-600 dark:text-gray-400 truncate mb-0.5" title={dir.name}>
                      {dir.timestamp.split('T')[0]} ({raasCount + kpifwCount} findings: {raasCount} RaaS + {kpifwCount} KPI-FW)
                    </div>
                    <div className="flex gap-1">
                      <button
                        onClick={() => startIngestion('e2e', dir.path)}
                        disabled={isIngesting}
                        className="text-[10px] px-1.5 py-0.5 bg-purple-500 text-white rounded hover:bg-purple-600 disabled:opacity-50 disabled:cursor-not-allowed whitespace-nowrap"
                        title="Ingest all findings (RaaS + KPI-FW)"
                      >
                        Ingest All
                      </button>
                      <button
                        onClick={() => startIngestion('raas', dir.path)}
                        disabled={isIngesting}
                        className="text-[10px] px-1.5 py-0.5 bg-blue-500 text-white rounded hover:bg-blue-600 disabled:opacity-50 disabled:cursor-not-allowed whitespace-nowrap"
                        title="Ingest RaaS findings only"
                      >
                        RaaS
                      </button>
                      <button
                        onClick={() => startIngestion('kpifw', dir.path)}
                        disabled={isIngesting}
                        className="text-[10px] px-1.5 py-0.5 bg-blue-500 text-white rounded hover:bg-blue-600 disabled:opacity-50 disabled:cursor-not-allowed whitespace-nowrap"
                        title="Ingest KPI-FW findings only"
                      >
                        KPI-FW
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {/* Quick actions */}
          <div className="border-t border-gray-200 dark:border-gray-700 pt-1.5 space-y-1">
            <div className="text-[10px] font-semibold text-gray-600 dark:text-gray-400">Quick Ingest (latest)</div>
            <div className="flex gap-1">
              <button
                onClick={() => startIngestion('kpifw')}
                disabled={isIngesting || kpifwDirs.length === 0}
                className="flex-1 text-[10px] px-2 py-1 bg-indigo-500 text-white rounded hover:bg-indigo-600 disabled:opacity-50 disabled:cursor-not-allowed"
                title="Ingest latest KPI-FW RCA findings"
              >
                KPI-FW
              </button>
              <button
                onClick={() => startIngestion('raas')}
                disabled={isIngesting || raasDirs.length === 0}
                className="flex-1 text-[10px] px-2 py-1 bg-indigo-500 text-white rounded hover:bg-indigo-600 disabled:opacity-50 disabled:cursor-not-allowed"
                title="Ingest latest RaaS RCA findings"
              >
                RaaS
              </button>
              {e2eDirs.length > 0 && (
                <button
                  onClick={() => startIngestion('e2e', e2eDirs[0]?.path)}
                  disabled={isIngesting}
                  className="flex-1 text-[10px] px-2 py-1 bg-purple-500 text-white rounded hover:bg-purple-600 disabled:opacity-50 disabled:cursor-not-allowed"
                  title="Ingest latest E2E RCA findings (RaaS + KPI-FW)"
                >
                  E2E
                </button>
              )}
            </div>
          </div>

          {/* Empty state */}
          {!loading && rcaDirs.length === 0 && (
            <div className="text-[10px] text-gray-400 dark:text-gray-500 italic">
              No RCA data found. Run an RCA analysis first.
            </div>
          )}

          {/* Refresh button */}
          <button
            onClick={loadDirs}
            disabled={loading}
            className="w-full text-[10px] px-2 py-0.5 border border-gray-300 dark:border-gray-600 rounded text-gray-500 dark:text-gray-400 hover:bg-gray-50 dark:hover:bg-gray-700"
          >
            Refresh
          </button>
        </div>
      )}
    </div>
  );
};
