# KB embedding fine-tune — scope

Domain-adapt the knowledge-base retrieval embedding. The KB's retrieval is a
keyword + vector hybrid; the vector half is the part a better embedding model
improves. This scope covers the **contrastive embedding fine-tune** (the
practical route to the "JEPA-like" representation benefit for text — see the
research notes; the full masked-feature-prediction / latent-predictor variant is
a separate, research-grade item).

Status: scope only. No code written yet.

## What we're trying to improve, and how we'll know

Retrieval is what agents and `/kb` use to find the right entity for a query.
Today the vector half of that is a **general-purpose** encoder, not tuned to
our KB. The win we want: for a query, the KB entity that the graph says is the
answer ranks higher.

Two measuring sticks, used for different jobs:

| Stick | Measures | Role |
|---|---|---|
| **Retrieval-recall benchmark** (new) | the embedding model directly: query → target entity, recall@k / MRR in Qdrant | the differentiator — is the new model actually better at ranking KB entities? |
| **`kb-eval`** (existing, `scripts/kb-eval.mjs`) | end-to-end: `/api/retrieve` → answer, 60 coding scenarios | the guard — no regression after cutover. Note it currently **saturates at passRate 1.0**, so it cannot discriminate; it only protects. |

kgbench is **not** the measuring stick here — it benchmarks *code* retrieval
arms (grep/graphify/codegraph/hybrid), not KB embedding retrieval.

## The baseline (measured, 2026-12-21)

- Encoder: `all-MiniLM-L6-V2`, **384-d**, via km-core `FastembedEmbeddingClient`
  (fastembed/flag-embedding, ONNX, CPU). Pinned by decision **D-52c**.
- Qdrant (`coding-qdrant`, `:6333`): 384-d collections —

  | collection | points |
  |---|---|
  | `observations` | 21,396 |
  | `digests` | 10,635 |
  | `kg_entities` | 9,972 |
  | `insights` | 3,027 |

- Retrieval: keyword + vector, RRF fusion, threshold `0.75`, budget `3000`.
- Knowledge volume: ~19.5k entities / ~23M chars ≈ **5.5–6M tokens**
  (11.5k obs, 7.5k digests, 2.1k insights).

## The one decision that shapes everything: keep 384-d or change the base

| | **A — fine-tune in place** (all-MiniLM-L6-V2, 384-d) | **B — adopt a stronger base** (BGE-M3, 1024-d) |
|---|---|---|
| Effort | low: same dim, drop-in | higher: dim change |
| Reindex | **no** Qdrant reindex | **full reindex** of 4 collections (~45k pts) |
| km-core change | none (still D-52c model) | new `EmbeddingClient` path + config + D-52c amendment |
| Hybrid threshold | 0.75 likely still ok | must **re-tune** (different score scale) |
| Expected ceiling | modest — weak base, small data | higher — strong pretrained retrieval base + domain adapt |

**Recommendation: B (BGE-M3, 568M, 1024-d).** Rationale: with only ~23k pairs,
fine-tuning a weak base recovers little; a strong pretrained retrieval base
plus domain adaptation is where the gain is. The reindex is one-shot and cheap
(45k short texts, minutes on one GPU). BGE-M3 is the right size — a 7B base
(E5-mistral/GTE-Qwen2) overfits on this data and trains slower on one card.

If B's reindex/config cost is unacceptable, fall back to A as a lower-ceiling
quick win. Decide before building the training config.

## Data prep — mine pairs from the Dolt graph, don't hand-label

The KB's own relations are the natural positive pairs. From `knowledge`:

| Relation | Count | Pair |
|---|---|---|
| `derivedFrom` | 16,000 | observation ↔ its digest |
| `synthesizedFrom` | 7,062 | digest ↔ its insight |

≈ **23k positive pairs**, no annotation needed.

- **Anchors**: the higher node (digest theme+summary, insight topic+summary) is
  the "query"; its sources are the positives. Train both directions.
- **Split**: hold out ~500–1,000 pairs (stratified by class) for the recall
  benchmark; train on the rest. Never let a held-out pair's entities appear in
  the train set.
- **Negatives**: in-batch negatives are the default. Add **hard negatives** —
  for each anchor, mine the current MiniLM's top-k non-positive neighbours
  (same project, nearby dates) — these are what a domain adapt most improves.
- **Filter**: drop entities with very short/empty descriptions; truncate to the
  base's window (BGE-M3 is 8192, so effectively none drop); keep PII/redaction
  behaviour identical to the existing index.

Output: a JSONL of `{ anchor, positives[], negatives[] }` + a separate
held-out `{ query, targetId }` set.

## Training — one turing node, one GPU

- **Node**: one `turing` node, **1× RTX PRO 4500 32 GiB** (sm_120), bf16. Fits
  comfortably (568M base). The 1 Gb/s network means single-node training — fine
  at this scale. Access: `ssh` as the `workshop` account (no key), per the
  fine-tuning cluster notes; **not** the `hga-qlora` LLM image — we need a
  separate container with `torch` + `sentence-transformers`.
- **Objective**: contrastive (`MultipleNegativesRankingLoss` /
  `ContrastiveLoss` with hard negatives). Standard recipe — this is where it
  differs from a JEPA (which would use masked-feature-prediction on latents).
- **Config (starting point)**:

  | | |
  |---|---|
  | base | `BAAI/bge-m3` |
  | batch | 32–64 (scale to fill 32 GiB) |
  | epochs | 1–3 (small data — watch val loss for overfit) |
  | lr | 2e-5 warm-started, cosine decay |
  | max length | 512 (texts are short; saves VRAM/time) |
  | precision | bf16 |
  | output | LoRA or full — full is fine at 568M on 32 GiB |

  With ~23k pairs this is **hours**, not days. One card, one job, port 8080.
- **Checkpoints** every epoch; pick by held-out val (cosine sim of positives vs
  in-batch negatives), not train loss.

## Integration & cutover (only after the offline eval says "go")

1. New `EmbeddingClient` in km-core for the fine-tuned BGE-M3 (GPU or ONNX CPU
   inference) — or serve a small embedding endpoint the `embeddingService` can
   point at.
2. New Qdrant collection set (1024-d) or a versioned reindex; backfill all
   ~45k points with the new encoder.
3. **Shadow**: run new index alongside old, log rank deltas on the held-out set
   and a live traffic sample before switching the route.
4. Re-tune the RRF threshold (0.75 is specific to the old score scale).
5. Switch, then run `kb-eval gate coding` as the regression guard.

## Risks / unknowns

- **Score-scale shift** between MiniLM and BGE-M3 changes the hybrid's
  threshold and RRF balance — the biggest integration risk, not the training.
- **23k pairs is small.** Risk the fine-tune overfits or barely moves; the
  held-out recall benchmark is what decides. If it barely beats the pretrained
  BGE-M3 *without* fine-tuning, the honest result is "just swap the base" (skip
  the fine-tune) — still a win, cheaper.
- **A/B is not a drop-in** — budget the reindex + km-core config + threshold
  work; it's likely more effort than the training itself.
- **Eval is currently saturated** — the new recall benchmark must be built
  before training, or we can't measure the gain.

## Suggested build order

1. **Recall benchmark + baseline** — mine held-out pairs, score current MiniLM
   in Qdrant, record recall@5/@20 + MRR. (Needed first; nothing else is
   measurable without it.)
2. **Data prep** — mine the 23k pairs + hard negatives, split, emit JSONL.
3. **Decision gate** — confirm B (BGE-M3) vs A with the baseline numbers.
4. **Training config + image** — container, config, one-node run.
5. **Offline eval** — new model vs baseline on the held-out set. Go/no-go.
6. **Integration + cutover** — client, reindex, shadow, threshold, `kb-eval` guard.

Rough effort: steps 1–2 a day or two each; step 4 a day (mostly waiting on the
GPU); step 6 the largest block. One turing node end to end; no multi-GPU.

## Result of the decision test (2026-12-22) — verdict: don't fine-tune, don't swap yet

`uv run scripts/kb-embedding-recall.py` (read-only; answer key = digest→observation
and insight→digest lineage; 500 queries each; corpus = the obs-api export).
`hit@80` = at least one true source in the live retriever's 80-candidate semantic pool.

| task | MiniLM hit@80 | BGE-M3 hit@80 | MiniLM MRR | BGE-M3 MRR |
|---|---|---|---|---|
| digest theme → observations | 0.944 | 0.978 | 0.569 | 0.704 |
| digest summary → observations | 0.996 | 0.998 | 0.895 | 0.954 |
| insight topic → digests | 0.778 | 0.802 | 0.397 | 0.427 |
| insight summary → digests | 0.944 | 0.966 | 0.733 | 0.819 |

- The candidate pool is already found: MiniLM ≥ 0.94 on 3 of 4 tasks; BGE-M3 adds 0.2–3.4 points.
- BGE-M3 ranks better (MRR +0.06–0.14), but ranks inside the pool are re-decided by RRF, gates and the judge.
- The one weak task (insight topic) is weak for both models (80/500 missed by both) — the
  short abstract topic vs 7 broad sources, not the encoder.
- Cost: BGE-M3 embedded the corpus 16× slower (529 s vs 32 s on an M3 Pro), 1024-d.
- A fine-tune would be trained on these very links, so this test can't fairly judge one.

Revisit if: retrieval captures show misses whose target is absent from the semantic pool,
or a KB-scale embedding regression appears.
