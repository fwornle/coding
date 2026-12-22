/**
 * RetrievalService -- orchestrator combining embed, search, fuse, and assemble.
 *
 * Combines semantic vector search (Qdrant), keyword search (the km-core store),
 * and recency scoring via Reciprocal Rank Fusion with tier-weighted multipliers,
 * then assembles token-budgeted markdown output.
 *
 * Usage:
 *   const svc = getRetrievalService({ kmStoreGetter: () => store });
 *   await svc.initialize();
 *   const { markdown, meta } = await svc.retrieve("Docker build timeout");
 *
 * @module retrieval-service
 */

import { getEmbeddingService } from '../../dist/embedding/embedding-service.js';
import { getQdrantClient } from '../../dist/embedding/qdrant-collections.js';
import { KeywordSearch, queryTerms, docOf } from './keyword-search.js';
import { rrfFuse, buildRecencyList, TIER_WEIGHTS, loadAgentProfiles } from './rrf-fusion.js';
import { assembleBudgetedMarkdown } from './token-budget.js';
import { buildWorkingMemory } from './working-memory.js';
import { repoRootOf } from '../../lib/teams/scope.mjs';
import { judgeRelevance } from './relevance-judge.js';
import { EntityResolver } from './entity-resolver.js';
import { computeTrust, storedTrust, TRUST_FLOOR } from '@fwornle/km-core';
import { citeOf, sourceOf } from '../../lib/kb/cite.mjs';

/** Qdrant collection names matching embedding-config.json. */
const COLLECTIONS = ['insights', 'digests', 'kg_entities', 'observations'];

/**
 * Curated "specialist know-how" tiers injected into EXPERIMENT cells. Insights are
 * consolidated, verified know-how; kg_entities are structural facts. The episodic tiers
 * (digests = session summaries, observations = raw session intents) are deliberately
 * excluded for experiments — they record *what happened in past sessions*, not know-how,
 * and for a benchmark task they are merely the log of prior runs of the same cell.
 */
// Curated specialist know-how. `digests` and `observations` are the UPSTREAM PRECURSORS of
// insights (observations -> digests -> insights, via ObservationConsolidator), not independent
// knowledge, and they outnumber insights ~15:1 (8,056 + 3,457 vs 713). Injecting them spends
// budget on raw session records that the insight tier already distils. Experiment cells have
// been gated to these two tiers for a while; interactive sessions now match, so the freed
// budget buys MORE COMPLETE insights instead of more numerous fragments.
const CURATED_TIERS = new Set(['insights', 'kg_entities']);

/** Judge at most this many top-ranked candidates in one batched LLM call. */
const JUDGE_TOP_K = 12;

/**
 * Compact description of a candidate for the selection trace.
 *
 * Deliberately NOT the full payload: a trace is written on every turn and a rejected
 * item only needs enough to be recognisable in the funnel (what it was, how it scored).
 * Carrying `summary_preview` for every dropped candidate would multiply the on-disk
 * capture several-fold for items the reader chose not to inject.
 *
 * @param {object} r fused candidate (or a token-budget `skipped` entry)
 * @returns {{id: string|null, tier: string|null, title: string, rrfScore: number|null, score: number|null}}
 */
/**
 * How many dropped candidates a single stage names. The `judge-topk` stage routinely
 * drops 40+ (everything ranked below the batch ceiling), and naming them all made the
 * trace ~7 KB per turn on its own — for the least informative drop there is: "ranked
 * too low". Capping keeps a turn's capture at ~5 KB rather than ~15 KB.
 */
const TRACE_MAX_DROPPED = 12;

/**
 * Describe a stage's casualties, highest-ranked first, capped — with an EXACT total
 * alongside so a truncated list can never read as a complete one. Ordering by rrfScore
 * means the entries kept are the near-misses, which is what a reader wants to see; the
 * tail below them is uniformly uninteresting.
 *
 * @param {Array<object>} dropped every candidate the stage dropped
 * @returns {{dropped: object[], dropped_total: number}}
 */
function listDropped(dropped) {
  const ranked = [...dropped].sort((a, b) => (b?.rrfScore ?? -Infinity) - (a?.rrfScore ?? -Infinity));
  return {
    dropped: ranked.slice(0, TRACE_MAX_DROPPED).map((r) => describeCandidate(r)),
    dropped_total: dropped.length,
  };
}

function describeCandidate(r) {
  const p = r?.payload || {};
  return {
    id: r?.id ?? null,
    tier: r?.tier ?? null,
    title: p.topic || p.theme || p.entityType || (p.agent ? `${p.agent}${p.date ? ` · ${p.date}` : ''}` : '(untitled)'),
    rrfScore: typeof r?.rrfScore === 'number' ? r.rrfScore : null,
    score: typeof r?.score === 'number' ? r.score : null,
  };
}

/**
 * Orchestrates hybrid retrieval: embed query, parallel semantic + keyword search,
 * RRF fusion, and token-budgeted markdown assembly.
 */
export class RetrievalService {
  /**
   * @param {object} options
   * @param {number} [options.scoreThreshold=0.82] - Minimum Qdrant similarity score (D-04)
   * @param {number} [options.defaultBudget=3000] - Default token budget (D-08). Sized so ~3
   *   complete insights fit: a p90 insight preview (3,300 chars) costs ~825 tokens.
   * @param {function} [options.kmStoreGetter] - Function returning a
   *   `GraphKMStore` instance (or null while it opens). Called lazily — by
   *   keyword search, Working Memory and `_applyTrustRerank` — so the
   *   service stays construction-eager but km-core-access-lazy.
   */
  constructor(options = {}) {
    // Default 0.70 (was 0.82). MiniLM-L6-v2 cosine similarities cluster
    // 0.75-0.82 for same-project docs (see _applyTopicRelevance commentary),
    // so a 0.82 floor filtered out almost every legitimate match in practice
    // — Qdrant returned 0 insights for typical queries and the consumer fell
    // back to a noisy keyword-only mix. Lowering the floor lets semantic
    // results in; the topic-relevance pass does the actual ranking.
    this.scoreThreshold = options.scoreThreshold ?? 0.70;
    this.defaultBudget = options.defaultBudget ?? 3000;
    this.embeddingService = null;
    this.qdrantClient = null;
    this.keywordSearch = new KeywordSearch();
    this.kmStoreGetter = options.kmStoreGetter ?? null;
    this._resolver = new EntityResolver(() => (this.kmStoreGetter ? this.kmStoreGetter() : null));
    this.codingRoot = options.codingRoot
      || process.env.CODING_REPO
      || new URL('../../', import.meta.url).pathname.replace(/\/$/, '');
    this._initialized = false;
    this._initPromise = null;
    // LLM relevance judge (precision gate). Instance property so tests can inject a deterministic
    // stub (mirrors the _semanticSearch / _applyTrustRerank override pattern). Fail-open lives
    // inside judgeRelevance itself.
    this._judge = options.judge ?? judgeRelevance;
  }

  /**
   * Initialize the service: warm fastembed model and connect to Qdrant.
   * Safe to call multiple times (guard pattern from embedding-service.ts).
   */
  async initialize() {
    if (this._initialized) return;
    if (this._initPromise) {
      await this._initPromise;
      return;
    }

    this._initPromise = (async () => {
      try {
        this.embeddingService = getEmbeddingService();
        await this.embeddingService.initialize(); // warm fastembed model (Pitfall 1)
        this.qdrantClient = getQdrantClient();
        this._initialized = true;
        process.stderr.write('[RetrievalService] Initialized (fastembed warm, Qdrant connected)\n');
      } catch (err) {
        // Reset so next call retries instead of re-awaiting the rejected promise
        this._initPromise = null;
        process.stderr.write(`[RetrievalService] Initialization failed: ${err.message}\n`);
        throw err;
      }
    })();

    await this._initPromise;
  }

  /**
   * Execute a hybrid retrieval query.
   *
   * Steps:
   * 1. Embed query via fastembed (~20ms warm)
   * 2. Parallel semantic search (Qdrant) + keyword search (SQLite)
   * 3. Build recency list from combined results
   * 4. RRF fusion with tier weights
   * 5. Token-budgeted markdown assembly
   *
   * @param {string} query - Search query text
   * @param {object} [options]
   * @param {number} [options.budget] - Token budget (default from constructor)
   * @param {number} [options.threshold] - Qdrant score threshold (default from constructor)
   * @param {object[]} [options.candidates] - unsaved entities retrieved as if the KB held
   *   them (see `_candidateHits`); `meta.candidates` reports which were injected
   * @returns {Promise<{ markdown: string, meta: { query: string, budget: number, results_count: number, latency_ms: number } }>}
   */
  async retrieve(query, options = {}) {
    const { budget = this.defaultBudget, threshold = this.scoreThreshold, context = null, taskId = null } = options;
    // T6 team filter: the project ids the caller's teams cover (resolved by the
    // route via lib/teams/scope.mjs). null = no filter. Only knowledge learned
    // in one of these projects may be injected — a hard filter, not a boost.
    const projects = Array.isArray(options.projects) ? options.projects : null;

    // An experiment cell's id is '<exp>--<variant>--rN' (a bare session UUID never contains
    // '--'). For those, suppress the task-agnostic Working Memory scaffold entirely — in a
    // sandbox it is the wrong project's context and is exactly what made heavy-harness agents
    // narrate the scaffold instead of doing the task. Interactive sessions (UUID) keep WM.
    const isExperiment = /--/.test(String(taskId || ''));

    // Ensure initialized
    if (!this._initialized) {
      await this.initialize();
    }

    // Step 0: Build working memory (fail-open, per D-03). Skipped for experiment cells — the
    // scaffold is suppressed for them regardless, and this also avoids the VKB round-trip.
    const wm = isExperiment
      ? { markdown: '', tokens: 0 }
      : await buildWorkingMemory(this.codingRoot, {
        store: this.kmStoreGetter ? this.kmStoreGetter() : null,
        projects,
        // The session's own repo for STATE.md — obs-api serves every repo.
        ...(context?.cwd ? { projectRoot: repoRootOf(context.cwd) } : {}),
      });
    // The caller's budget governs. This used to read `Math.min(budget - wm.tokens, 700)`,
    // and that 700 was a LITERAL — so a caller asking for 3,000 silently received 700 and
    // the obvious remedy for "give the block more room" was a no-op. Measured before the
    // fix: three probe queries against a nominal 1,000-token budget returned tokens_used
    // 675 / 670 / 689, i.e. pinned against the hidden ceiling, not against the budget.
    const semanticBudget = budget - wm.tokens;
    // Ensure at least 100 tokens for semantic results even if WM overshoots
    const effectiveSemanticBudget = Math.max(semanticBudget, 100);

    // Step 1: Embed query
    const vector = await this.embeddingService.embedOne(query);

    // Step 2: Parallel semantic + keyword search. Candidates (unsaved entities) join both:
    // scored against the query vector as their Qdrant point would be, and scanned by keyword
    // search as if the store held them. A candidate with a stored entity's id replaces it.
    const cand = await this._candidateHits(options.candidates, vector, threshold);
    const [semanticResults, keywordHits] = await Promise.all([
      this._semanticSearch(vector, 20, threshold, projects)
        .then((sem) => (cand.byPoint.size ? [...sem.filter((r) => !cand.byPoint.has(String(r.id))), ...cand.semantic] : sem)),
      this._keywordSearch(query, projects, cand.entities),
    ]).then(([sem, kw]) => (projects ? [onlyProjects(sem, projects), onlyProjects(kw, projects)] : [sem, kw]));

    // Step 3: Build recency list from combined unique results
    const recencyResults = buildRecencyList([...semanticResults, ...keywordHits]);

    // Step 4: RRF fusion (with optional per-agent profile multipliers, D-04)
    let agentProfile = null;
    if (context?.agent) {
      const profiles = loadAgentProfiles();
      agentProfile = profiles[context.agent] || null;
    }
    const fused = rrfFuse([semanticResults, keywordHits, recencyResults], 60, agentProfile);

    // Step 4.5: Context-aware relevance boosting (D-09)
    if (context) {
      this._applyContextBoost(fused, context);
    }

    // Step 4.6: Topic-relevance demotion — penalize results whose topic/theme
    // doesn't overlap with query keywords. MiniLM-L6-v2 cosine similarities
    // cluster at 0.75-0.82 for single-project docs, so vector similarity alone
    // cannot discriminate topics. This step uses keyword overlap as a proxy.
    this._applyTopicRelevance(fused, query);

    // Step 4.65: IDF relevance floor. Drop items sharing NO discriminating keyword with the query
    // (_relevanceWeight === 0: no overlap, or only terms present in EVERY candidate). IDF governs
    // RANK (rare-term matches rise); this floor is intentionally lenient because the LLM judge
    // below — not this heuristic — is the precision gate. Unannotated items (no rrfScore, or a
    // keyword-less query) are KEPT (fail-open).
    // Selection funnel (see `trace` in the return value). Each stage records how many
    // candidates went in, how many came out, and WHICH were dropped — the answer to
    // "why was this injected, and why was that not?". Assembled as we go because the
    // stages mutate `relevant` in place and the intermediate sets are otherwise lost.
    const stages = [];
    const stage = (name, before, after, note) => {
      const kept = new Set(after.map((r) => String(r.id)));
      const dropped = before.filter((r) => !kept.has(String(r.id)));
      for (const r of dropped) if (cand.byPoint.has(String(r.id))) cand.droppedAt.set(String(r.id), name);
      stages.push({
        name,
        in: before.length,
        out: after.length,
        ...listDropped(dropped),
        ...(note ? { note } : {}),
      });
    };

    const afterFloor = fused.filter((r) => r._relevanceWeight === undefined || r._relevanceWeight > 0);
    stage('idf-floor', fused, afterFloor,
      'dropped: shares no discriminating keyword with the query');
    let relevant = afterFloor;

    // Step 4.66: Structural tier gate, now applied to EVERY caller (was experiment-cells-only).
    // Keeps curated know-how (insights + kg_entities) and drops episodic digests/observations —
    // those are the upstream precursors the insight tier already distils, at ~15:1 volume, so
    // spending budget on them buys repetition rather than knowledge. (Self-reference /
    // benchmark-meta exclusion is handled semantically by the LLM judge below, so the old fixed
    // EXPERIMENT_META_RE regex is gone.)
    {
      const gated = relevant.filter((r) => CURATED_TIERS.has(r.tier));
      stage('tier-gate', relevant, gated,
        'curated know-how tiers only (insights + kg_entities); digests/observations are their upstream precursors');
      relevant = gated;
    }

    // Step 4.7: Trust rerank and floor (KM roadmap P5). Each candidate is
    // mapped to its km-core entity; its trust (metadata.trust, written by the
    // gate and the nightly recompute — or computed now when the entity has
    // none yet) scales rrfScore by 0.5 + 0.5·trust, and anything below
    // TRUST_FLOOR (0.35) is dropped. This replaces the insight-only
    // verification-ratio rerank: verification is one of trust's components,
    // and kg_entities are now ranked too. Each resolved candidate also gets
    // its cite + source line for the injected block. Fails open: an
    // unresolved candidate keeps its score and is injected without a cite.
    // A candidate the store does not hold is a stale index point (its entity
    // was deleted or merged since it was embedded): dropped, so every
    // injected item carries a cite that resolves.
    // A candidate is its own entity: the resolver skips results that already carry one, so
    // it is ranked at the trust it would have and is not dropped as a stale index point.
    for (const r of relevant) {
      const e = cand.byPoint.get(String(r.id));
      if (e) r._entity = e;
    }
    await this._applyTrustRerank(relevant);
    {
      const inKb = relevant.filter((r) => !r._stale);
      stage('in-kb', relevant, inKb, 'dropped: stale index point — the entity is no longer in the KB');
      // An archived insight (rolled up into a parent, or auto-archived after its claims
      // stopped resolving) keeps its Qdrant point and its entity, so it passes in-kb.
      // Its replacement is the thing to inject.
      const current = inKb.filter((r) => !r._entity?.metadata?.archivedAt);
      stage('not-archived', inKb, current, 'dropped: archived (rolled up or superseded)');
      // Personal items (metadata.private) stay in the store for their owner but are
      // never injected into an agent's prompt, whatever the project scope.
      const shareable = current.filter((r) => r._entity?.metadata?.private !== true);
      stage('not-private', current, shareable, 'dropped: marked private (personal, not project knowledge)');
      // A topic insight that became evidence for a key insight (metadata.evidenceFor,
      // written when the subsystem's key insight was built) yields to that key insight
      // when both are candidates: the key insight is its current, curated form. Without
      // its key insight in the running, evidence stays injectable — a close match on a
      // detail the key insight does not carry.
      const keyIds = new Set(shareable.filter((r) => r._entity?.metadata?.keyInsight === true).map((r) => String(r._entity.id ?? r.id)));
      const notShadowed = shareable.filter((r) => !keyIds.has(String(r._entity?.metadata?.evidenceFor ?? '')));
      stage('key-over-evidence', shareable, notShadowed, 'dropped: evidence for a key insight that is also a candidate');
      const trusted = notShadowed.filter((r) => typeof r._trust !== 'number' || r._trust >= TRUST_FLOOR);
      stage('trust-floor', notShadowed, trusted, `dropped: trust below ${TRUST_FLOOR}`);
      relevant = trusted;
    }

    relevant.sort((a, b) => b.rrfScore - a.rrfScore);

    // Step 4.8: LLM relevance judge (precision gate, applied everywhere). The cheap hybrid + IDF
    // pass has good recall but can't tell "shares a generic word" from "genuinely useful for THIS
    // task" — so a batched LLM call over the top-K survivors keeps only the items that actually
    // help accomplish `query`. This replaces the brittle fixed-keyword exclusion and generalizes
    // to any task/benchmark. FAIL-OPEN: judgeRelevance returns its input unchanged on any proxy
    // error/timeout/unparseable response, so a proxy outage degrades to the IDF-floored set —
    // never to empty, never blocking. Cached per (query, candidate-ids). Only the top-K are judged
    // (that is all the token budget can hold); the tail is dropped, which is the IDF trim.
    // Only the top-K reach the judge; the tail is dropped here, not by the judge.
    const judgePool = relevant.slice(0, JUDGE_TOP_K);
    stage('judge-topk', relevant, judgePool,
      `only the top ${JUDGE_TOP_K} fit the token budget — the tail is trimmed before judging`);

    let judgeOutcome = null;
    if (options.judge === false) {
      relevant = judgePool;
      judgeOutcome = 'skipped';
    } else relevant = await this._judge(query, judgePool, {
      // Experiment cells are batch measurements: give the judge a generous cap so a cold/contended
      // proxy usually completes, AND fail CLOSED (inject nothing) if it still can't — "judge-
      // confirmed know-how, or nothing". Interactive stays tight and fails OPEN to the IDF set so
      // the operator is neither delayed nor left with nothing useful.
      timeoutMs: isExperiment ? 10000 : 2500,
      failClosed: isExperiment,
      log: (m) => process.stderr.write(m),
      onTrace: (info) => { judgeOutcome = info.outcome; },
    });
    // The judge reports kept/dropped ids but no per-item reason — see judgeRelevance's
    // onTrace docblock for why asking it to explain would cost injection quality.
    stage('judge', judgePool, relevant,
      judgeOutcome === 'fail-open' ? 'judge unavailable — failed OPEN, kept the heuristic set'
      : judgeOutcome === 'fail-closed' ? 'judge unavailable — failed CLOSED, injected nothing'
      : judgeOutcome === 'cache' ? 'judge verdict served from cache'
      : judgeOutcome === 'skipped' ? 'judge skipped by the caller (judge: false)'
      : 'dropped: not genuinely useful for this task');

    // Step 5: Token-budgeted markdown assembly (semantic budget after WM). Assembled over the
    // judged set so the Phase-B `items` capture also reflects only genuinely-useful items.
    const { markdown, tokensUsed, items, skipped } = assembleBudgetedMarkdown(relevant, effectiveSemanticBudget);
    // Assembly drops for three distinct reasons; keep them distinguishable in the funnel.
    for (const r of skipped || []) if (cand.byPoint.has(String(r?.id))) cand.droppedAt.set(String(r.id), `assembly: ${r.reason}`);
    const assemblyDrops = [...(skipped || [])].sort((a, b) => (b?.rrfScore ?? -Infinity) - (a?.rrfScore ?? -Infinity));
    stages.push({
      name: 'assembly',
      in: relevant.length,
      out: items.length,
      dropped: assemblyDrops.slice(0, TRACE_MAX_DROPPED).map((s) => ({ ...describeCandidate(s), reason: s.reason })),
      dropped_total: assemblyDrops.length,
      note: `tier caps, content dedup and the ${effectiveSemanticBudget}-token budget`,
    });

    // Combine: working-memory prefix + semantic results. WM is included ONLY when at least one
    // relevant item survived the floor AND this is not an experiment cell. With zero survivors
    // `markdown` is '' → finalMarkdown '' → the hooks' `results_count === 0` gate injects nothing.
    const includeWM = relevant.length > 0 && !!wm.markdown && !isExperiment;
    const finalMarkdown = includeWM ? wm.markdown + '\n\n' + markdown : markdown;
    const wmTokens = includeWM ? wm.tokens : 0;

    // Return D-06 response shape (latency_ms set by caller). `results_count` is the SURVIVOR
    // count (post-floor), NOT the raw candidate count — that is what the hooks gate injection on.
    // `items` (Phase B) is the structured subset actually injected — each with its rrfScore/score
    // — so a caller can persist a per-item capture the dashboard renders as scored cards.
    //
    // `trace` is the selection funnel: every stage's in/out counts plus the items it
    // dropped and why. It is what turns "here is what was injected" into "here is what
    // was injected AND why nothing else was" — including the case where NOTHING was
    // injected, which the capture used to discard silently. Purely additive: existing
    // callers (retrieval-client.js and all four agent adapters) ignore it.
    return {
      markdown: finalMarkdown,
      items,
      trace: {
        candidates: { semantic: semanticResults.length, keyword: keywordHits.length, fused: fused.length },
        stages,
        injected: items.length,
        tokens_used: wmTokens + tokensUsed,
        budget: effectiveSemanticBudget,
        working_memory_included: includeWM,
        judge_outcome: judgeOutcome,
      },
      meta: {
        query,
        budget,
        results_count: relevant.length,
        tokens_used: wmTokens + tokensUsed,
        working_memory_tokens: wmTokens,
        latency_ms: 0,
        ...(options.teams ? { teams: options.teams } : {}),
        ...(projects ? { projects } : {}),
        ...(cand.byPoint.size ? { candidates: candidateReport(cand, semanticResults, keywordHits, items) } : {}),
      },
    };
  }

  /**
   * Unsaved entities as retrieval candidates (`options.candidates`). Each is
   * embedded from the text the backfill would embed (an Insight's summary, any
   * other entity's name and description) and scored against the query vector
   * with Qdrant's metric (cosine); at or above `threshold` it is a semantic hit
   * with its point's payload. Keyword search gets the entities themselves.
   *
   * @returns {Promise<{semantic: object[], entities: object[], byPoint: Map<string, object>}>}
   */
  async _candidateHits(candidates, vector, threshold) {
    const out = { semantic: [], entities: [], byPoint: new Map(), scores: new Map(), droppedAt: new Map() };
    if (!Array.isArray(candidates) || !candidates.length) return out;
    for (const e of candidates.slice(0, MAX_CANDIDATES)) {
      if (!e?.id || !e.entityType) continue;
      const doc = docOf(String(e.id), e);
      if (!doc) continue;
      out.entities.push(e);
      out.byPoint.set(String(doc.id), e);
      const text = doc.tier === 'insights' ? (e.metadata?.summary || e.description) : `${e.name ?? e.id}\n${e.description ?? ''}`;
      const score = cosine(vector, await this.embeddingService.embedOne(String(text)));
      out.scores.set(String(doc.id), score);
      if (score >= threshold) {
        out.semantic.push({ id: doc.id, score, payload: doc.payload(), tier: doc.tier, tierWeight: TIER_WEIGHTS[doc.tier] });
      }
    }
    return out;
  }

  /**
   * Search all 4 Qdrant collections in parallel.
   *
   * Each collection is searched independently with graceful degradation:
   * if a collection fails, it returns [] and other collections still contribute.
   * Limits to 20 results per collection (80 max total) per T-29-02.
   *
   * @param {number[]} queryVector - 384-dim embedding vector
   * @param {number} limit - Max results per collection
   * @param {number} threshold - Minimum similarity score (D-04)
   * @returns {Promise<Array<object>>} Flattened results with tier and tierWeight
   */
  async _semanticSearch(queryVector, limit = 20, threshold = 0.75, projects = null) {
    // A payload filter, so the per-collection `limit` is spent on the team's
    // own points rather than filled with other teams' and then emptied.
    // Exact match in Qdrant, so both spellings are offered; onlyProjects()
    // re-checks case-insensitively afterwards.
    const filter = projects
      ? { must: [{ key: 'project', match: { any: [...new Set(projects.flatMap((p) => [p, String(p).toLowerCase()]))] } }] }
      : undefined;
    const results = await Promise.all(
      COLLECTIONS.map((collection) =>
        this.qdrantClient
          .search(collection, {
            vector: queryVector,
            limit,
            score_threshold: threshold,
            with_payload: true,
            with_vector: false,
            ...(filter ? { filter } : {}),
          })
          .then((points) =>
            points.map((p) => ({
              id: p.id,
              score: p.score,
              payload: p.payload,
              tier: collection,
              tierWeight: TIER_WEIGHTS[collection],
            }))
          )
          .catch((err) => {
            process.stderr.write(
              `[RetrievalService] Qdrant search failed (${collection}): ${err.message}\n`
            );
            return []; // graceful degradation (T-29-04)
          })
      )
    );
    return results.flat();
  }

  /**
   * Apply context-based score boosting to fused results.
   *
   * Boosts are cumulative:
   * - project match: 1.15x
   * - cwd path segment match: 1.10x
   * - recent_files basename match: 1.20x
   *
   * @param {Array<object>} results - Fused results with rrfScore
   * @param {object} context - { project, cwd, recent_files }
   */
  _applyContextBoost(results, context) {
    if (!context || typeof context !== 'object') return;

    const project = context.project ? context.project.toLowerCase() : null;

    // Extract last 2 path components from cwd (e.g. "/Users/x/Agentic/coding" -> "agentic/coding")
    let cwdSegment = null;
    if (context.cwd && typeof context.cwd === 'string') {
      const parts = context.cwd.split('/').filter(Boolean);
      cwdSegment = parts.slice(-2).join('/').toLowerCase();
    }

    // Extract basenames from recent_files
    const recentBasenames = Array.isArray(context.recent_files)
      ? context.recent_files.map((f) => {
          const segments = f.split('/');
          return segments[segments.length - 1].toLowerCase();
        })
      : [];

    for (const result of results) {
      if (!result.rrfScore) continue;

      const text = this._extractSearchableText(result).toLowerCase();

      // Project filtering. Three signals, in decreasing trust:
      //   1. payload.project — populated by the consolidator; an exact label.
      //   2. payload.source — older signal that often contains the project name.
      //   3. plain-text match — fuzziest, only used as a tiebreaker.
      // When payload.project is present, treat it as authoritative:
      //   - same project  → +1.15x
      //   - 'unknown'     → no change (could belong to either)
      //   - other project → 0.5x (still visible but heavily demoted)
      // When the payload has no project label at all we fall back to the
      // older soft-match path so legacy rows still benefit from a small
      // boost on substring matches.
      if (project) {
        const payloadProjectRaw = (result.payload?.project || '').toLowerCase();
        if (payloadProjectRaw) {
          if (payloadProjectRaw === project) {
            result.rrfScore *= 1.15;
          } else if (payloadProjectRaw !== 'unknown') {
            result.rrfScore *= 0.5;
          }
        } else {
          const payloadSource = (result.payload?.source || '').toLowerCase();
          if (payloadSource.includes(project) || text.includes(project)) {
            result.rrfScore *= 1.15;
          }
        }
      }

      // CWD path segment match
      if (cwdSegment && text.includes(cwdSegment)) {
        result.rrfScore *= 1.10;
      }

      // Recent files basename match
      if (recentBasenames.length > 0) {
        for (const basename of recentBasenames) {
          if (basename && text.includes(basename)) {
            result.rrfScore *= 1.20;
            break; // Only boost once for recent_files
          }
        }
      }
    }
  }

  /**
   * Trust rerank (KM roadmap P5): resolve each candidate to its km-core
   * entity and scale rrfScore by 0.5 + 0.5·trust. Sets `_trust` (the score)
   * and `cite` / `citeSource` (for the injected block) on resolved
   * candidates. Trust comes from `metadata.trust` (stored by the curation
   * gate and the nightly recompute), else is computed now. A curated-tier
   * candidate the store does not hold gets `_stale` (dropped by the caller);
   * with no store, or on a lookup error, candidates pass through unchanged.
   *
   * @param {Array<object>} results - Fused results with rrfScore
   * @returns {Promise<void>}
   */
  async _applyTrustRerank(results) {
    if (!Array.isArray(results) || results.length === 0) return;
    const asked = await this._resolver.resolve(results);
    const now = new Date();
    for (const r of results) {
      const e = r._entity;
      if (!e) {
        if (asked && !r._lookupFailed && (r.tier === 'insights' || r.tier === 'kg_entities')) r._stale = true;
        continue;
      }
      const trust = storedTrust(e) ?? computeTrust(e, { now });
      r._trust = trust.score;
      r.cite = citeOf('coding', e.entityType, e.id);
      r.citeSource = sourceOf(e);
      if (typeof r.rrfScore === 'number') r.rrfScore *= 0.5 + 0.5 * trust.score;
    }
  }

  /**
   * Extract searchable text from a result's payload for context matching.
   *
   * @param {object} result - A fused result with payload
   * @returns {string} Concatenated searchable text
   */
  _extractSearchableText(result) {
    const payload = result.payload || {};
    const parts = [
      payload.text || '',
      payload.title || '',
      payload.content || '',
      payload.source || '',
      payload.project || '',
    ];
    return parts.join(' ');
  }

  /**
   * Boost or demote results based on query-keyword overlap with their topic
   * and summary, plus an additional exact-token boost for "topic-name" matches.
   *
   * MiniLM-L6-v2 cosine similarities cluster 0.75-0.82 for same-project docs,
   * so vector similarity alone cannot reliably discriminate topics within the
   * corpus. Two compensating signals are applied:
   *
   *   1. Substring overlap (broad signal): counts query words appearing as
   *      substrings of the result's topic/theme/summary_preview. "status" in
   *      "statusline" counts. Bands push boosts/demotes hard enough to cover
   *      the typical 3× raw-RRF gap between a noisy top hit and the truly
   *      relevant result.
   *
   *   2. Exact-token overlap (strong signal, NEW): counts query words that
   *      appear AS WHOLE TOKENS in the topic field (split on non-alphanumerics).
   *      A query like "drift on the statusline" matching the topic "Tmux
   *      Statusline Renderer" exactly on "statusline" is a near-certain
   *      relevance signal — far stronger than a substring hit.
   *
   * Compounding the two ensures that an item with strong substring overlap
   * AND a topic-name token match (e.g. "Tmux Statusline Renderer" for a
   * statusline question) reliably outscores items with high raw embedding
   * similarity but no topical relevance (e.g. "Observations Pipeline" for the
   * same query).
   *
   * @param {Array<object>} results - Fused results with rrfScore
   * @param {string} query - Original search query (may include [context: ...])
   */
  _applyTopicRelevance(results, query) {
    if (!query || !results.length) return;

    // Meaningful words of the query (3+ chars, no stop words) — the same
    // tokenizer keyword search uses.
    const queryWords = queryTerms(query);

    if (queryWords.size === 0) return;

    // Text extractors shared by the IDF pre-pass and the scoring loop.
    const topicTextOf = (p) => [p.topic || '', p.theme || '', p.summary_preview || ''].join(' ').toLowerCase();
    const topicTokensOf = (p) => new Set(
      ((p.topic || '') + ' ' + (p.theme || '')).toLowerCase().split(/[^a-z0-9]+/).filter(Boolean),
    );

    // IDF over the CANDIDATE POOL (no external corpus needed): df = how many candidates a query
    // term appears in; idf = log((N+1)/(df+1)). A generic word present in most candidates
    // ("root", "function", "create") → idf≈0 and stops driving relevance; a rare, discriminating
    // word ("fizzbuzz", "statusline", "ETM") → high idf and dominates. This is what fixes the
    // keyword-overlap leak WITHOUT any fixed word list. Only results with an rrfScore participate.
    const scored = results.filter((r) => r.rrfScore);
    const N = scored.length;
    const df = new Map();
    for (const w of queryWords) df.set(w, 0);
    for (const result of scored) {
      const hay = topicTextOf(result.payload || {});
      for (const w of queryWords) if (hay.includes(w)) df.set(w, df.get(w) + 1);
    }
    // Floor each term's idf at a small epsilon so ANY genuine overlap keeps the item alive for the
    // LLM judge (the judge, not this heuristic, is the precision gate) while idf still governs RANK.
    const idf = (w) => Math.max(Math.log((N + 1) / ((df.get(w) || 0) + 1)), 0.05);

    for (const result of scored) {
      const p = result.payload || {};
      const topicText = topicTextOf(p);
      const topicTokens = topicTokensOf(p);

      // IDF-weighted relevance: sum idf of substring-overlapping terms, plus a half-idf bonus for
      // exact topic-TOKEN matches (a title-word hit is the strongest signal short of the LLM).
      let weight = 0;
      for (const word of queryWords) {
        if (topicText.includes(word)) weight += idf(word);
        if (topicTokens.has(word)) weight += idf(word) * 0.5;
      }

      // Rank multiplier: no overlap → 0.30× hard demote (floored out below); otherwise scale with
      // the idf weight (capped) so rare-term matches outrank generic-word coincidences and land in
      // the top-K handed to the judge.
      const multiplier = weight <= 0 ? 0.30 : Math.min(0.5 + weight, 6);
      result.rrfScore *= multiplier;

      // Annotate for the relevance floor in retrieve(). weight === 0 ⇒ no query term overlaps at
      // all (or only terms present in EVERY candidate) ⇒ drop. Unscored results (no rrfScore) stay
      // unannotated ⇒ kept (fail-open).
      result._relevanceWeight = weight;
    }
  }

  /**
   * Keyword search over the live km-core store (keyword-search.js). Items
   * carry the Qdrant point id of the same entity, so a keyword hit and a
   * vector hit fuse into one RRF entry.
   *
   * @param {string} query - Search query text
   * @param {string[]|null} [projects] - T6 team filter, applied before the per-tier limit
   * @returns {Array<object>} Ranked results with tier and tierWeight
   */
  _keywordSearch(query, projects = null, extra = []) {
    const store = this.kmStoreGetter ? this.kmStoreGetter() : null;
    if (!store) return [];

    try {
      return this.keywordSearch.search(store, query, { projects, extra }).map((item) => ({
        ...item,
        tierWeight: TIER_WEIGHTS[item.tier] ?? 1.0,
      }));
    } catch (err) {
      process.stderr.write(`[RetrievalService] Keyword search failed: ${err.message}\n`);
      return [];
    }
  }
}

/**
 * Keep candidates learned in one of `projects` (case-insensitive) — the hard
 * team filter, applied to every source whatever the backend did. A candidate
 * with no project at all belongs to no team and is dropped.
 */
export function onlyProjects(candidates, projects) {
  const want = new Set(projects.map((p) => String(p).toLowerCase()));
  return candidates.filter((c) => {
    const p = c?.payload?.project ?? c?.project ?? c?.payload?.team ?? null;
    return p !== null && p !== undefined && want.has(String(p).toLowerCase());
  });
}

/** At most this many candidates per request (each costs an embedding). */
export const MAX_CANDIDATES = 5;

function cosine(a, b) {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

/**
 * Per candidate: its similarity to the query, whether each search found it,
 * the funnel stage that dropped it (if one did), and whether it was injected.
 */
function candidateReport(cand, semanticResults, keywordHits, items) {
  const injected = new Set(items.map((i) => String(i.id)));
  return [...cand.byPoint.entries()].map(([point, e]) => {
    const found = semanticResults.some((r) => String(r.id) === point) || keywordHits.some((r) => String(r.id) === point);
    const droppedAt = cand.droppedAt.get(point) ?? (found ? null : 'search: neither search found it');
    const rank = items.findIndex((i) => String(i.id) === point);
    return {
      id: e.id,
      point,
      similarity: Number((cand.scores.get(point) ?? 0).toFixed(3)),
      semantic: semanticResults.some((r) => String(r.id) === point),
      keyword: keywordHits.some((r) => String(r.id) === point),
      injected: injected.has(point),
      rank: rank < 0 ? null : rank + 1,
      droppedAt,
    };
  });
}

/** Singleton instance for shared use across requests. */
let instance = null;

/**
 * Get or create the singleton RetrievalService instance.
 *
 * @param {object} [options] - Options passed to constructor on first call
 * @returns {RetrievalService}
 */
export function getRetrievalService(options) {
  if (!instance) instance = new RetrievalService(options);
  return instance;
}
