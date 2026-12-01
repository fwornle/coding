/**
 * ESM CLI Detection Utility
 * Provides cross-platform detection for when an ESM module is run directly
 *
 * This module solves the Windows path compatibility issue where import.meta.url
 * comparison with process.argv[1] fails due to file:// URL vs Windows path mismatch.
 */

import { fileURLToPath } from 'url';
import { realpathSync } from 'fs';

/**
 * Check if this module is being run directly (not imported)
 * Cross-platform compatible version of: import.meta.url === `file://${process.argv[1]}`
 *
 * @param {string} importMetaUrl - The import.meta.url of the calling module
 * @returns {boolean} - True if module is being run directly
 */
export function isMainModule(importMetaUrl) {
  // Both sides by their REAL path. Node resolves symlinks for the main
  // module's import.meta.url but leaves process.argv[1] as typed, so a script
  // started through a symlink (a release's `releases/current/…`, macOS
  // /var → /private/var) never matched: its main block was skipped and it
  // exited 0 silently — a service manager then restarted it forever.
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(importMetaUrl));
  } catch {
    // Fallback for edge cases
    return false;
  }
}

/**
 * Execute a function only if this is the main module
 * Convenience wrapper for common CLI pattern
 *
 * @param {string} importMetaUrl - The import.meta.url of the calling module
 * @param {Function} fn - Function to execute if this is the main module
 */
export function runIfMain(importMetaUrl, fn) {
  if (isMainModule(importMetaUrl)) {
    fn();
  }
}
