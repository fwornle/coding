/**
 * Which items to read a target against: the ones it cites, then the most
 * similar by TF-IDF (port of crosscheck.py's ranking, 2026-12-11).
 *
 * Citations are Confluence page ids in a URL (`/pages/<id>/`, `pageId=<id>`)
 * and repo-relative file paths that exist in another source.
 */

const tok = (s) => String(s).toLowerCase().match(/[a-z][a-z0-9_-]{2,}/g) ?? [];

export function buildIndex(items) {
  const tf = new Map();
  const df = new Map();
  for (const it of items) {
    const c = new Map();
    for (const w of tok(`${it.title}\n${it.text}`)) c.set(w, (c.get(w) ?? 0) + 1);
    tf.set(it.id, c);
    for (const w of c.keys()) df.set(w, (df.get(w) ?? 0) + 1);
  }
  return { tf, df, n: items.length, byId: new Map(items.map((i) => [i.id, i])) };
}

function score(index, query, id) {
  const c = index.tf.get(id);
  let total = 1;
  for (const v of c.values()) total += v;
  let s = 0;
  for (const w of query) {
    const f = c.get(w);
    // Smoothed IDF: crosscheck.py's log(N / (1 + df)) is ≤ 0 for a word in
    // N−1 or more items, which in a small corpus is every shared word.
    if (f) s += (f / total) * Math.log(1 + index.n / (index.df.get(w) ?? 1));
  }
  return s;
}

/** Ids of the items `target` cites, among `candidates`. */
export function citations(target, candidates) {
  const ids = new Set(candidates.map((c) => c.id));
  const out = [];
  for (const m of target.text.matchAll(/pages\/(?:viewpage\.action\?pageId=)?(\d{6,})|pageId=(\d{6,})/g)) {
    const id = `confluence:${m[1] ?? m[2]}`;
    if (ids.has(id) && !out.includes(id)) out.push(id);
  }
  for (const c of candidates) {
    if (c.sourceKind === 'confluence' || out.includes(c.id)) continue;
    const p = c.locator?.path;
    if (p && p.includes('/') && target.text.includes(p)) out.push(c.id);
  }
  return out;
}

/**
 * Context for one target: up to `cited` cited items, then up to `similar`
 * more by TF-IDF over the rarer words of the target (df < 20 % of a corpus of 20+).
 */
export function contextFor(index, target, candidates, { cited = 4, similar = 4 } = {}) {
  const cites = citations(target, candidates).slice(0, cited);
  // Common words carry no signal; in a small corpus the 20 % cut would drop
  // every shared word, so it applies from 20 items up.
  const limit = index.n >= 20 ? index.n * 0.2 : index.n;
  const query = new Set(tok(target.text).filter((w) => {
    const d = index.df.get(w) ?? 0;
    return d > 0 && d < limit;
  }));
  const ranked = candidates
    .filter((c) => c.id !== target.id && !cites.includes(c.id))
    .map((c) => ({ id: c.id, s: score(index, query, c.id) }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s)
    .slice(0, similar)
    .map((x) => x.id);
  return { cited: cites, ids: [...cites, ...ranked] };
}
