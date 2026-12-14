/**
 * Verbatim quotes: a finding is only as good as its quotes.
 *
 * A model paraphrases, joins lines and drops Markdown, so "verbatim" is checked
 * after normalising both sides (whitespace, emphasis, backticks, case, and the
 * escapes Confluence's export adds). A quote that is still not found is kept,
 * flagged `quoteVerified: false`, so a person looks at it instead of trusting
 * it. A found quote gets its line range, so the locator points at the text.
 */

export function normalise(s) {
  return String(s ?? '')
    .replace(/\\([\\_*[\]()#`>|~-])/g, '$1')
    .replace(/\*\*|__|`/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/**
 * Where `quote` is in `text`: { found, lines: [first, last] } (1-based), using
 * the first `probe` normalised characters (a long quote's tail is where
 * models drift). An empty quote is "found" (nothing to check).
 */
export function locateQuote(text, quote, { probe = 120 } = {}) {
  const q = normalise(quote).slice(0, probe);
  if (!q) return { found: true, lines: null };
  const lines = String(text ?? '').split('\n');
  // Normalised text with, per character, the line it came from.
  let flat = '';
  const lineOf = [];
  let prevSpace = true;
  for (let i = 0; i < lines.length; i++) {
    const n = normalise(lines[i]);
    if (!n) continue;
    if (!prevSpace) { flat += ' '; lineOf.push(i + 1); }
    for (const ch of n) { flat += ch; lineOf.push(i + 1); }
    prevSpace = false;
  }
  const at = flat.indexOf(q);
  if (at < 0) return { found: false, lines: null };
  return { found: true, lines: [lineOf[at], lineOf[Math.min(at + normalise(quote).length, flat.length) - 1]] };
}
