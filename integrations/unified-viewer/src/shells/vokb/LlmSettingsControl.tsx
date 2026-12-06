// Ported from OKM viewer/src/components/LlmSettingsControl.tsx. Markup and behaviour are
// VOKB's; only the wiring changed: OKM calls go through ./okmClient (one client
// per API base instead of VOKB's module singleton), and logs use the
// unified Logger categories (MODAL → PANELS).
/**
 * LlmSettingsControl — Tabbed modal for LLM ingestion configuration.
 * Tab 1: Providers & Quality (priority, per-provider models, quality level)
 * Tab 2: Pipeline Steps (map ingestion steps to quality tiers with flow diagram)
 * Pure Tailwind — no shadcn/ui dependency.
 */

import React, { useState, useEffect, useCallback } from 'react';
import type { ApiClient } from '@/api/ApiClient';
import { Logger } from '@/lib/logging';
import { useOkmClient } from './okmState';

const LogCategories = Logger.Categories;

interface LlmSettingsControlProps {
  apiClient: ApiClient;
  isOpen: boolean;
  onClose: () => void;
}

interface PipelineStep {
  id: string;
  label: string;
  description: string;
  phase: string;
}

const PROVIDER_INFO: Record<string, { label: string; description: string; color: string; icon: string }> = {
  copilot: { label: 'Copilot', description: 'Corporate subscription', color: '#0969da', icon: 'C' },
  'claude-code': { label: 'Claude Code', description: 'Private subscription', color: '#d97706', icon: 'A' },
  groq: { label: 'Groq', description: 'Fast public API', color: '#f97316', icon: 'G' },
  openai: { label: 'OpenAI', description: 'Public API', color: '#10a37f', icon: 'O' },
  anthropic: { label: 'Anthropic', description: 'Public API', color: '#b45309', icon: 'A' },
  gemini: { label: 'Gemini', description: 'Google API', color: '#4285f4', icon: 'G' },
  'github-models': { label: 'GitHub Models', description: 'GitHub API', color: '#333', icon: 'H' },
};

const QUALITY_INFO: Record<string, { label: string; description: string; color: string }> = {
  fast: { label: 'Fast', description: 'Minimal detail, fastest models', color: '#22c55e' },
  standard: { label: 'Standard', description: 'Balanced detail and speed', color: '#3b82f6' },
  thorough: { label: 'Thorough', description: 'Maximum detail, best models', color: '#a855f7' },
};

const TIER_COLORS: Record<string, string> = {
  fast: '#22c55e',
  standard: '#3b82f6',
  premium: '#a855f7',
};

export const LlmSettingsControl: React.FC<LlmSettingsControlProps> = ({ apiClient, isOpen, onClose }) => {
  const okbClient = useOkmClient(apiClient);
  const [activeTab, setActiveTab] = useState<'providers' | 'pipeline'>('providers');
  const [quality, setQuality] = useState<string>('standard');
  const [providerPriority, setProviderPriority] = useState<string[]>([]);
  const [models, setModels] = useState<{ fast: string; standard: string; premium: string }>({
    fast: 'claude-haiku-4.5', standard: 'claude-sonnet-4.6', premium: 'claude-opus-4.6',
  });
  const [providerModels, setProviderModels] = useState<Record<string, Record<string, string>>>({});
  const [taskTiers, setTaskTiers] = useState<Record<string, string>>({});
  const [pipelineSteps, setPipelineSteps] = useState<PipelineStep[]>([]);
  const [availableProviders, setAvailableProviders] = useState<string[]>([]);
  const [modelOptions, setModelOptions] = useState<Record<string, Record<string, string>>>({});
  const [selectedProvider, setSelectedProvider] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onClose(); } };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, onClose]);

  useEffect(() => {
    if (isOpen) {
      Logger.info(LogCategories.PANELS, 'LlmSettingsControl modal opened');
      setLoading(true);
      setError(null);
      okbClient.getLlmSettings()
        .then((data: any) => {
          setQuality(data.current.quality);
          setProviderPriority(data.current.providerPriority);
          setModels(data.current.models);
          setAvailableProviders(data.availableProviders);
          if (data.modelOptions) setModelOptions(data.modelOptions);
          if (data.current.providerModels) setProviderModels(data.current.providerModels);
          if (data.current.taskTiers) setTaskTiers(data.current.taskTiers);
          if (data.pipelineSteps) setPipelineSteps(data.pipelineSteps);
          // Auto-select first provider
          if (data.current.providerPriority?.length > 0) {
            setSelectedProvider(data.current.providerPriority[0]);
          }
        })
        .catch((err: any) => {
          setError(err.message);
          Logger.error(LogCategories.API, 'Failed to load LLM settings', err);
        })
        .finally(() => setLoading(false));
    }
  }, [isOpen]);

  const handleSave = useCallback(async () => {
    setSaving(true);
    setError(null);
    try {
      const updated = await okbClient.updateLlmSettings({
        quality, providerPriority, models,
        providerModels: providerModels as any,
        taskTiers: taskTiers as any,
      });
      setQuality(updated.quality);
      setProviderPriority(updated.providerPriority);
      setModels(updated.models);
      Logger.info(LogCategories.PANELS, 'LLM settings saved', updated);
      onClose();
    } catch (err: any) {
      setError(err.message);
      Logger.error(LogCategories.API, 'Failed to save LLM settings', err);
    } finally {
      setSaving(false);
    }
  }, [quality, providerPriority, models, providerModels, taskTiers]);

  const moveProvider = useCallback((index: number, direction: -1 | 1) => {
    setProviderPriority((prev) => {
      const next = [...prev];
      const t = index + direction;
      if (t < 0 || t >= next.length) return prev;
      [next[index], next[t]] = [next[t], next[index]];
      return next;
    });
  }, []);

  const toggleProvider = useCallback((provider: string) => {
    setProviderPriority((prev) => {
      if (prev.includes(provider)) {
        if (prev.length <= 1) return prev;
        return prev.filter((p) => p !== provider);
      }
      return [...prev, provider];
    });
  }, []);

  const updateProviderModel = useCallback((provider: string, tier: string, model: string) => {
    setProviderModels((prev) => ({
      ...prev,
      [provider]: { ...(prev[provider] || {}), [tier]: model },
    }));
  }, []);

  const handleClose = () => {
    Logger.info(LogCategories.PANELS, 'LlmSettingsControl modal closed');
    onClose();
  };

  if (!isOpen) return null;

  const allProviders = Object.keys(PROVIDER_INFO);

  // Get model names for a specific provider (from modelOptions config)
  const getProviderModelNames = (provider: string): string[] => {
    const fromConfig = modelOptions[provider] || {};
    const fromOverrides = providerModels[provider] || {};
    const names = new Set<string>();
    for (const m of Object.values(fromConfig)) names.add(m);
    for (const m of Object.values(fromOverrides)) names.add(m);
    return Array.from(names).sort();
  };

  // Get effective model for a provider+tier
  const getEffectiveModel = (provider: string, tier: string): string => {
    return providerModels[provider]?.[tier] || modelOptions[provider]?.[tier] || '';
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40" onClick={handleClose}>
      <div
        className="bg-white dark:bg-gray-800 rounded-xl shadow-2xl w-full max-w-4xl max-h-[85vh] overflow-hidden flex flex-col"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="px-6 py-4 border-b border-gray-200 dark:border-gray-700 flex-shrink-0">
          <div className="flex items-center justify-between">
            <div>
              <h2 className="text-lg font-semibold flex items-center gap-2">
                <span className="text-gray-500 dark:text-gray-400">LLM</span> Ingestion Settings
              </h2>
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
              onClick={() => setActiveTab('providers')}
              className={`px-3 py-1.5 text-xs font-medium rounded-t-lg transition-colors ${
                activeTab === 'providers'
                  ? 'bg-gray-100 dark:bg-gray-700 text-gray-800 dark:text-gray-200 border border-b-0 border-gray-200 dark:border-gray-600'
                  : 'text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-300'
              }`}
            >
              Providers & Quality
            </button>
            <button
              onClick={() => setActiveTab('pipeline')}
              className={`px-3 py-1.5 text-xs font-medium rounded-t-lg transition-colors ${
                activeTab === 'pipeline'
                  ? 'bg-gray-100 dark:bg-gray-700 text-gray-800 dark:text-gray-200 border border-b-0 border-gray-200 dark:border-gray-600'
                  : 'text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-300'
              }`}
            >
              Pipeline Steps
            </button>
          </div>
        </div>

        {loading ? (
          <div className="p-6 flex items-center justify-center flex-1">
            <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-blue-600" />
          </div>
        ) : (
          <>
            <div className="flex-1 overflow-y-auto min-h-0">
              {activeTab === 'providers' ? (
                /* ═══ TAB 1: Providers & Quality ═══ */
                <div className="grid grid-cols-2 gap-6 p-6">
                  {/* Left: Quality + Provider Models */}
                  <div className="space-y-4">
                    <div>
                      <h3 className="text-sm font-semibold text-gray-700 dark:text-gray-300 mb-2">Quality Level</h3>
                      <div className="space-y-1.5">
                        {Object.entries(QUALITY_INFO).map(([key, info]) => (
                          <label
                            key={key}
                            className={`flex items-center gap-3 p-2 rounded-lg cursor-pointer transition-all border-l-4 ${
                              quality === key ? 'bg-gray-50 dark:bg-gray-700' : 'hover:bg-gray-50/50 dark:hover:bg-gray-700/50'
                            }`}
                            style={{ borderLeftColor: quality === key ? info.color : 'transparent' }}
                          >
                            <input type="radio" name="quality" checked={quality === key} onChange={() => setQuality(key)} className="w-4 h-4" />
                            <div>
                              <span className="text-sm font-medium" style={{ color: quality === key ? info.color : undefined }}>{info.label}</span>
                              <p className="text-xs text-gray-400 dark:text-gray-500">{info.description}</p>
                            </div>
                          </label>
                        ))}
                      </div>
                    </div>

                    {/* Per-provider model config */}
                    <div>
                      <h3 className="text-sm font-semibold text-gray-700 dark:text-gray-300 mb-2">Models by Provider</h3>
                      <p className="text-xs text-gray-400 dark:text-gray-500 mb-2">Click a provider to edit its model assignments.</p>
                      <div className="flex flex-wrap gap-1 mb-3">
                        {providerPriority.map((p) => {
                          const info = PROVIDER_INFO[p] || { label: p, color: '#666', icon: '?' };
                          return (
                            <button
                              key={p}
                              onClick={() => setSelectedProvider(selectedProvider === p ? null : p)}
                              className={`text-xs px-2 py-1 rounded-full border transition-all ${
                                selectedProvider === p
                                  ? 'border-blue-400 dark:border-blue-500 bg-blue-50 dark:bg-blue-900/30 text-blue-700 dark:text-blue-300'
                                  : 'border-gray-300 dark:border-gray-600 text-gray-600 dark:text-gray-400 hover:bg-gray-50 dark:hover:bg-gray-700'
                              }`}
                            >
                              <span className="inline-block w-3 h-3 rounded-sm mr-1 align-middle" style={{ backgroundColor: info.color }} />
                              {info.label}
                            </button>
                          );
                        })}
                      </div>

                      {selectedProvider && (
                        <div className="p-3 bg-gray-50 dark:bg-gray-700/50 rounded-lg border border-gray-200 dark:border-gray-600">
                          <div className="flex items-center gap-2 mb-2">
                            <div
                              className="w-5 h-5 rounded flex items-center justify-center text-white text-[10px] font-bold"
                              style={{ backgroundColor: PROVIDER_INFO[selectedProvider]?.color || '#666' }}
                            >
                              {PROVIDER_INFO[selectedProvider]?.icon || '?'}
                            </div>
                            <span className="text-sm font-medium text-gray-700 dark:text-gray-300">
                              {PROVIDER_INFO[selectedProvider]?.label || selectedProvider}
                            </span>
                          </div>
                          <div className="space-y-1.5">
                            {(['fast', 'standard', 'premium'] as const).map((tier) => {
                              const currentModel = getEffectiveModel(selectedProvider, tier);
                              const availableModels = getProviderModelNames(selectedProvider);
                              return (
                                <div key={tier} className="flex items-center gap-2">
                                  <span
                                    className="text-xs font-medium w-16 capitalize"
                                    style={{ color: TIER_COLORS[tier] }}
                                  >
                                    {tier}
                                  </span>
                                  <select
                                    value={currentModel}
                                    onChange={(e) => updateProviderModel(selectedProvider, tier, e.target.value)}
                                    className="flex-1 text-xs px-2 py-1 border border-gray-300 dark:border-gray-600 rounded bg-white dark:bg-gray-700 text-gray-800 dark:text-gray-200"
                                  >
                                    {availableModels.map((m) => (
                                      <option key={m} value={m}>{m}</option>
                                    ))}
                                  </select>
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      )}
                    </div>
                  </div>

                  {/* Right: Provider Priority */}
                  <div>
                    <h3 className="text-sm font-semibold text-gray-700 dark:text-gray-300 mb-2">Provider Priority</h3>
                    <p className="text-xs text-gray-400 dark:text-gray-500 mb-2">First available provider is used.</p>
                    <div className="space-y-1">
                      {providerPriority.map((provider, index) => {
                        const info = PROVIDER_INFO[provider] || { label: provider, description: '', color: '#666', icon: '?' };
                        return (
                          <div key={provider} className="flex items-center gap-2 p-2 bg-gray-50 dark:bg-gray-700 rounded-lg group">
                            <div className="flex flex-col gap-0.5">
                              <button onClick={() => moveProvider(index, -1)} disabled={index === 0}
                                className="text-gray-400 hover:text-gray-600 dark:hover:text-gray-300 disabled:opacity-30 text-xs leading-none">&uarr;</button>
                              <button onClick={() => moveProvider(index, 1)} disabled={index === providerPriority.length - 1}
                                className="text-gray-400 hover:text-gray-600 dark:hover:text-gray-300 disabled:opacity-30 text-xs leading-none">&darr;</button>
                            </div>
                            <div className="w-6 h-6 rounded flex items-center justify-center text-white text-xs font-bold flex-shrink-0"
                              style={{ backgroundColor: info.color }}>{info.icon}</div>
                            <div className="flex-1 min-w-0">
                              <span className="text-sm font-medium text-gray-800 dark:text-gray-200">{info.label}</span>
                              <span className="text-xs text-gray-400 dark:text-gray-500 ml-1">#{index + 1}</span>
                              <p className="text-xs text-gray-400 dark:text-gray-500 truncate">{info.description}</p>
                            </div>
                            <button onClick={() => toggleProvider(provider)}
                              className="text-xs px-2 py-0.5 border border-red-300 dark:border-red-700 text-red-500 rounded hover:bg-red-50 dark:hover:bg-red-900/30 opacity-0 group-hover:opacity-100 transition-opacity">
                              Remove</button>
                          </div>
                        );
                      })}
                    </div>
                    {allProviders.filter((p) => !providerPriority.includes(p)).length > 0 && (
                      <div className="mt-2 border-t border-gray-200 dark:border-gray-600 pt-2">
                        <p className="text-xs text-gray-400 dark:text-gray-500 mb-1">Add provider:</p>
                        <div className="flex flex-wrap gap-1">
                          {allProviders.filter((p) => !providerPriority.includes(p)).map((provider) => (
                            <button key={provider} onClick={() => toggleProvider(provider)}
                              className="text-xs px-2 py-1 border border-gray-300 dark:border-gray-600 rounded hover:bg-gray-100 dark:hover:bg-gray-700 text-gray-600 dark:text-gray-400">
                              + {PROVIDER_INFO[provider]?.label || provider}
                            </button>
                          ))}
                        </div>
                      </div>
                    )}
                    {availableProviders.length > 0 && (
                      <div className="mt-3 p-2 bg-blue-50 dark:bg-blue-900/30 rounded-lg border border-blue-200 dark:border-blue-700">
                        <p className="text-xs text-blue-700 dark:text-blue-300"><strong>Available:</strong> {availableProviders.join(', ')}</p>
                      </div>
                    )}
                  </div>
                </div>
              ) : (
                /* ═══ TAB 2: Pipeline Steps ═══ */
                <div className="p-6">
                  <p className="text-xs text-gray-500 dark:text-gray-400 mb-4">
                    Map each ingestion pipeline step to a quality tier. Higher tiers use more capable (and slower) models.
                  </p>

                  {/* Flow diagram */}
                  {/* w-max + mx-auto centres it without clipping: justify-center on an
                      overflowing row pushes both ends past the dialog's edges. */}
                  <div className="overflow-x-auto mb-6">
                    <div className="flex items-center gap-0 w-max mx-auto">
                      {/* Input */}
                      <div className="flex flex-col items-center">
                        <div className="w-16 h-10 rounded-lg bg-gray-100 dark:bg-gray-700 border-2 border-gray-300 dark:border-gray-600 flex items-center justify-center">
                          <span className="text-[10px] font-medium text-gray-600 dark:text-gray-400">Text</span>
                        </div>
                        <span className="text-[9px] text-gray-400 mt-0.5">Input</span>
                      </div>

                      {/* Arrow */}
                      <svg className="w-6 h-4 text-gray-400 dark:text-gray-500 flex-shrink-0" viewBox="0 0 24 16">
                        <path d="M0 8 H18 L14 4 M18 8 L14 12" fill="none" stroke="currentColor" strokeWidth="1.5" />
                      </svg>

                      {/* Extract step */}
                      <div className="flex flex-col items-center">
                        <div
                          className="w-28 h-14 rounded-lg border-2 flex flex-col items-center justify-center cursor-pointer transition-all hover:shadow-md"
                          style={{
                            borderColor: TIER_COLORS[taskTiers['entity_extraction'] || 'fast'],
                            backgroundColor: `${TIER_COLORS[taskTiers['entity_extraction'] || 'fast']}15`,
                          }}
                        >
                          <span className="text-[11px] font-bold text-gray-700 dark:text-gray-200">Extract</span>
                          <span className="text-[9px] text-gray-500 dark:text-gray-400">Entities + Relations</span>
                          <span
                            className="text-[9px] font-medium mt-0.5 px-1 rounded-full"
                            style={{ color: TIER_COLORS[taskTiers['entity_extraction'] || 'fast'] }}
                          >
                            {taskTiers['entity_extraction'] || 'fast'}
                          </span>
                        </div>
                        <select
                          value={taskTiers['entity_extraction'] || 'fast'}
                          onChange={(e) => setTaskTiers((prev) => ({ ...prev, entity_extraction: e.target.value }))}
                          className="mt-1 text-[10px] px-1 py-0.5 border border-gray-300 dark:border-gray-600 rounded bg-white dark:bg-gray-700 text-gray-700 dark:text-gray-300"
                        >
                          <option value="fast">fast</option>
                          <option value="standard">standard</option>
                          <option value="premium">premium</option>
                        </select>
                      </div>

                      {/* Arrow */}
                      <svg className="w-6 h-4 text-gray-400 dark:text-gray-500 flex-shrink-0" viewBox="0 0 24 16">
                        <path d="M0 8 H18 L14 4 M18 8 L14 12" fill="none" stroke="currentColor" strokeWidth="1.5" />
                      </svg>

                      {/* Dedup step */}
                      <div className="flex flex-col items-center">
                        <div
                          className="w-28 h-14 rounded-lg border-2 flex flex-col items-center justify-center cursor-pointer transition-all hover:shadow-md"
                          style={{
                            borderColor: TIER_COLORS[taskTiers['deduplication_matching'] || 'fast'],
                            backgroundColor: `${TIER_COLORS[taskTiers['deduplication_matching'] || 'fast']}15`,
                          }}
                        >
                          <span className="text-[11px] font-bold text-gray-700 dark:text-gray-200">Dedup</span>
                          <span className="text-[9px] text-gray-500 dark:text-gray-400">Semantic matching</span>
                          <span
                            className="text-[9px] font-medium mt-0.5 px-1 rounded-full"
                            style={{ color: TIER_COLORS[taskTiers['deduplication_matching'] || 'fast'] }}
                          >
                            {taskTiers['deduplication_matching'] || 'fast'}
                          </span>
                        </div>
                        <select
                          value={taskTiers['deduplication_matching'] || 'fast'}
                          onChange={(e) => setTaskTiers((prev) => ({ ...prev, deduplication_matching: e.target.value }))}
                          className="mt-1 text-[10px] px-1 py-0.5 border border-gray-300 dark:border-gray-600 rounded bg-white dark:bg-gray-700 text-gray-700 dark:text-gray-300"
                        >
                          <option value="fast">fast</option>
                          <option value="standard">standard</option>
                          <option value="premium">premium</option>
                        </select>
                      </div>

                      {/* Arrow */}
                      <svg className="w-6 h-4 text-gray-400 dark:text-gray-500 flex-shrink-0" viewBox="0 0 24 16">
                        <path d="M0 8 H18 L14 4 M18 8 L14 12" fill="none" stroke="currentColor" strokeWidth="1.5" />
                      </svg>

                      {/* Store (no LLM) */}
                      <div className="flex flex-col items-center">
                        <div className="w-16 h-10 rounded-lg bg-gray-100 dark:bg-gray-700 border-2 border-gray-300 dark:border-gray-500 border-dashed flex items-center justify-center">
                          <span className="text-[10px] font-medium text-gray-500 dark:text-gray-400">Store</span>
                        </div>
                        <span className="text-[9px] text-gray-400 mt-0.5">No LLM</span>
                      </div>

                      {/* Arrow */}
                      <svg className="w-6 h-4 text-gray-400 dark:text-gray-500 flex-shrink-0" viewBox="0 0 24 16">
                        <path d="M0 8 H18 L14 4 M18 8 L14 12" fill="none" stroke="currentColor" strokeWidth="1.5" />
                      </svg>

                      {/* Synthesize step (after Store — rewrites multi-segment descriptions into clean summaries) */}
                      <div className="flex flex-col items-center">
                        <div
                          className="w-28 h-14 rounded-lg border-2 flex flex-col items-center justify-center cursor-pointer transition-all hover:shadow-md"
                          style={{
                            borderColor: TIER_COLORS[taskTiers['description_synthesis'] || 'fast'],
                            backgroundColor: `${TIER_COLORS[taskTiers['description_synthesis'] || 'fast']}15`,
                          }}
                        >
                          <span className="text-[11px] font-bold text-gray-700 dark:text-gray-200">Synthesize</span>
                          <span className="text-[9px] text-gray-500 dark:text-gray-400">Desc. rewrite</span>
                          <span
                            className="text-[9px] font-medium mt-0.5 px-1 rounded-full"
                            style={{ color: TIER_COLORS[taskTiers['description_synthesis'] || 'fast'] }}
                          >
                            {taskTiers['description_synthesis'] || 'fast'}
                          </span>
                        </div>
                        <select
                          value={taskTiers['description_synthesis'] || 'fast'}
                          onChange={(e) => setTaskTiers((prev) => ({ ...prev, description_synthesis: e.target.value }))}
                          className="mt-1 text-[10px] px-1 py-0.5 border border-gray-300 dark:border-gray-600 rounded bg-white dark:bg-gray-700 text-gray-700 dark:text-gray-300"
                        >
                          <option value="fast">fast</option>
                          <option value="standard">standard</option>
                          <option value="premium">premium</option>
                        </select>
                      </div>

                      {/* Arrow */}
                      <svg className="w-6 h-4 text-gray-400 dark:text-gray-500 flex-shrink-0" viewBox="0 0 24 16">
                        <path d="M0 8 H18 L14 4 M18 8 L14 12" fill="none" stroke="currentColor" strokeWidth="1.5" />
                      </svg>

                      {/* Resolve step (final pass — merges near-duplicate entities across the graph) */}
                      <div className="flex flex-col items-center">
                        <div
                          className="w-28 h-14 rounded-lg border-2 flex flex-col items-center justify-center cursor-pointer transition-all hover:shadow-md"
                          style={{
                            borderColor: TIER_COLORS[taskTiers['deduplication_matching'] || 'fast'],
                            backgroundColor: `${TIER_COLORS[taskTiers['deduplication_matching'] || 'fast']}15`,
                          }}
                        >
                          <span className="text-[11px] font-bold text-gray-700 dark:text-gray-200">Resolve</span>
                          <span className="text-[9px] text-gray-500 dark:text-gray-400">Entity resolution</span>
                          <span
                            className="text-[9px] font-medium mt-0.5 px-1 rounded-full"
                            style={{ color: TIER_COLORS[taskTiers['deduplication_matching'] || 'fast'] }}
                          >
                            {taskTiers['deduplication_matching'] || 'fast'}
                          </span>
                        </div>
                        <span className="text-[9px] text-gray-400 mt-0.5">Uses Dedup tier</span>
                      </div>

                      {/* Arrow */}
                      <svg className="w-6 h-4 text-gray-400 dark:text-gray-500 flex-shrink-0" viewBox="0 0 24 16">
                        <path d="M0 8 H18 L14 4 M18 8 L14 12" fill="none" stroke="currentColor" strokeWidth="1.5" />
                      </svg>

                      {/* Output */}
                      <div className="flex flex-col items-center">
                        <div className="w-16 h-10 rounded-lg bg-gray-100 dark:bg-gray-700 border-2 border-gray-300 dark:border-gray-600 flex items-center justify-center">
                          <span className="text-[10px] font-medium text-gray-600 dark:text-gray-400">Graph</span>
                        </div>
                        <span className="text-[9px] text-gray-400 mt-0.5">Output</span>
                      </div>
                    </div>
                  </div>

                  {/* Tier legend */}
                  <div className="flex justify-center gap-4 mb-4">
                    {Object.entries(TIER_COLORS).map(([tier, color]) => (
                      <div key={tier} className="flex items-center gap-1.5">
                        <div className="w-3 h-3 rounded-sm" style={{ backgroundColor: color }} />
                        <span className="text-xs text-gray-600 dark:text-gray-400 capitalize">{tier}</span>
                      </div>
                    ))}
                  </div>

                  {/* Detail cards for each LLM step */}
                  <div className="space-y-3">
                    {(pipelineSteps.length > 0 ? pipelineSteps : [
                      { id: 'entity_extraction', label: 'Entity Extraction', description: 'Extract entities from text using ontology-guided LLM', phase: 'extract' },
                      { id: 'deduplication_matching', label: 'Deduplication Matching', description: 'Semantic matching of new vs existing entities', phase: 'dedup' },
                      { id: 'description_synthesis', label: 'Description Synthesis', description: 'Rewrite redundant multi-segment descriptions into clean summaries', phase: 'synthesize' },
                      { id: 'entity_resolution', label: 'Entity Resolution', description: 'Post-hoc semantic deduplication — merges near-duplicate entities across the graph (reuses Dedup tier)', phase: 'resolve' },
                    ]).map((step) => {
                      // Entity resolution reuses the deduplication_matching tier
                      const tierKey = step.id === 'entity_resolution' ? 'deduplication_matching' : step.id;
                      const tier = taskTiers[tierKey] || 'fast';
                      const tierColor = TIER_COLORS[tier] || '#666';
                      const isLinkedTier = step.id === 'entity_resolution';
                      return (
                        <div
                          key={step.id}
                          className="p-3 rounded-lg border-l-4 bg-gray-50 dark:bg-gray-700/50"
                          style={{ borderLeftColor: tierColor }}
                        >
                          <div className="flex items-center justify-between">
                            <div>
                              <h4 className="text-sm font-medium text-gray-800 dark:text-gray-200">{step.label}</h4>
                              <p className="text-xs text-gray-500 dark:text-gray-400">{step.description}</p>
                            </div>
                            {isLinkedTier ? (
                              <span
                                className="text-xs px-2 py-1 border border-gray-300 dark:border-gray-600 rounded bg-gray-100 dark:bg-gray-600 font-medium"
                                style={{ color: tierColor }}
                                title="Controlled by the Deduplication Matching tier above"
                              >
                                {tier} (linked)
                              </span>
                            ) : (
                              <select
                                value={tier}
                                onChange={(e) => setTaskTiers((prev) => ({ ...prev, [step.id]: e.target.value }))}
                                className="text-xs px-2 py-1 border border-gray-300 dark:border-gray-600 rounded bg-white dark:bg-gray-700 text-gray-800 dark:text-gray-200 font-medium"
                                style={{ color: tierColor }}
                              >
                                <option value="fast">fast</option>
                                <option value="standard">standard</option>
                                <option value="premium">premium</option>
                              </select>
                            )}
                          </div>
                          <div className="mt-2 text-xs text-gray-400 dark:text-gray-500">
                            {isLinkedTier
                              ? <>Shares <strong style={{ color: tierColor }}>{tier}</strong> tier with Deduplication Matching</>
                              : <>Using <strong style={{ color: tierColor }}>{tier}</strong> tier models from priority chain</>
                            }
                          </div>
                        </div>
                      );
                    })}
                  </div>

                  <div className="mt-4 p-2 bg-blue-50 dark:bg-blue-900/30 rounded-lg border border-blue-200 dark:border-blue-700">
                    <p className="text-xs text-blue-700 dark:text-blue-300">
                      <strong>How it works:</strong> Each step uses the model from the selected tier of the highest-priority available provider.
                      For example, setting extraction to "premium" with Copilot first will use claude-opus-4.6.
                    </p>
                  </div>
                </div>
              )}
            </div>

            {/* Error banner */}
            {error && (
              <div className="mx-6 mb-2 p-2 bg-red-50 dark:bg-red-900/30 rounded-lg border border-red-200 dark:border-red-700 flex-shrink-0">
                <p className="text-xs text-red-700 dark:text-red-300">{error}</p>
              </div>
            )}

            {/* Footer */}
            <div className="px-6 py-3 border-t border-gray-200 dark:border-gray-700 flex justify-between items-center flex-shrink-0">
              <div className="flex gap-2">
                <span className="text-xs px-2 py-1 border dark:border-gray-600 rounded-full text-gray-600 dark:text-gray-400">{quality}</span>
                <span className="text-xs px-2 py-1 border dark:border-gray-600 rounded-full text-gray-600 dark:text-gray-400">{providerPriority.length} providers</span>
              </div>
              <div className="flex gap-2">
                <button onClick={handleClose} className="px-4 py-1.5 text-sm text-gray-600 dark:text-gray-400 rounded-lg hover:bg-gray-100 dark:hover:bg-gray-700">Cancel</button>
                <button onClick={handleSave} disabled={saving}
                  className="px-4 py-1.5 bg-blue-600 text-white text-sm rounded-lg hover:bg-blue-700 disabled:opacity-50">
                  {saving ? 'Saving...' : 'Save'}
                </button>
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
};

export default LlmSettingsControl;
