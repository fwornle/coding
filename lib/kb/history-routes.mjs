/**
 * `/history/*` — the Dolt commit history of the KB, for the timeline app.
 *
 * The timeline keeps its own repo and points at obs-api instead of opening a
 * database itself (CLAUDE.md option A). These routes are the seam:
 *
 *   GET /history/events?from&to&limit   — recent KB commits, newest first,
 *                                         with per-commit entity diff counts
 *                                         (rows added / changed / removed).
 *   GET /history/knowledge?from&to&kinds&limit
 *                                       — observations, digests and insights
 *                                         at their own dates, with the ids
 *                                         each was built from.
 *   GET /history/entity/:id             — one of those in full, plus what
 *                                         was built from it.
 *   GET /history/commit/:hash           — one commit's full diff: entity rows
 *                                         with sanitized state (name, class,
 *                                         description truncated; embeddings
 *                                         never leave), plus the changed-row
 *                                         counts of the other tables.
 *
 * Reads go through the shared single-owner GraphKMStore (its Dolt pool), so
 * obs-api stays the only process holding a connection to the knowledge DB.
 * The store opens lazily; requests that arrive before it is hydrated get a
 * 503, and a store that is not Dolt-backed answers 501 (same convention as
 * the km-core /api/v1 routes).
 */

/** A Dolt commit hash (base32, 32 characters). */
const HASH_RE = /^[0-9a-v]{32}$/;
const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 500;

export function registerHistoryRoutes(app, { getStore, log = () => {} }) {
  app.get('/history/events', async (req, res) => {
    const store = getStore();
    if (!store) {
      return res.status(503).json({ success: false, error: 'km store not ready' });
    }
    if (!store.versioned) {
      return res.status(501).json({ success: false, error: 'history requires a Dolt-backed store' });
    }
    try {
      const limit = Math.min(Math.max(Number(req.query.limit) || DEFAULT_LIMIT, 1), MAX_LIMIT);
      const from = typeof req.query.from === 'string' && req.query.from ? req.query.from : undefined;
      const to = typeof req.query.to === 'string' && req.query.to ? req.query.to : undefined;
      // Defaults to filtering out empty housekeeping commits; includeEmpty=1
      // returns them too.
      const includeEmpty = ['1', 'true', 'yes'].includes(String(req.query.includeEmpty ?? '').toLowerCase());
      const offset = Math.max(Math.floor(Number(req.query.offset) || 0), 0);
      const data = (await store.commitLog(from, to, limit, includeEmpty, offset)) ?? [];
      res.json({ success: true, data, meta: { returned: data.length, limit, offset, includeEmpty } });
    } catch (err) {
      log(`/history/events failed: ${err.message}`);
      res.status(500).json({ success: false, error: err.message });
    }
  });

  app.get('/history/commit/:hash', async (req, res) => {
    const hash = String(req.params.hash ?? '');
    if (!HASH_RE.test(hash)) {
      return res.status(400).json({ success: false, error: 'invalid commit hash' });
    }
    const store = getStore();
    if (!store) {
      return res.status(503).json({ success: false, error: 'km store not ready' });
    }
    if (!store.versioned) {
      return res.status(501).json({ success: false, error: 'history requires a Dolt-backed store' });
    }
    try {
      const data = await store.commitDetail(hash);
      if (!data) {
        return res.status(404).json({ success: false, error: `commit ${hash} not found` });
      }
      res.json({ success: true, data });
    } catch (err) {
      if (err.message?.includes('not found in dolt_log')) {
        return res.status(404).json({ success: false, error: `commit ${hash} not found` });
      }
      log(`/history/commit/${hash} failed: ${err.message}`);
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // The knowledge itself on a timeline: observations, digests and insights
  // at their own dates (not the commit that wrote them), each with the ids
  // it was built from. The whole history is ~20k rows / a few MB, so the
  // default is everything; from/to/kinds/limit narrow it.
  app.get('/history/knowledge', async (req, res) => {
    const store = getStore();
    if (!store) {
      return res.status(503).json({ success: false, error: 'km store not ready' });
    }
    if (!store.versioned) {
      return res.status(501).json({ success: false, error: 'history requires a Dolt-backed store' });
    }
    try {
      const from = typeof req.query.from === 'string' && req.query.from ? req.query.from : undefined;
      const to = typeof req.query.to === 'string' && req.query.to ? req.query.to : undefined;
      const kinds = typeof req.query.kinds === 'string' && req.query.kinds
        ? req.query.kinds.split(',').map((k) => k.trim()).filter((k) => KINDS.has(k))
        : undefined;
      const limit = req.query.limit ? Math.max(Math.floor(Number(req.query.limit)) || 0, 1) : undefined;
      const data = await store.knowledgeTimeline({ from, to, kinds, limit });
      res.json({ success: true, data: data.items, meta: { returned: data.items.length, totals: data.totals } });
    } catch (err) {
      log(`/history/knowledge failed: ${err.message}`);
      res.status(500).json({ success: false, error: err.message });
    }
  });

  app.get('/history/entity/:id', async (req, res) => {
    const id = String(req.params.id ?? '');
    if (!ID_RE.test(id)) {
      return res.status(400).json({ success: false, error: 'invalid entity id' });
    }
    const store = getStore();
    if (!store) {
      return res.status(503).json({ success: false, error: 'km store not ready' });
    }
    if (!store.versioned) {
      return res.status(501).json({ success: false, error: 'history requires a Dolt-backed store' });
    }
    try {
      const data = await store.knowledgeTimelineDetail(id);
      if (!data) return res.status(404).json({ success: false, error: `entity ${id} not on the knowledge timeline` });
      res.json({ success: true, data });
    } catch (err) {
      log(`/history/entity/${id} failed: ${err.message}`);
      res.status(500).json({ success: false, error: err.message });
    }
  });
}

const KINDS = new Set(['Observation', 'Digest', 'Insight']);
/** km-core entity ids are UUIDs; reject anything else before it reaches SQL. */
const ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
