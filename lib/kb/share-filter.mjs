#!/usr/bin/env node
/**
 * git clean filter of a shared knowledge checkout (`<repo>/.coding/knowledge/`):
 * what is committed there never holds raw conversation text or paths of this
 * machine. The working tree keeps them, for the local store.
 *
 * Registered by lib/history/share.mjs with `required = true`, so a filter that
 * cannot run fails the `git add` instead of committing the original.
 *
 * stdin → stdout. A file with nothing to remove passes through byte for byte.
 */
import { isMainModule } from '../utils/esm-cli.js';

/** Entity metadata (and export-row fields) that stay on this machine. */
export const PRIVATE_FIELDS = Object.freeze(['messages', 'transcriptPath', 'sourceFile', 'source_file']);

function strip(o) {
  if (!o || typeof o !== 'object') return false;
  let hit = false;
  for (const k of PRIVATE_FIELDS) if (k in o) { delete o[k]; hit = true; }
  return hit;
}

export function shareable(text) {
  let doc;
  try { doc = JSON.parse(text); } catch (err) {
    if (!text.trim()) return text;
    throw new Error(`not JSON (${err.message}): refusing to share it unread`);
  }
  let hit = false;
  if (Array.isArray(doc)) {
    for (const row of doc) { if (strip(row)) hit = true; if (strip(row?.metadata)) hit = true; }
  } else if (Array.isArray(doc?.nodes)) {
    for (const n of doc.nodes) { if (strip(n?.attributes)) hit = true; if (strip(n?.attributes?.metadata)) hit = true; }
  }
  return hit ? JSON.stringify(doc, null, 2) + (text.endsWith('\n') ? '\n' : '') : text;
}

if (isMainModule(import.meta.url)) {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  try {
    process.stdout.write(shareable(Buffer.concat(chunks).toString('utf8')));
  } catch (err) {
    process.stderr.write(`[coding-share filter] ${err.message}\n`);
    process.exitCode = 1;
  }
}
