// VOKB's Logger modal, ported from OKM viewer/src/components/LoggingControl.tsx.
// Markup and behaviour are VOKB's. It configures the unified viewer's Logger,
// so it lists this app's categories (ROUTING, PANELS, …) where VOKB listed its
// own (UI, MODAL, …).
/**
 * LoggingControl — Modal for configuring Logger levels and categories.
 * Pure Tailwind — no shadcn/ui dependency.
 */

import React, { useState, useEffect, useCallback } from 'react';
import { Logger, LogLevels, LogCategories, loggingColors } from '@/lib/logging';

interface LoggingControlProps {
  isOpen: boolean;
  onClose: () => void;
}

const categoryDescriptions: Record<string, string> = {
  DEFAULT: 'General application logs',
  ROUTING: 'Route and system changes',
  API: 'API requests and responses',
  STORE: 'Store state changes',
  GRAPH: 'Graph rendering and D3 events',
  FILTERS: 'Filter toggles and search',
  PANELS: 'Panels and modals',
  LOGGER: 'Logger configuration',
};

const levelDescriptions: Record<string, string> = {
  ERROR: 'Critical errors and failures',
  WARN: 'Warnings and potential issues',
  INFO: 'General information messages',
  DEBUG: 'Detailed debugging information',
  TRACE: 'Very detailed execution traces',
};

const levelColors: Record<string, string> = {
  ERROR: '#dc3545',
  WARN: '#fd7e14',
  INFO: '#0d6efd',
  DEBUG: '#198754',
  TRACE: '#6f42c1',
};

const levelIcons: Record<string, string> = {
  ERROR: '⊘',
  WARN: '⚠',
  INFO: 'ℹ',
  DEBUG: '⚙',
  TRACE: '🔍',
};

function getCategoryColor(category: string): string {
  const map: Record<string, string> = {
    DEFAULT: loggingColors.logDefault,
    ROUTING: loggingColors.logRouting,
    API: loggingColors.logApi,
    STORE: loggingColors.logStore,
    GRAPH: loggingColors.logGraph,
    FILTERS: loggingColors.logFilters,
    PANELS: loggingColors.logPanels,
    LOGGER: loggingColors.logLogger,
  };
  return map[category] || loggingColors.logDefault;
}

export const LoggingControl: React.FC<LoggingControlProps> = ({ isOpen, onClose }) => {
  const [activeLevels, setActiveLevels] = useState<Set<string>>(() => Logger.getActiveLevels());
  const [activeCategories, setActiveCategories] = useState<Set<string>>(() => Logger.getActiveCategories());

  // ESC key to close
  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onClose(); }
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, onClose]);

  useEffect(() => {
    if (isOpen) {
      setActiveLevels(Logger.getActiveLevels());
      setActiveCategories(Logger.getActiveCategories());
      Logger.info(LogCategories.LOGGER, 'LoggingControl modal opened');
    }
  }, [isOpen]);

  const handleLevelChange = useCallback((level: string, checked: boolean) => {
    setActiveLevels((prev) => {
      const next = new Set(prev);
      if (checked) {
        next.add(level);
        if (level === LogLevels.TRACE) { next.add(LogLevels.DEBUG); next.add(LogLevels.INFO); }
        else if (level === LogLevels.DEBUG) { next.add(LogLevels.INFO); }
      } else {
        next.delete(level);
      }
      Logger.setActiveLevels(next);
      return next;
    });
  }, []);

  const handleCategoryChange = useCallback((category: string, checked: boolean) => {
    setActiveCategories((prev) => {
      const next = new Set(prev);
      if (checked) next.add(category); else next.delete(category);
      Logger.setActiveCategories(next);
      return next;
    });
  }, []);

  const selectAllLevels = () => {
    const all = new Set(Object.values(LogLevels) as string[]);
    setActiveLevels(all);
    Logger.setActiveLevels(all);
  };
  const selectNoLevels = () => {
    const none = new Set<string>();
    setActiveLevels(none);
    Logger.setActiveLevels(none);
  };
  const selectAllCategories = () => {
    const all = new Set(Object.values(LogCategories) as string[]);
    setActiveCategories(all);
    Logger.setActiveCategories(all);
  };
  const selectNoCategories = () => {
    const none = new Set<string>();
    setActiveCategories(none);
    Logger.setActiveCategories(none);
  };

  const handleClose = () => {
    Logger.info(LogCategories.LOGGER, 'LoggingControl modal closed', {
      activeLevels: activeLevels.size,
      activeCategories: activeCategories.size,
    });
    onClose();
  };

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40" onClick={handleClose}>
      <div
        className="bg-white dark:bg-gray-800 rounded-xl shadow-2xl w-full max-w-2xl max-h-[85vh] overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="px-6 py-4 border-b border-gray-200 dark:border-gray-700">
          <div className="flex items-center justify-between">
            <div>
              <h2 className="text-lg font-semibold flex items-center gap-2">
                <span className="text-gray-500 dark:text-gray-400">{'>'}_</span> Logging Configuration
              </h2>
              <p className="text-sm text-gray-500 dark:text-gray-400 mt-0.5">
                Configure console logging levels and categories. Settings are persisted in your browser.
              </p>
            </div>
            <button onClick={handleClose} className="text-gray-400 hover:text-gray-600 dark:hover:text-gray-300 p-1">
              <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
              </svg>
            </button>
          </div>
        </div>

        {/* Content — two columns */}
        <div className="grid grid-cols-2 gap-6 p-6">
          {/* Log Levels */}
          <div>
            <div className="flex justify-between items-center mb-3">
              <h3 className="text-sm font-semibold text-gray-700 dark:text-gray-300">Log Levels</h3>
              <div className="flex gap-1">
                <button onClick={selectAllLevels} className="text-xs px-2 py-0.5 border dark:border-gray-600 rounded hover:bg-gray-50 dark:hover:bg-gray-700 dark:text-gray-300">All</button>
                <button onClick={selectNoLevels} className="text-xs px-2 py-0.5 border dark:border-gray-600 rounded hover:bg-gray-50 dark:hover:bg-gray-700 dark:text-gray-300">None</button>
              </div>
            </div>

            <div className="space-y-1.5">
              {(Object.values(LogLevels) as string[]).map((level) => {
                const color = levelColors[level] || '#6c757d';
                const active = activeLevels.has(level);
                return (
                  <label
                    key={level}
                    className={`flex items-center gap-3 p-2 rounded-lg cursor-pointer transition-all border-l-4 ${
                      active ? 'bg-gray-50 dark:bg-gray-700' : 'hover:bg-gray-50/50 dark:hover:bg-gray-700/50'
                    }`}
                    style={{ borderLeftColor: color }}
                  >
                    <input
                      type="checkbox"
                      checked={active}
                      onChange={(e) => handleLevelChange(level, e.target.checked)}
                      className="w-4 h-4 rounded border-gray-300"
                    />
                    <span className="text-base" style={{ color: active ? color : undefined }}>
                      {levelIcons[level]}
                    </span>
                    <span className="text-sm font-medium" style={{ color: active ? color : undefined }}>
                      {level}
                    </span>
                    <span className="text-xs text-gray-400 dark:text-gray-500 ml-auto">{levelDescriptions[level]}</span>
                  </label>
                );
              })}
            </div>

            <div className="mt-3 p-2 bg-blue-50 dark:bg-blue-900/30 rounded-lg border border-blue-200 dark:border-blue-700">
              <p className="text-xs text-blue-700 dark:text-blue-300">
                <strong>Smart Activation:</strong> Enabling TRACE also enables DEBUG + INFO. Enabling DEBUG also enables INFO.
              </p>
            </div>
          </div>

          {/* Categories */}
          <div>
            <div className="flex justify-between items-center mb-3">
              <h3 className="text-sm font-semibold text-gray-700 dark:text-gray-300">Categories</h3>
              <div className="flex gap-1">
                <button onClick={selectAllCategories} className="text-xs px-2 py-0.5 border dark:border-gray-600 rounded hover:bg-gray-50 dark:hover:bg-gray-700 dark:text-gray-300">All</button>
                <button onClick={selectNoCategories} className="text-xs px-2 py-0.5 border dark:border-gray-600 rounded hover:bg-gray-50 dark:hover:bg-gray-700 dark:text-gray-300">None</button>
              </div>
            </div>

            <div className="space-y-1 overflow-y-auto max-h-[280px] pr-1">
              {(Object.values(LogCategories) as string[]).map((category) => {
                const color = getCategoryColor(category);
                const active = activeCategories.has(category);
                return (
                  <label
                    key={category}
                    className={`flex items-center gap-3 p-2 rounded cursor-pointer transition-all ${
                      active ? 'bg-gray-50 dark:bg-gray-700' : 'hover:bg-gray-50/50 dark:hover:bg-gray-700/50'
                    }`}
                  >
                    <input
                      type="checkbox"
                      checked={active}
                      onChange={(e) => handleCategoryChange(category, e.target.checked)}
                      className="w-4 h-4 rounded border-gray-300"
                    />
                    <div className="w-3 h-3 rounded-sm flex-shrink-0" style={{ backgroundColor: color }} />
                    <span className="text-sm font-medium" style={{ color: active ? color : undefined }}>
                      {category}
                    </span>
                    <span className="text-xs text-gray-400 dark:text-gray-500 ml-auto truncate max-w-[120px]">
                      {categoryDescriptions[category] || ''}
                    </span>
                  </label>
                );
              })}
            </div>
          </div>
        </div>

        {/* Footer */}
        <div className="px-6 py-3 border-t border-gray-200 dark:border-gray-700 flex justify-between items-center">
          <div className="flex gap-3">
            <span className="text-xs px-2 py-1 border dark:border-gray-600 rounded-full text-gray-600 dark:text-gray-400">{activeLevels.size} levels</span>
            <span className="text-xs px-2 py-1 border dark:border-gray-600 rounded-full text-gray-600 dark:text-gray-400">{activeCategories.size} categories</span>
          </div>
          <button
            onClick={handleClose}
            className="px-4 py-1.5 bg-gray-800 text-white text-sm rounded-lg hover:bg-gray-700"
          >
            Done
          </button>
        </div>
      </div>
    </div>
  );
};

export default LoggingControl;
