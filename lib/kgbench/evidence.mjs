/**
 * Check one provenance.evidence reference of a kgbench question against a tree.
 *
 * WHY THE LINE'S CONTENT IS CHECKED. The verifier used to confirm only that a cited
 * line existed. Line numbers drift with every edit above them, and a drifted pointer
 * still names a line that exists, so the check passed while the pointer named the
 * wrong thing. When it was first made to look (2026-12-04), 13 of the 30 line-numbered
 * references in coding-v1 and coding-graph had drifted: L1 cited a bare `else`, S2 cited
 * `priority=100`, B2 cited `export CODING_DATA_HOME` (the fail-closed abort it meant
 * had moved to another file two months earlier), and G1's citation exposed a
 * premise the code no longer satisfies. Each passed.
 *
 * Two shapes are accepted:
 *
 *   "path/to/file"                                   — the whole file; must exist
 *   { "at": "path/to/file:N", "expect": "text" }     — line N must contain `text`
 *
 * A bare "path:N" string is refused: a line number with nothing to check it against
 * is exactly the reference that rots silently. `expect` is a plain substring, matched
 * against line N only, so it pins what the citation is FOR rather than tolerating a
 * nearby match. On a miss the result names the lines where `expect` now appears, which
 * is usually the whole fix.
 */

import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';

/**
 * @param {string|{at:string, expect:string}} ref
 * @param {string} repo absolute repo root
 * @returns {{ ok: true, label: string } | { ok: false, label: string, problem: string }}
 */
export function checkEvidence(ref, repo) {
  const label = typeof ref === 'string' ? ref : (ref?.at ?? JSON.stringify(ref));

  let rel, line = null, expect = null;
  if (typeof ref === 'string') {
    const m = /^(.*?):(\d+)$/.exec(ref);
    if (m) {
      return { ok: false, label, problem: `bare line reference ${ref} — use { "at": "${ref}", "expect": "<text on that line>" } or cite the whole file as "${m[1]}"` };
    }
    rel = ref;
  } else if (ref && typeof ref === 'object') {
    const m = /^(.*?):(\d+)$/.exec(ref.at ?? '');
    if (!m) return { ok: false, label, problem: `"at" must be "path:line", got ${JSON.stringify(ref.at)}` };
    if (typeof ref.expect !== 'string' || !ref.expect.trim()) {
      return { ok: false, label, problem: `${ref.at} has no "expect" text to check the line against` };
    }
    [, rel] = m;
    line = parseInt(m[2], 10);
    expect = ref.expect;
  } else {
    return { ok: false, label, problem: `unrecognised evidence entry ${JSON.stringify(ref)}` };
  }

  const abs = path.join(repo, rel);
  if (!existsSync(abs)) return { ok: false, label, problem: `evidence file missing: ${rel}` };
  if (line === null) return { ok: true, label };

  const lines = readFileSync(abs, 'utf8').split('\n');
  if (!(line >= 1 && line <= lines.length)) {
    return { ok: false, label, problem: `evidence line out of range: ${ref.at} (file has ${lines.length})` };
  }
  if (lines[line - 1].includes(expect)) return { ok: true, label };

  const now = lines.flatMap((l, i) => (l.includes(expect) ? [i + 1] : []));
  const where = now.length
    ? `now at line ${now.slice(0, 5).join(', ')}${now.length > 5 ? ', …' : ''}`
    : 'no longer anywhere in the file';
  return { ok: false, label, problem: `${ref.at} does not contain ${JSON.stringify(expect)} — ${where}` };
}

/** The file path an evidence entry names, for the submodule check. */
export function evidencePath(ref) {
  const s = typeof ref === 'string' ? ref : (ref?.at ?? '');
  return s.replace(/:\d+$/, '');
}
