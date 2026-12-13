/**
 * Knowledge access for agents (KM roadmap P2) — the seven operations behind
 * both the `kb` CLI and the opt-in `knowledge` MCP server (lib/kb/mcp-server.mjs).
 *
 *   search      ranked hits across the coding KB and the OKB
 *   get         one entity: provenance, trust signals, relations by type
 *   traverse    neighbours by relation type and direction, depth ≤ 2
 *   retrieve    evidence pack: search → one-hop expand → rank → token budget, all cited
 *   rcaLookup   failure patterns and resolutions for a symptom (OKB)
 *   feedback    mark an item used / wrong / stale (until P3: <data home>/var/kb-feedback/*.jsonl)
 *   propose     submit a changeset as `source: agent` — the curation policy holds it
 *
 * No store of its own. It federates over what already runs:
 *   coding KB  obs-api (lib/kb/obs-api-endpoint.mjs, default :12436): POST /api/retrieve, /api/v1/*
 *   OKB        OKM (OKM_API_URL, default http://localhost:8090): POST /api/okm/rca/lookup, /api/v1/*
 *
 * Every item carries `cite: kb://<kb>/<entityType>/<id>`, a `source` line and a
 * viewer `url` (/viewer/<kb>?entity=<id>), so an agent can quote what it used.
 *
 * Scoping (lib/teams/scope.mjs): the coding KB is filtered to the teams of the
 * caller's repo (CODING_TEAMS overrides), exactly like hook injection. The OKB
 * is reachable only when those teams include one of `okbTeams` (default
 * raas, kpifw; CODING_KB_OKB_TEAMS) — or when CODING_KB_OKB=on|off says so.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

import { obsApiPort } from './obs-api-endpoint.mjs';
import { retrievalScope, projectsOfTeams, projectOf } from '../teams/scope.mjs';

const require = createRequire(import.meta.url);
const dataHome = require('../paths/data-home.cjs');

export const KBS = ['coding', 'okb'];
export const FEEDBACK_VERDICTS = ['used', 'wrong', 'stale'];
export const PROPOSE_KINDS = ['add', 'update', 'merge', 'supersede', 'delete', 'reclassify'];
const MAX_DEPTH = 2;
const MAX_PROPOSE_OPS = 25;
const DEFAULT_OKB_TEAMS = ['raas', 'kpifw'];

export class KbError extends Error {
  constructor(message, code = 'kb_error') {
    super(message);
    this.code = code;
  }
}

// ---------------------------------------------------------------------------
// small helpers
// ---------------------------------------------------------------------------

/** km-core's kg_entities Qdrant point id for an entity id (src/embedding/point-id.ts). */
export function keyToUuid(key) {
  const h = crypto.createHash('md5').update(key).digest('hex');
  return [h.slice(0, 8), h.slice(8, 12), `4${h.slice(13, 16)}`,
    ((parseInt(h[16], 16) & 0x3) | 0x8).toString(16) + h.slice(17, 20), h.slice(20, 32)].join('-');
}

/** RFC 9562 UUIDv7 — what km-core mints for entity ids. */
export function uuidv7(now = Date.now()) {
  const b = crypto.randomBytes(16);
  const ts = BigInt(now);
  for (let i = 0; i < 6; i++) b[i] = Number((ts >> BigInt(8 * (5 - i))) & 0xffn);
  b[6] = (b[6] & 0x0f) | 0x70;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** Rough token count (the retrieval service uses the same 4 chars/token rule). */
export const tokensOf = (s) => Math.ceil(String(s ?? '').length / 4);

const clip = (s, n) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

/** An entity's full text, whitespace-collapsed. */
const fullText = (e) => String(e?.description ?? e?.metadata?.summary ?? '').replace(/\s+/g, ' ').trim();

/** search() results carry the full text under this key; JSON output skips symbol keys. */
const FULL = Symbol('fullText');

/** retrieve(): every item first gets this many chars, then the budget left over extends the best ones. */
const PACK_MIN_CHARS = 300;

/**
 * retrieve(): share of the budget the direct matches may fill before one-hop
 * neighbours are admitted. Measured on the P4 sets at budget 3000 (gate / pack):
 * coding 0.65 → 100 / 85 %, 0.8 → 100 / 100 %, 1 → 100 / 100 % (and 98 % at
 * 2250, injection's token cost; 0.8 there: 77 %); OKB 0.5 → 100 / 78 %,
 * 0.65 → 96 / 80 %, 0.8 → 89 / 82 %. Coding answers sit deep in long
 * insights; OKB answers one hop away (incident → root cause → resolution).
 */
const PACK_MATCH_SHARE = { coding: 1, okb: 0.5 };

/** `kb://okb/Symptom/<id>` → {kb, entityType, id}; a bare id → {id}. */
export function parseCite(ref) {
  const m = /^kb:\/\/([^/]+)\/([^/]+)\/(.+)$/.exec(String(ref ?? '').trim());
  if (m) return { kb: m[1], entityType: m[2], id: m[3] };
  const s = String(ref ?? '').trim();
  // OKM search ids come as `<layer>:<id>`
  const colon = s.indexOf(':');
  return { id: colon > 0 && !s.includes('://') ? s.slice(colon + 1) : s };
}

export { citeOf, sourceOf } from './cite.mjs';
import { citeOf, sourceOf } from './cite.mjs';

// km-core's trust (P5). Loaded lazily-tolerant: `kb` also runs where only the
// stored `metadata.trust` is readable (then nothing is computed on the fly).
const kmCore = await import('@fwornle/km-core').catch(() => null);

/**
 * An entity's trust (KM roadmap P5): `metadata.trust` as the gate / nightly
 * recompute stored it, else computed now by km-core (OKB entities until OKM
 * stores its own). `confidence` is the older per-KB signal, kept for display.
 */
export function trustOf(entity, now = new Date()) {
  const m = entity?.metadata ?? {};
  const out = {};
  const stored = kmCore?.storedTrust?.(entity) ?? (m.trust && typeof m.trust.score === 'number' ? m.trust : null);
  const t = stored ?? kmCore?.computeTrust?.(entity, { now }) ?? null;
  if (t) {
    out.score = t.score;
    out.authority = t.authority;
    out.freshness = t.freshness;
    out.verification = t.verification;
    out.confirmations = t.confirmations;
    out.feedback = t.feedback;
    out.basis = t.basis;
    out.stored = !!stored;
  }
  const conf = m.decayBreakdown?.finalConfidence ?? m.confidence ?? m.baseConfidence;
  if (typeof conf === 'number') out.confidence = Number(conf.toFixed(3));
  out.updatedAt = entity?.updatedAt ?? null;
  return out;
}

// ---------------------------------------------------------------------------
// scope
// ---------------------------------------------------------------------------

/**
 * What the caller may see: the coding-KB project filter and whether the OKB is reachable.
 * @returns {{teams: string[], projects: Set<string>|null, okb: boolean, okbReason: string}}
 */
export function resolveScope({ cwd = process.cwd(), env = process.env, teamsOpts = {} } = {}) {
  let teams = [];
  let projects = null;
  try {
    const s = retrievalScope({ explicit: env.CODING_TEAMS || null, cwd, ...teamsOpts });
    teams = s.teams;
    if (s.projects) projects = new Set(s.projects.map((p) => String(p).toLowerCase()));
    else if (s.teams.length) {
      projects = new Set([...projectsOfTeams(s.teams, teamsOpts).projects].map((p) => String(p).toLowerCase()));
    }
  } catch { /* no teams config: no filter, like injection */ }

  const okbTeams = String(env.CODING_KB_OKB_TEAMS ?? DEFAULT_OKB_TEAMS.join(','))
    .split(',').map((t) => t.trim().toLowerCase()).filter(Boolean);
  const force = String(env.CODING_KB_OKB ?? '').toLowerCase();
  let okb;
  let okbReason;
  if (['on', '1', 'true', 'yes'].includes(force)) { okb = true; okbReason = 'CODING_KB_OKB=on'; }
  else if (['off', '0', 'false', 'no'].includes(force)) { okb = false; okbReason = 'CODING_KB_OKB=off'; }
  else {
    const hit = teams.find((t) => okbTeams.includes(t));
    okb = Boolean(hit);
    okbReason = hit
      ? `team ${hit} may read the OKB`
      : `the OKB is visible to teams ${okbTeams.join(', ')}; this repo's scope is ${teams.join(', ') || '(none)'} — set CODING_TEAMS or CODING_KB_OKB=on`;
  }
  return { teams, projects, okb, okbReason };
}

// ---------------------------------------------------------------------------
// the access object
// ---------------------------------------------------------------------------

/**
 * @param {{
 *   env?: object, cwd?: string, fetchImpl?: typeof fetch, timeoutMs?: number,
 *   scope?: ReturnType<typeof resolveScope>, feedbackDir?: string,
 *   agent?: string, now?: () => Date,
 * }} [opts]
 */
export function createKbAccess(opts = {}) {
  const env = opts.env ?? process.env;
  const cwd = opts.cwd ?? process.cwd();
  const doFetch = opts.fetchImpl ?? globalThis.fetch;
  const timeoutMs = opts.timeoutMs ?? Number(env.KB_TIMEOUT_MS || 15000);
  const now = opts.now ?? (() => new Date());
  const agent = opts.agent ?? env.CODING_AGENT ?? 'agent';
  let scopeCache = opts.scope ?? null;
  const scope = () => (scopeCache ??= resolveScope({ cwd, env }));

  const base = {
    coding: (env.KB_CODING_URL || `http://localhost:${obsApiPort({ env })}`).replace(/\/+$/, ''),
    okb: (env.OKM_API_URL || 'http://localhost:8090').replace(/\/+$/, ''),
  };
  const viewerBase = (env.KB_VIEWER_URL || 'http://localhost:3032').replace(/\/+$/, '');
  const label = { coding: 'coding KB (obs-api)', okb: 'OKB (OKM)' };

  async function http(kb, method, urlPath, body) {
    const url = `${base[kb]}${urlPath}`;
    let res;
    try {
      res = await doFetch(url, {
        method,
        headers: body ? { 'content-type': 'application/json' } : undefined,
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw new KbError(`${label[kb]} unreachable at ${base[kb]}: ${err.cause?.code || err.message}`, 'unreachable');
    }
    const text = await res.text();
    let json;
    try { json = JSON.parse(text); } catch {
      throw new KbError(`${label[kb]} ${method} ${urlPath} → HTTP ${res.status} (not JSON)`, 'bad_response');
    }
    if (!res.ok || json?.success === false) {
      throw new KbError(`${label[kb]} ${method} ${urlPath} → HTTP ${res.status}: ${json?.error ?? 'error'}`, res.status === 404 ? 'not_found' : 'backend_error');
    }
    return json && 'data' in json && json.success !== undefined ? json.data : json;
  }

  function assertKb(kb) {
    if (!KBS.includes(kb)) throw new KbError(`unknown kb "${kb}" (coding | okb)`, 'bad_input');
    if (kb === 'okb' && !scope().okb) throw new KbError(`OKB not in scope: ${scope().okbReason}`, 'out_of_scope');
  }

  /** Which KBs a call with kb='all'|'coding'|'okb' covers, plus why any was skipped. */
  function kbsFor(kb = 'all') {
    if (kb && kb !== 'all') { assertKb(kb); return { kbs: [kb], skipped: [] }; }
    return scope().okb ? { kbs: ['coding', 'okb'], skipped: [] } : { kbs: ['coding'], skipped: [`okb: ${scope().okbReason}`] };
  }

  function inScope(kb, entity) {
    if (kb !== 'coding') return true;
    const { projects } = scope();
    if (!projects) return true;
    const p = projectOf(entity?.metadata);
    return p === null || projects.has(String(p).toLowerCase());
  }

  // Shared upper category (KM roadmap P6) per class, from each KB's ontology
  // route; cached, and empty when a backend predates categories.
  const categoryMaps = new Map();
  function categoryMap(kb) {
    const hit = categoryMaps.get(kb);
    if (hit && Date.now() - hit.at < 10 * 60_000) return hit.map;
    const map = http(kb, 'GET', '/api/v1/ontology/classes?withDisplay=true')
      .then((list) => new Map((Array.isArray(list) ? list : []).filter((c) => c?.category).map((c) => [c.name, c.category])))
      .catch(() => new Map());
    categoryMaps.set(kb, { at: Date.now(), map });
    return map;
  }
  async function categoryOf(kb, entity) {
    const m = await categoryMap(kb);
    return m.get(entity?.metadata?.ontologyClass) ?? m.get(entity?.entityType) ?? null;
  }

  const viewerUrl = (kb, id) => `${viewerBase}/viewer/${kb}?entity=${encodeURIComponent(id)}`;

  function card(kb, entity, extra = {}) {
    return {
      cite: citeOf(kb, entity.entityType, entity.id),
      kb,
      id: entity.id,
      name: entity.name,
      entityType: entity.entityType,
      layer: entity.layer ?? null,
      project: kb === 'coding' ? projectOf(entity.metadata) : (entity.metadata?.domain ?? null),
      source: sourceOf(entity),
      url: viewerUrl(kb, entity.id),
      ...extra,
    };
  }

  async function fetchEntity(kb, id) {
    const e = await http(kb, 'GET', `/api/v1/entities/${encodeURIComponent(id)}`);
    return e ?? null;
  }

  /** Find the KB holding `id` (cite or bare id). */
  async function locate(ref, kbHint) {
    const p = parseCite(ref);
    if (!p.id) throw new KbError('id is required', 'bad_input');
    const order = p.kb ? [p.kb] : kbHint && kbHint !== 'all' ? [kbHint] : kbsFor('all').kbs;
    for (const kb of order) {
      assertKb(kb);
      const e = await fetchEntity(kb, p.id);
      if (e) {
        if (!inScope(kb, e)) throw new KbError(`${citeOf(kb, e.entityType, e.id)} belongs to project ${projectOf(e.metadata)}, outside this repo's team scope`, 'out_of_scope');
        return { kb, entity: e };
      }
    }
    throw new KbError(`no entity ${p.id} in ${order.join(' or ')}`, 'not_found');
  }

  // ---- kg_entities hits carry a hashed point id; map it back to the entity id.
  const pointCache = new Map();
  async function resolvePoint(pointId, payload) {
    if (pointCache.has(pointId)) return pointCache.get(pointId);
    const name = String(payload?.summary_preview ?? '').split('\n')[0].trim();
    let found = null;
    if (name) {
      const r = await http('coding', 'GET', `/api/v1/search?q=${encodeURIComponent(name.slice(0, 80))}&limit=25`);
      for (const hit of r?.results ?? []) {
        const id = parseCite(hit.nodeId).id;
        if (keyToUuid(id) === pointId) { found = id; break; }
      }
    }
    pointCache.set(pointId, found);
    return found;
  }

  // -------------------------------------------------------------------------
  // operations
  // -------------------------------------------------------------------------

  async function searchCoding({ query, limit, threshold, judge }) {
    const { teams } = scope();
    const body = {
      query: query.slice(0, 500), // obs-api refuses longer queries
      ...(judge === false ? { judge: false } : {}),
      budget: Math.max(1500, limit * 400),
      threshold,
      context: { cwd, ...(env.CODING_TEAMS ? { teams: teams } : {}) },
    };
    const r = await http('coding', 'POST', '/api/retrieve', body);
    const items = Array.isArray(r?.items) ? r.items : [];
    const out = [];
    for (const it of items.slice(0, limit * 2)) {
      const id = it.tier === 'kg_entities' ? await resolvePoint(it.id, it.payload) : it.id;
      if (!id) continue;
      out.push({ kb: 'coding', id, score: Number(it.score ?? it.rrfScore ?? 0) });
    }
    return out;
  }

  async function searchOkb({ query, limit, layer }) {
    const r = await http('okb', 'POST', '/api/okm/rca/lookup', { query, limit, includeChains: false, ...(layer ? { layer } : {}) });
    return (r?.matches ?? []).map((m) => ({
      kb: 'okb',
      id: m.entity.id,
      score: Number(m.combinedScore ?? m.relevanceScore ?? 0),
      confidence: m.confidence?.score,
    }));
  }

  /**
   * `exclude`: entity ids (or cites) to act as if absent — the evaluation's
   * ablation (lib/kb-eval). Not in any tool schema.
   */
  const excludeSet = (x) => new Set((Array.isArray(x) ? x : []).map((v) => parseCite(String(v)).id));

  /**
   * @param {{query: string, kb?: string, limit?: number, type?: string, layer?: string, threshold?: number, exclude?: string[]}} a
   */
  async function search(a = {}) {
    const query = String(a.query ?? '').trim();
    if (!query) throw new KbError('query is required', 'bad_input');
    const limit = Math.min(Math.max(Number(a.limit) || 10, 1), 50);
    const { kbs, skipped } = kbsFor(a.kb);
    const warnings = [...skipped];
    const excluded = excludeSet(a.exclude);
    const perKb = await Promise.all(kbs.map(async (kb) => {
      try {
        const hits = (kb === 'coding'
          ? await searchCoding({ query, limit, threshold: a.threshold ?? 0.5, judge: a.judge })
          : await searchOkb({ query, limit, layer: a.layer })).filter((h) => !excluded.has(h.id));
        const max = Math.max(...hits.map((h) => h.score), 1e-9);
        return hits.map((h, i) => ({ ...h, norm: h.score / max, rank: i }));
      } catch (err) {
        warnings.push(`${kb}: ${err.message}`);
        return [];
      }
    }));
    // Each KB scores on its own scale; normalise to its best hit, then merge.
    const merged = perKb.flat().sort((x, y) => y.norm - x.norm || x.rank - y.rank);
    const results = [];
    // retrieve() can return one entity twice (its insights AND kg_entities tiers).
    const taken = new Set();
    for (const h of merged) {
      if (results.length >= limit) break;
      if (taken.has(`${h.kb}/${h.id}`)) continue;
      taken.add(`${h.kb}/${h.id}`);
      let e;
      try { e = await fetchEntity(h.kb, h.id); } catch (err) { warnings.push(`${h.kb}: ${err.message}`); continue; }
      if (!e || !inScope(h.kb, e)) continue;
      if (a.type && String(e.entityType).toLowerCase() !== String(a.type).toLowerCase()) continue;
      if (a.layer && String(e.layer).toLowerCase() !== String(a.layer).toLowerCase()) continue;
      const category = await categoryOf(h.kb, e);
      if (a.category && String(category).toLowerCase() !== String(a.category).toLowerCase()) continue;
      const trust = trustOf(e);
      results.push(Object.assign(card(h.kb, e, {
        category,
        // Trust is applied once, by each KB's own ranker (/api/retrieve for
        // coding, OKM's lookup for the OKB); applying it again here moved
        // OKB targets out of the pack (P4 OKB set 100 → 93 %).
        score: Number(h.norm.toFixed(3)),
        snippet: clip(e.description ?? e.metadata?.summary, 300),
        trust,
      }), { [FULL]: fullText(e) }));
    }
    return { query, kbs, results, ...(warnings.length ? { warnings } : {}) };
  }

  async function edgesOf(kb, id) {
    const [out, inc] = await Promise.all([
      http(kb, 'GET', `/api/v1/relations?from=${encodeURIComponent(id)}`),
      http(kb, 'GET', `/api/v1/relations?to=${encodeURIComponent(id)}`),
    ]);
    const norm = (r, direction) => ({
      type: r.attributes?.type ?? r.type ?? 'related',
      direction,
      other: direction === 'out' ? (r.target ?? r.to) : (r.source ?? r.from),
    });
    return [...(out ?? []).map((r) => norm(r, 'out')), ...(inc ?? []).map((r) => norm(r, 'in'))];
  }

  async function names(kb, ids, cap = 60) {
    const map = new Map();
    await Promise.all([...new Set(ids)].slice(0, cap).map(async (id) => {
      try {
        const e = await fetchEntity(kb, id);
        if (e) map.set(id, e);
      } catch { /* a dangling edge is reported without a name */ }
    }));
    return map;
  }

  /** @param {{id: string, kb?: string, relationsLimit?: number}} a */
  async function get(a = {}) {
    const { kb, entity } = await locate(a.id, a.kb);
    // relations: false — the entity alone (the evaluation reads hundreds of them).
    const edges = a.relations === false ? [] : await edgesOf(kb, entity.id);
    const cap = Math.min(Number(a.relationsLimit) || 40, 200);
    const named = await names(kb, edges.slice(0, cap).map((e) => e.other));
    const relations = {};
    for (const e of edges.slice(0, cap)) {
      const n = named.get(e.other);
      if (n && !inScope(kb, n)) continue;
      const key = `${e.type} (${e.direction})`;
      (relations[key] ??= []).push(n ? { cite: citeOf(kb, n.entityType, n.id), name: n.name } : { id: e.other });
    }
    const m = entity.metadata ?? {};
    return {
      ...card(kb, entity, { category: await categoryOf(kb, entity) }),
      description: entity.description ?? m.summary ?? '',
      trust: trustOf(entity),
      provenance: m.provenance ?? null,
      createdAt: entity.createdAt ?? null,
      relations,
      ...(edges.length > cap ? { relationsTruncated: { shown: cap, total: edges.length } } : {}),
    };
  }

  /**
   * @param {{id: string, kb?: string, relationType?: string|string[], direction?: 'out'|'in'|'both', depth?: number, limit?: number}} a
   */
  async function traverse(a = {}) {
    const { kb, entity } = await locate(a.id, a.kb);
    const depth = Math.min(Math.max(Number(a.depth) || 1, 1), MAX_DEPTH);
    const dir = a.direction ?? 'both';
    if (!['out', 'in', 'both'].includes(dir)) throw new KbError('direction must be out, in or both', 'bad_input');
    const types = a.relationType ? new Set([a.relationType].flat().map((t) => String(t).toLowerCase())) : null;
    const limit = Math.min(Number(a.limit) || 50, 200);

    const seen = new Map([[entity.id, entity]]);
    const edges = [];
    let frontier = [entity.id];
    for (let d = 1; d <= depth && frontier.length && edges.length < limit; d++) {
      const next = [];
      for (const id of frontier) {
        const es = (await edgesOf(kb, id)).filter((e) => (dir === 'both' || e.direction === dir) && (!types || types.has(String(e.type).toLowerCase())));
        const fresh = es.map((e) => e.other).filter((o) => !seen.has(o));
        const got = await names(kb, fresh);
        for (const e of es) {
          if (edges.length >= limit) break;
          const n = seen.get(e.other) ?? got.get(e.other);
          if (n && !inScope(kb, n)) continue;
          if (n && !seen.has(e.other)) { seen.set(e.other, n); next.push(e.other); }
          edges.push({ depth: d, from: e.direction === 'out' ? id : e.other, to: e.direction === 'out' ? e.other : id, type: e.type });
        }
      }
      frontier = next;
    }
    const nodes = [...seen.values()].map((n) => ({ cite: citeOf(kb, n.entityType, n.id), id: n.id, name: n.name, entityType: n.entityType }));
    return { root: citeOf(kb, entity.entityType, entity.id), kb, depth, nodes, edges, ...(edges.length >= limit ? { truncated: true } : {}) };
  }

  /**
   * Evidence, not an answer: the agent writes the answer and cites the items.
   * @param {{query: string, kb?: string, budget?: number, limit?: number}} a
   */
  async function retrieve(a = {}) {
    const budget = Math.min(Math.max(Number(a.budget) || 3000, 200), 12000); // the injection hook's default too
    const excluded = excludeSet(a.exclude);
    const s = await search({ query: a.query, kb: a.kb, limit: Math.min(Number(a.limit) || 8, 20), exclude: a.exclude, judge: a.judge });
    const pool = s.results.map((r, i) => ({ ...r, full: r[FULL] ?? r.snippet, weight: r.score, why: 'match', order: i }));
    // One hop out from the three best hits: their neighbours are what grep cannot find.
    const seen = new Set(pool.map((p) => p.cite));
    for (const [t, top] of s.results.slice(0, 3).entries()) {
      let edges = [];
      try { edges = await edgesOf(top.kb, top.id); } catch { continue; }
      const got = await names(top.kb, edges.map((e) => e.other), 12);
      let k = 0;
      for (const e of edges.slice(0, 12)) {
        const n = got.get(e.other);
        if (!n || !inScope(top.kb, n) || excluded.has(n.id)) continue;
        const c = citeOf(top.kb, n.entityType, n.id);
        if (seen.has(c)) continue;
        seen.add(c);
        pool.push({
          ...card(top.kb, n),
          full: fullText(n),
          trust: trustOf(n),
          weight: top.score * 0.5,
          // read as a sentence: "<top> DEPENDS_ON this" / "this DEPENDS_ON <top>"
          why: e.direction === 'out' ? `${top.cite} ${e.type} this` : `this ${e.type} ${top.cite}`,
          order: pool.length,
          // admission order: round-robin over the three hits, so the second
          // hit's root cause is not crowded out by the first hit's 12 neighbours
          slot: k++ * 3 + t,
        });
      }
    }
    pool.sort((x, y) => y.weight - x.weight || x.order - y.order);
    // Fill the budget with text, not just headlines: a 300-char snippet held
    // the answer in 1.7 % of the P4 coding scenarios, the same hits in full in
    // 100 %. The two KBs pull opposite ways: coding answers sit deep in long
    // insights (a fixed neighbour reserve that the matches must share drops
    // coding to 18-43 %), OKB answers sit one hop from the match (incident →
    // root cause → resolution; neighbours last drops OKB to 84 %). So:
    // (1) matches with a short text each, (2) matches extended toward their
    // full text in equal shares up to their KB's PACK_MATCH_SHARE of the budget — short
    // OKB matches stop early and leave the room to (3) neighbours with a short
    // text, (4) whatever is left extends every picked item in equal shares.
    const cost = (p, text) => tokensOf(`${p.cite} ${p.name} ${text} ${p.source}`) + 8;
    const picked = [];
    let used = 0;
    const admit = (p) => {
      const t = cost(p, clip(p.full, PACK_MIN_CHARS));
      if (used + t > budget) return;
      used += t;
      picked.push({ p, chars: Math.min(p.full.length, PACK_MIN_CHARS) });
    };
    // Equal shares (water-filling) up to `limit` tokens: two 6k-char insights
    // ranked above the target must not starve it (3 of 60 with best-first).
    const fill = (xs, limit) => {
      for (;;) {
        const open = xs.filter((x) => x.chars < x.p.full.length);
        const room = (limit - used - 2 * open.length) * 4; // chars left (2 tokens spare per item for rounding and the ellipsis)
        if (!open.length || room < 80) return;
        const share = Math.max(Math.floor(room / open.length), 40);
        for (const x of open) {
          const left = (limit - used - 2) * 4;
          if (left < 40) return;
          const chars = Math.min(x.p.full.length, x.chars + share, x.chars + left);
          used += cost(x.p, clip(x.p.full, chars)) - cost(x.p, clip(x.p.full, x.chars));
          x.chars = chars;
        }
      }
    };
    const matches = pool.filter((p) => p.why === 'match');
    matches.forEach(admit);
    const share = matches.reduce((n, p) => n + (PACK_MATCH_SHARE[p.kb] ?? 0.65), 0) / (matches.length || 1);
    fill([...picked], Math.floor(budget * share));
    pool.filter((p) => p.why !== 'match').sort((x, y) => x.slot - y.slot).forEach(admit);
    fill(picked, budget);
    picked.sort((x, y) => y.p.weight - x.p.weight || x.p.order - y.p.order);
    const items = picked.map(({ p, chars }) => ({
      cite: p.cite, name: p.name, entityType: p.entityType, kb: p.kb,
      text: clip(p.full, chars),
      ...(chars < p.full.length ? { truncated: true } : {}),
      source: p.source, url: p.url, via: p.why, trust: p.trust,
    }));
    return {
      query: s.query,
      budget,
      tokensUsed: used,
      items,
      note: 'Evidence only. Cite items by their `cite` when you use them; mark them with kb_feedback (used / wrong / stale). An item marked `truncated` is complete in kb_get.',
      ...(s.warnings ? { warnings: s.warnings } : {}),
    };
  }

  /** @param {{symptom: string, pipeline?: string, limit?: number, includeChains?: boolean}} a */
  async function rcaLookup(a = {}) {
    const query = String(a.symptom ?? a.query ?? '').trim();
    if (!query) throw new KbError('symptom is required', 'bad_input');
    assertKb('okb');
    const r = await http('okb', 'POST', '/api/okm/rca/lookup', {
      query,
      ...(a.pipeline ? { domain: a.pipeline } : {}),
      limit: Math.min(Number(a.limit) || 5, 20),
      includeChains: a.includeChains !== false,
      maxChainDepth: 2,
    });
    return {
      query,
      totalCandidates: r?.totalCandidates ?? null,
      matches: (r?.matches ?? []).map((m) => ({
        cite: citeOf('okb', m.entity.entityType, m.entity.id),
        name: m.entity.name,
        entityType: m.entity.entityType,
        domain: m.entity.domain ?? null,
        score: Number((m.combinedScore ?? 0).toFixed(3)),
        confidence: m.confidence?.label ?? null,
        text: clip(m.entity.description, 400),
        url: viewerUrl('okb', m.entity.id),
        chain: (m.causalChain ?? []).map((c) => ({
          cite: citeOf('okb', c.entityType, parseCite(c.nodeId).id),
          name: c.name,
          entityType: c.entityType,
          relation: `${c.relationship} (${c.direction})`,
          depth: c.depth,
          text: clip(c.description, 240),
        })),
      })),
    };
  }

  /** @param {{id: string, verdict: string, note?: string, query?: string}} a */
  async function feedback(a = {}) {
    const verdict = String(a.verdict ?? '').toLowerCase();
    if (!FEEDBACK_VERDICTS.includes(verdict)) throw new KbError(`verdict must be one of ${FEEDBACK_VERDICTS.join(', ')}`, 'bad_input');
    const p = parseCite(a.id ?? a.cite);
    if (!p.id) throw new KbError('id (or cite) is required', 'bad_input');
    const at = now();
    const rec = {
      at: at.toISOString(),
      cite: p.kb ? citeOf(p.kb, p.entityType, p.id) : p.id,
      kb: p.kb ?? null,
      id: p.id,
      verdict,
      note: a.note ? clip(a.note, 1000) : null,
      query: a.query ? clip(a.query, 300) : null,
      agent,
      session: env.CLAUDE_SESSION_ID || env.CODING_SESSION_ID || null,
      cwd,
    };
    const dir = opts.feedbackDir ?? env.KB_FEEDBACK_DIR ?? path.join(dataHome.varDir({ env }), 'kb-feedback');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${rec.at.slice(0, 10)}.jsonl`);
    fs.appendFileSync(file, `${JSON.stringify(rec)}\n`);
    return { recorded: true, file, ...rec };
  }

  /**
   * An agent's proposal, submitted as `source: agent`. The curation policy holds
   * every agent changeset for review; nothing is written until someone accepts it.
   *
   * @param {{
   *   kb?: string, kind?: string, rationale: string,
   *   entities?: Array<{name: string, entityType: string, description?: string, id?: string, layer?: string, metadata?: object}>,
   *   relations?: Array<{from: string, to: string, type: string}>,
   *   deletes?: string[],
   *   evidence?: Array<{kind: string, ref: string, excerpt?: string}|string>,
   * }} a
   */
  async function propose(a = {}) {
    const kb = a.kb ?? 'coding';
    assertKb(kb);
    const rationale = String(a.rationale ?? '').trim();
    if (rationale.length < 10) throw new KbError('rationale is required (why should this change be made?)', 'bad_input');
    const entities = a.entities ?? [];
    const relations = a.relations ?? [];
    const deletes = a.deletes ?? [];
    const kind = a.kind ?? (deletes.length ? 'delete' : entities.some((e) => e.id) ? 'update' : 'add');
    if (!PROPOSE_KINDS.includes(kind)) throw new KbError(`kind must be one of ${PROPOSE_KINDS.join(', ')}`, 'bad_input');
    const nOps = entities.length + relations.length + deletes.length;
    if (!nOps) throw new KbError('nothing to propose: give entities, relations or deletes', 'bad_input');
    if (nOps > MAX_PROPOSE_OPS) throw new KbError(`at most ${MAX_PROPOSE_OPS} operations per proposal`, 'bad_input');

    const at = now();
    // New entities get their id here so relations in the same proposal can name them.
    const byName = new Map();
    const ops = [];
    for (const e of entities) {
      if (!e?.name || !e?.entityType) throw new KbError('every entity needs name and entityType', 'bad_input');
      const id = e.id ? parseCite(e.id).id : uuidv7(at.getTime());
      byName.set(e.name, id);
      ops.push({
        type: 'putEntity',
        entity: {
          id,
          name: e.name,
          entityType: e.entityType,
          ...(e.description ? { description: e.description } : {}),
          ...(e.layer ? { layer: e.layer } : {}),
          metadata: { ...(e.metadata ?? {}), proposedBy: agent },
        },
      });
    }
    const ref = (x) => byName.get(x) ?? parseCite(x).id;
    for (const r of relations) {
      if (!r?.from || !r?.to || !r?.type) throw new KbError('every relation needs from, to and type', 'bad_input');
      ops.push({ type: 'addRelation', relation: { from: ref(r.from), to: ref(r.to), type: r.type } });
    }
    for (const d of deletes) ops.push({ type: 'deleteEntity', id: parseCite(d).id });

    const evidence = (a.evidence ?? []).map((x) => (typeof x === 'string' ? { kind: 'note', ref: clip(x, 500) } : x));
    const runId = env.CLAUDE_SESSION_ID || env.CODING_SESSION_ID || `kb-propose-${at.getTime()}`;
    const cs = await http(kb, 'POST', '/api/v1/changesets', {
      source: 'agent',
      kind,
      ops,
      provenance: { provider: agent, model: env.CODING_AGENT_MODEL || env.ANTHROPIC_MODEL || 'unknown', runId, timestamp: at.toISOString() },
      rationale,
      evidence: [...evidence, { kind: 'cwd', ref: cwd }],
    });
    return {
      changeset: cs.id,
      status: cs.status,
      decision: cs.decision?.reason ?? null,
      review: `${viewerBase}/viewer/${kb}?mode=changes`,
      ids: Object.fromEntries(byName),
    };
  }

  /**
   * The per-prompt knowledge injection (src/hooks/knowledge-injection-hook.js),
   * for a caller that cannot reach obs-api itself: an agent box, through its
   * knowledge relay. Not an MCP tool (no schema in any context window); the
   * relay's client calls it as the `coding/inject` method. The cwd — and with
   * it the team scope — is this access's own, fixed by the host; the caller
   * picks only the query, budget, threshold and capture id.
   */
  async function inject(a = {}) {
    // /api/retrieve's own limits: query ≤ 500 chars, budget ≤ 5000.
    const query = String(a.query ?? '').slice(0, 500);
    if (!query.trim()) throw new KbError('inject needs a query', 'bad_input');
    const clamp = (v, lo, hi, d) => (Number.isFinite(Number(v)) ? Math.min(Math.max(Number(v), lo), hi) : d);
    return http('coding', 'POST', '/api/retrieve', {
      query,
      budget: clamp(a.budget, 200, 5000, 3000),
      threshold: clamp(a.threshold, 0.5, 1, 0.7),
      context: {
        cwd,
        project: path.basename(cwd),
        agent: String(a.agent ?? agent).slice(0, 40),
        ...(env.CODING_TEAMS ? { teams: env.CODING_TEAMS } : {}),
      },
      ...(a.task_id ? { task_id: String(a.task_id).slice(0, 200) } : {}),
      ...(a.judge === false ? { judge: false } : {}),
    });
  }

  return { search, get, traverse, retrieve, rcaLookup, feedback, propose, inject, scope, base };
}
