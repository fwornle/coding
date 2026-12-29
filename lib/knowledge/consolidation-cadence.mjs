/**
 * Whether this machine may summarise observations on its own.
 *
 * Two callers start consolidation: the dashboard's timer and the health
 * coordinator. The switch lives in the LLM proxy's settings file
 * (`consolidationCadence.enabled`, Token Usage → Cost). The file is read
 * directly, not through the proxy: a proxy that is down must not turn a
 * switched-off summariser back on.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const dataHome = createRequire(import.meta.url)('../paths/data-home.cjs');

export function cadenceFile(opts = {}) {
  return opts.settingsFile || path.join(dataHome.varDir(opts), 'llm-proxy', 'llm-settings.json');
}

/** On by default (no file, no entry). A file that exists but cannot be read counts as off. */
export function autoConsolidationEnabled(opts = {}) {
  let raw;
  try {
    raw = fs.readFileSync(cadenceFile(opts), 'utf8');
  } catch (err) {
    return err.code === 'ENOENT';
  }
  try {
    return JSON.parse(raw)?.consolidationCadence?.enabled !== false;
  } catch {
    return false;
  }
}
