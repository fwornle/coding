# KM roadmap adapted from AWS Context

Design and implementation plan (formerly GSD phases 89–94). Shared doc (diagrams, comments): https://claude.ai/artifact/Y5UrvqZzHRt5BYzhedVCWP

AWS Context (GA 2026-12-01) runs one governed graph behind one agent-facing read path. Its feedback and evaluation loop is closed: every change is a changeset gated by a curation policy (apply / hold for review / discard); agents use MCP tools (Search, Traverse, AgenticRetrieve, ExecuteSql); `PutTrace` feeds gap mining; evaluation scenarios run before and after each change; every answer cites its sources. Our stack has most of the parts in km-core, but they are split up and partly open-loop.

| Problem today | AWS Context pattern | Phase |
| --- | --- | --- |
| 19 files in coding and 8 in OKM call `putEntity` / `batch` directly; 27% of insights were near-duplicates (May 2026 audit) | Changesets + curation policy | 89 |
| OKB has no agent consumer; the Coding KB reaches agents only through hook injection | MCP tools: search, traverse, retrieve | 90 |
| Observations record what happened, not what was missing; `.data/retrieval-captures/` is never analysed | `PutTrace` → gap mining → proposals | 91 |
| kgbench coding-v1 scores 1.00 in every arm; KB A/B is a pilot (n=11) | Evaluation scenarios with baseline and regression check | 92 |
| Truthfulness verifier is coding-only; `sourceAuthority` is OKB-only; injected markdown has no source ids | Authority ranking, staleness detection, cited answers | 93 |
| Three ontology locations, three km-core copies, knowledge packs not linked to OKB | One graph linked through shared ontology types | 94 |

Out of scope: SQL execution against business data, identity-scoped access (until the APIs leave localhost), adopting the AWS service itself.

## Phase 1 — Changesets and curation policies (Phase 89)

km-core already has the primitive: `GraphKMStore.batch(ops: BatchOp[])` applies `putEntity`, `deleteEntity`, `addRelation`, `removeRelation` atomically, and `putEntity` requires a `ProvenanceStamp` (`lib/km-core/src/store/types.ts`).

**Changeset model** (new `lib/km-core/src/changesets/`)

- `ChangeSet { id (UUIDv7), source, kind, ops: BatchOp[], provenance, rationale, evidence[], createdAt, status }`
- `source`: `observation`, `consolidation`, `wave-analysis`, `okb-ingest`, `rca`, `verifier`, `gap-miner`, `agent`, `human`, `migration`
- `kind`: `add`, `update`, `merge`, `supersede`, `delete`, `reclassify`, `ontology`
- `status`: `proposed` → `applied` | `held` → `accepted` | `rejected` | `discarded`
- Own LevelDB sublevel next to the graph; exported with the JSON snapshot.

**Policy engine**: one YAML per KB (`config/curation-policy.yaml` in coding, equivalent in OKM). Rules match `source` × `kind` × entity type plus thresholds; return `apply` / `hold` / `discard`; first match wins; default `hold`. `submit(changeset)` replaces direct calls; applied changesets run through `batch()`, so store events and Qdrant sync are unchanged.

**Starting policy**

| Source / kind | Decision | Reason |
| --- | --- | --- |
| `observation` add | apply | High volume (~30/day), low risk, already deduped |
| `consolidation` add | apply unless near-duplicate above cosine 0.9, else hold | Targets the duplicate rate at write time |
| any `merge`, `supersede`, `delete` | hold | Hard to undo |
| `wave-analysis` on L0–L2 | hold | Structural nodes shape every retrieval |
| `wave-analysis` on L3 | apply | Low blast radius |
| `okb-ingest` from official docs | apply | Matches `sourceAuthority` +0.15 tier |
| `rca` pattern | hold | Generalises from single incidents |
| `reclassify`, `ontology` | hold | Ripples through linking |
| `agent` (via `kb_propose`) | hold | Untrusted proposer |
| `migration`, `human` | apply | Trusted; replaces `skipOntologyCheck` bypass for scripts |

**Writer migration** (behind `KM_CHANGESETS=1`)

1. km-core: model, sublevel, policy engine, `submit()`, routes `GET/POST /api/v1/changesets`, `POST /api/v1/changesets/:id/{accept,reject}`.
2. obs-api: `ObservationWriter`, `ObservationPruner`, `LslObservationResolver`, consolidator.
3. semantic-analysis: `src/storage/km-core-adapter.ts` (covers wave-controller, coordinator).
4. OKM: `src/ingestion/{pipeline,rca-import,deduplicator}.ts`, `src/intelligence/{temporal,correlation}.ts`.
5. Scripts (`backfill-*`, `repair-*`, `migrate-*`) submit with `source: migration`.
6. Remove the flag; direct `putEntity` outside km-core becomes a lint error.

**Review queue**: "Changes" panel in the Unified Viewer (`:3032/viewer/{coding,okb}`): op diff, rationale, evidence, accept/reject, bulk accept by rule. Held count on the health dashboard. A wave-analysis run's changesets are grouped into one reviewable unit with a per-wave diff.

**Exit**: every writer uses `submit()`; new-insight duplicates under 5% over two weeks; held-queue median age under 3 days.

## Phase 2 — Knowledge MCP (Phase 90)

`integrations/knowledge-mcp`, Streamable HTTP on `:3852`, in `coding-services`. No store of its own; federates over km-core `/api/v1` on obs-api `:12436` and OKM `:8090`, obs-api `POST /api/retrieve`, OKM `POST /api/okm/rca/lookup`. Registered like graphify (`config/code-graph.json` pattern): `claude mcp add --transport http knowledge http://localhost:3852/mcp`, plus Copilot/OpenCode/Pi adapters. Hook injection stays.

| Tool | Does | Backed by |
| --- | --- | --- |
| `kb_search` | Ranked hits across both KBs; filters kb, type, project, layer | `/api/retrieve`, km-core query handler |
| `kb_get` | Entity with provenance, trust, relations by type | `/api/v1/entities/:id` |
| `kb_traverse` | Neighbours by relation type and direction, depth ≤ 2 | `/api/v1/relations` |
| `kb_retrieve` | Evidence pack: search, expand one hop, rank, cut to token budget, all cited | Composition |
| `kb_rca_lookup` | Failure patterns and resolutions for a symptom and pipeline | OKM `/api/okm/rca/lookup` |
| `kb_feedback` | Mark item `used` / `wrong` / `stale` with a note | Phase 91 signal store |
| `kb_propose` | Submit a changeset (always held) | Phase 89 `/api/v1/changesets` |

Seven tools so the list fits one `tools/list` page (AWS's paging gotcha hides tools from clients that ignore `nextCursor`).

**Citations**: every item carries `cite: kb://<kb>/<entityType>/<id>` plus source (session ids, file + commit, or document URL). `kb_retrieve` returns evidence, not a synthesized answer.

**Scoping**: `X-Coding-Repo` header set at registration → `lib/teams/scope.mjs` → filter both KBs. OKB visible only to repos whose teams include RaaS or KPI-FW. Localhost bind, no auth yet.

**Exit**: OKB reachable from Claude Code and Copilot; MCP arm ≥ injection-only correctness at ≤ 1.25× tokens on a Phase 92 set; every `cite` resolves.

## Phase 3 — Trace-driven gap mining (Phase 91)

Inputs: `.data/retrieval-captures/<task_id>.jsonl` (query, injected item ids/tiers/scores, latency), LSL windows `.coding/history/YYYY/MM/*.jsonl`, `kb_feedback`.

| Signal | Detected from | Proposes |
| --- | --- | --- |
| Weak retrieval then long search | 0 items or top score < 0.3, then ≥ 5 grep/read calls | Insight draft from the session's result |
| Injected item contradicted | Agent edits/states the opposite; `kb_feedback wrong` | Flag, lower trust, propose update |
| User correction | User turn correcting a topic an injected item covered | Update or supersede |
| Stale pointer | Item names a file/symbol that no longer exists (verifier `git grep`) | Update path or supersede |
| Repeated question | Same query cluster ≥ 3× in 14 days, no item used | Insight draft |

`scripts/mine-kb-gaps.mjs`, nightly 02:30 after consolidation, LLM steps via rapid-llm-proxy. Output = `gap-miner` changesets with capture + LSL lines as evidence, all held initially. Capture retention 14 → 30 days.

**Exit**: ≥ 20 gap changesets/week; > 50% accepted on review (detectors below that are switched off).

## Phase 4 — Evaluation gate (Phase 92)

- `config/kb-eval/{coding,okb}.json`, ~60 scenarios each: `{ question, expected?, assertions[], kb, tags }`.
- Sources: facts/assertions from `scripts/kb-ab-mine-facts.mjs` / `kb-ab-assert.mjs`; `config/kgbench/questions/coding-graph.json`; resolved OKB RCA runs with known root cause.
- Reject scenarios answerable by one literal grep of a prompt token (lesson from coding-v1's null result).
- Runner answers via `kb_retrieve` only, grades with `lib/kgbench/graders.mjs` + `judge.mjs`; scores: assertion pass rate, citation validity, tokens. Baselines in `.data/kb-eval/baselines/<kb>.json`.
- Gate: before applying a wave-analysis run, before bulk accept > 50 changesets, weekly. Drop > 3 points holds the batch and lists flipped scenarios. Results on the Performance tab.

**Exit**: both sets with baselines; gate ran on two wave-analysis runs; ≥ 80% of scenarios discriminate.

## Phase 5 — Shared trust score and citations (Phase 93)

`metadata.trust` (0–1, components stored): authority (changeset source + OKB tiers), freshness (0.05/week decay, floor 0.3, reset on confirmation), verification (verifier FRESH/PARTIAL/STALE, extended to OKB entities citing code or job ids), `confirmationCount`, feedback (Phase 91 + accepted/rejected changesets).

Used in `/api/retrieve` ranking (replaces separate PARTIAL/STALE down-weighting) and `kb_search`; decides canonical entity on supersession; shown in viewer and MCP results. Injected items end with their `cite` and one source line; relevance judge drops items below trust 0.35.

**Exit**: both KBs read trust from km-core; no Phase 92 regression after the switch; every injected item carries a resolvable cite.

## Phase 6 — Consolidation (Phase 94)

- **km-core**: `coding/lib/km-core` submodule is the only source; OKM consumes a published version instead of `vendor/fwornle-km-core-0.1.0.tgz`; retire `Agentic/km-core` clone; CI fails when OKM lags by more than one minor version.
- **Ontologies**: map coding (13 upper types) and OKM (29 upper classes) onto one shared upper layer in `OntologyRegistry`; team ontologies stay as lower layers; ontology edits are `ontology` changesets; fix docs naming `.data/ontologies/coding-ontology.json` or pre-v3 OKM classes.
- **Knowledge packs**: BMW Knowledge CLI pack adapter in OKM `src/ingestion/` (`raas-foundations`, `rpu-validation`, …) as `okb-ingest` changesets with official authority; pack `reviewDate` feeds freshness; `_work/knowledge-pack-updates/` crosscheck becomes a Phase 92 scenario set.
- **Cleanup**: remove `knowledge-management/{ukb,ckb}`, `.data/knowledge.db`, `integrations/memory-visualizer`; scheduled git-tag snapshots replace ad-hoc `okm-backups/` tarballs.

**Exit**: one km-core version; one upper ontology; packs in OKB with cites to the pack; dead paths gone.

## Dependencies

89 and 90 start together (90's read tools need nothing from 89; only `kb_propose` does). 91 needs 89 + 90. 92 needs 90. 93 needs 91 + 92. 94 can start any time; its ontology part runs through 89.

## Risks

| Risk | Mitigation |
| --- | --- |
| Review queue becomes a bottleneck | Apply-by-default for high-volume sources; bulk accept by rule; queue age on dashboard; loosen rules with > 95% acceptance |
| Wave-analysis floods the queue | Group per run with per-wave diff; gate on Phase 92 instead of per-item review |
| Changeset history grows LevelDB | Compact applied changesets older than 90 days (matches tombstone TTL) |
| Agents ignore the MCP (grep chosen 91% in kgbench) | Injection stays default; injected items point at `kb_traverse`; measure tool use per session |
| OKB data reaches repos that should not see it | Team scoping on by default; localhost bind; auth before any remote deployment |
| Gap-miner noise | All held initially; detectors < 50% acceptance switched off |

## Open questions

- Who reviews OKB changesets: RaaS on-call or a named KB owner per pipeline?
- Should OKM keep its own REST surface or move fully onto km-core `/api/v1` + changesets?
- Pilot AWS Context for the RaaS Glue/Athena catalogs (free graph build), OKM keeping the RCA layer? Needs BMW approval for eu-west-1.
- Revisit when AWS "Context for code" ships (announced for early 2027).

## Sources

- https://aws.amazon.com/about-aws/whats-new/2026/12/aws-context-is-now-generally-available/
- https://aws.amazon.com/data/context/
- https://docs.aws.amazon.com/context/latest/userguide/what-is-service.html
- https://docs.aws.amazon.com/context/latest/userguide/how-it-works-architecture-flow.html
- https://docs.aws.amazon.com/context/latest/userguide/what-is-key-concepts.html
- https://docs.aws.amazon.com/context/latest/userguide/evaluating-context.html
- https://dev.classmethod.jp/en/articles/20261201-aws-context-is-now-generally-available/

---

# Implementation plan

Supersedes the GSD phases 89–94 (removed 2026-12-12 to keep GSD clean). Work in dependency order, one branch per phase in each repo, merged `--no-ff` to coding `main` once tests pass and anything visible is checked with `gsd-browser`. OKM lives in `rapid-automations` (BMW GHE, PR workflow): commit on a branch there, push/PR only after asking.

Cross-cutting facts found in the code (2026-12-12):

- km-core (`lib/km-core`, v0.1.0) has `GraphKMStore.batch(ops)` (atomic LevelDB batch, then Graphology) and `PersistenceManager` on one `ClassicLevel`. Dependencies are deliberately light (no YAML parser, no express at runtime): policies are passed in as parsed objects; YAML parsing stays in the consumer (`yaml` is already a dependency of coding, semantic-analysis and OKM).
- OKM consumes km-core as `vendor/fwornle-km-core-0.1.0.tgz`. Every km-core change OKM needs means `npm pack` in km-core → copy to OKM `vendor/` → `npm install` there → rebuild the `docker-okb` image. Phase 94 replaces this; until then each phase re-vendors.
- Router: `createKmCoreRouter(store, router, opts)` — both obs-api (`scripts/observations-api-server.mjs`) and OKM (`src/api/server.ts`) mount it at `/api/v1`. New routes added there reach both KBs at once.
- Writers that bypass km-core's API today:
  - coding: `src/live-logging/{ObservationWriter,ObservationPruner,ObservationConsolidator,LslObservationResolver}.js`, `src/knowledge-management/GraphKnowledgeImporter.js`, `scripts/observations-api-server.mjs`, `lib/experiments/{run,score,report}-write.mjs` + `query.mjs` (experiment KB — separate store, out of scope for curation; source `migration`-equivalent trusted path), scripts `backfill-*`, `repair-*`, `migrate-sqlite-to-kmcore.mjs`, `experiments-classify.mjs`, `seed-perf-demo-run.mjs`.
  - semantic-analysis: `src/storage/km-core-adapter.ts`, `src/storage/legacy-consumer-helpers.ts`, `src/agents/{coordinator,wave-controller}.ts`.
  - OKM: `src/ingestion/{pipeline,rca-import}.ts`, `src/intelligence/correlation.ts`, `src/store/{graph-store,source-document-store}.ts`, `src/lib/snapshot.ts`.

## P1 — Changesets and curation (was GSD 89)

1. **km-core `src/changesets/`**
   - `types.ts`: `ChangeSet`, `ChangeSetSource`, `ChangeSetKind`, `ChangeSetStatus`, `CurationRule`, `CurationPolicy`, `CurationDecision`.
   - `policy.ts`: `evaluatePolicy(policy, changeset, ctx)` — first match wins, default `hold`; a rule matches on `source`, `kind`, entity types, layer and optional `nearDuplicateAbove` (similarity supplied by the caller through `ctx.similarity`, so km-core needs no embedding model at decision time). `validatePolicy()` with zod.
   - `ChangeSetStore.ts`: keyed `changeset:<id>` in the same ClassicLevel (key prefix = sublevel), list by status, get, put; exported into the JSON snapshot as `changesets` (applied ones older than 90 days compacted).
   - `CurationGate.ts`: `submit(changeset)` → decide → `apply` runs `store.batch(ops)` and stores status `applied`; `hold` stores `held`; `discard` stores `discarded`. `accept(id, reviewer)` / `reject(id, reviewer, note)` for held ones. Emits `changeset:*` events.
   - `api/handlers/changesets.ts`: `GET /changesets?status=&source=&limit=`, `GET /changesets/:id`, `POST /changesets` (submit), `POST /changesets/:id/accept`, `POST /changesets/:id/reject`, `POST /changesets/accept-bulk` (by ids or rule). Registered by `createKmCoreRouter` when `opts.curation` is given; omitted in `readOnly` mode.
   - Unit tests for policy, store, gate (atomic apply, hold/accept/reject, discard), routes (supertest).
2. **Policies**: `config/curation-policy.yaml` (coding) and `config/curation-policy.yaml` in OKM with the starting table above.
3. **Writer migration behind `KM_CHANGESETS=1`**: a small helper per consumer (`submitOrWrite`) — flag off = today's direct call, flag on = `submit()`. Order: obs-api writers → semantic-analysis adapter → OKM pipeline/RCA → scripts (`source: migration`).
4. **Review UI**: Unified Viewer "Changes" panel for both `/viewer/coding` and `/viewer/okb` (list held, op diff, rationale, evidence, accept/reject, bulk accept); held count in the health dashboard.
5. **Flip**: flag default on; lint rule (constraint) against direct `putEntity`/`batch` outside km-core and the gate helpers.

Verify: km-core tests; obs-api + OKM route smoke (`curl` submit → held → accept → entity present); viewer panel via gsd-browser. Exit metrics (duplicates < 5 % over two weeks, queue age < 3 days) are measured after rollout, not at merge.

## P2 — Knowledge MCP (was GSD 90)

1. `integrations/knowledge-mcp/` (TypeScript, `@modelcontextprotocol/sdk`, Streamable HTTP, bind 127.0.0.1:3852), no store of its own. Backends: obs-api `:12436` (`/api/v1/*`, `POST /api/retrieve`), OKM `:8090` (`/api/v1/*`, `/api/okm/rca/lookup`).
2. Seven tools on one `tools/list` page: `kb_search`, `kb_get`, `kb_traverse` (depth ≤ 2), `kb_retrieve` (search → one-hop expand → rank → token budget, all cited), `kb_rca_lookup`, `kb_feedback` (P3 signal store; until then appended to `.data/kb-feedback/*.jsonl`), `kb_propose` (P1 `POST /changesets`, `source: agent`, always held).
3. Citations `kb://<kb>/<entityType>/<id>` plus source line; the viewer resolves `kb://` (route `/viewer/<kb>?entity=<id>`).
4. Team scoping: `X-Coding-Repo` header → `lib/teams/scope.mjs`; OKB only for repos whose teams include RaaS or KPI-FW.
5. Service in `coding-services` (supervisord program + feature mapping in the four places `tests/features` checks), registration for Claude (`claude mcp add --transport http`), Copilot, OpenCode, Pi alongside graphify's.

Verify: unit tests per tool against stubbed backends; live `tools/list` + `kb_search` against both KBs; one Claude Code session calling `kb_rca_lookup`.

## P3 — Gap mining (was GSD 91)

`scripts/mine-kb-gaps.mjs` (nightly 02:30, after consolidation) with the five detectors in `lib/kb-gaps/detectors/*.mjs`, each pure over (captures, LSL window, feedback) → proposals; LLM drafting via rapid-llm-proxy (`process: kb-gap-miner`, complexity band low). Output: `gap-miner` changesets (held) with capture/LSL evidence. Feedback store `.data/kb-feedback/` read by detector 2. Retrieval-capture retention 14 → 30 days. Per-detector acceptance rate reported; detectors under 50 % switched off in config.

Verify: detector unit tests on fixture captures/LSL; one dry run over the last 14 days listing proposals.

## P4 — Evaluation gate (was GSD 92)

`config/kb-eval/{coding,okb}.json` (~60 scenarios each, built from `kb-ab-mine-facts`/`kb-ab-assert`, kgbench coding-graph questions, resolved OKB RCA runs; scenarios answerable by one literal grep of a prompt token rejected), `scripts/kb-eval.mjs` runner (answers via `kb_retrieve`, grades with `lib/kgbench/graders.mjs` + `judge.mjs`), baselines `.data/kb-eval/baselines/<kb>.json`, gate in wave-analysis apply and bulk accept (> 50), weekly run; Performance tab card.

Verify: both sets + baselines committed; gate run on two wave-analysis runs; discrimination ≥ 80 %.

## P5 — Trust score and citations (was GSD 93)

km-core `src/trust/`: `computeTrust(entity, now)` → `metadata.trust {score, authority, freshness, verification, confirmations, feedback, computedAt}`; recompute on write (gate) and nightly. `/api/retrieve` and `kb_search` rank by it (replaces PARTIAL/STALE down-weighting); relevance judge floor 0.35; injected markdown items end with `cite` + one source line; verifier extended to OKB entities citing code or job ids.

Verify: unit tests; P4 sets show no regression after the switch.

## P6 — Consolidation (was GSD 94)

Publish km-core (GitHub Packages / tarball release) and point OKM at a version instead of the vendored tgz; CI version-drift check; retire the `Agentic/km-core` clone. One upper ontology in `OntologyRegistry` mapping coding's 13 and OKM's 29 upper classes; ontology edits as `ontology` changesets; docs fixed. Knowledge-pack adapter in OKM ingestion (replaces `_work/okm-rebuild/ingest-packs.py`), `reviewDate` → freshness. Remove `knowledge-management/{ukb,ckb}`, `.data/knowledge.db`, `integrations/memory-visualizer`; scheduled git-tag snapshots.

Verify: one km-core version across coding and OKM; packs in OKB with cites; dead paths gone and tests green.

## P1 as built (2026-12-12)

- km-core: `src/changesets/` (model, policy, `CurationGate`, `gatedStore`), `/api/v1/changesets` routes, keyed records in the store's LevelDB; `batch()` checks relation endpoints up front, accepts legacy ids on trusted ops, has a `mergeAttributes` op, and keeps the D-32 provenance stamp.
- coding: `config/curation-policy.yaml`; `lib/kb/curation.mjs` (gate, `labelledStore`, `migrationStore`, `similarityScorer`); obs-api gates every writer by default (`KM_CHANGESETS=0` = escape hatch); the five KB scripts write as `migration`; `ObservationWriter` gates a store it opens itself; a new insight and its edges are one changeset; near-duplicate score from the Qdrant `insights` collection.
- OKM (`rapid-automations` branch `feat/km-changesets`, not pushed): vendored km-core, `config/curation-policy.yaml`, `src/store/curation.ts`; pipeline = `okb-ingest`, RCA import / correlation = `rca` (a new FailurePattern + its SUPPORTED_BY links held as one), API requests = `human`; `OKB_CHANGESETS=0` escape hatch.
- Viewer: Changes mode in VKB and VOKB (list by status, ops/evidence/provenance, accept, reject with note, bulk accept).
- Enforcement: `tests/kb/writers-gated.test.mjs` fails when a file opens a `GraphKMStore` and writes without `lib/kb/curation.mjs` (a regex over `putEntity(` cannot tell gated from raw stores).

Deviations from the design, and why:

- **Wave-analysis applies per run** (grouped `wave-analysis-<jobId>`), not "hold L0–L2": a run reads back what it wrote mid-run, so holding part of it breaks the run. Holding a whole run is P4's gate.
- **OKB ingest applies** regardless of authority: the pipeline links what it extracts in the same run.
- **Experiment KB** (`lib/experiments/*`) is not curated: run records, not knowledge.
- **Held count on the health dashboard** (done 2026-12-14): a "Review N" chip in the dashboard nav bar, next to "Knowledge viewer", from obs-api `/api/v1/changesets/summary` (proxied as `/api/changesets/summary`, polled every 60 s). Amber once the oldest held changeset is older than 3 days (the queue-age exit target); the tooltip adds the oldest age and the failed count; a click opens `/viewer/coding?mode=changes`. A nav chip rather than a coordinator check: the coordinator has no check type for it, and the queue is something to act on, not a health state.
- semantic-analysis' stdio-MCP path (private store when no host) is not gated; production wave runs go through obs-api.

## P2 as built (2026-12-12)

Decision (user, 2026-12-12): MCP server **not registered by default**, plus a CLI over the same code — P4 measures whether agents use the tools before they cost tokens in every session.

- `lib/kb/access.mjs`: the seven operations (`search`, `get`, `traverse`, `retrieve`, `rcaLookup`, `feedback`, `propose`), no store of its own. Coding KB through obs-api (`POST /api/retrieve` for ranking, `/api/v1/*` for entities and relations); OKB through OKM (`POST /api/okm/rca/lookup` for ranking and RCA, `/api/v1/*`). Retrieve's `kg_entities` hits carry a hashed Qdrant point id (md5 of the entity id); they are mapped back by name search plus hash check. Each KB's scores are normalised to its best hit before merging; one KB down degrades to a warning.
- `lib/kb/mcp-server.mjs`: `knowledge` MCP server, stdio, hand-rolled JSON-RPC (initialize, ping, tools/list, tools/call; no SDK dependency). Seven tools, one page, about 850 tokens of schema (a test fails above 1.2k).
- `bin/kb` + `/kb` skill: the CLI (`search`, `retrieve`, `get`, `traverse`, `rca`, `feedback`, `propose`, `scope`, `tools`, `mcp`, `mcp-entry`).
- Opt-in: `CODING_KB_MCP=1` adds the server to a `coding --claude` launch (`scripts/claude-mcp-launcher.sh`, through a second `--mcp-config`); kgbench arm `knowledge` (disabled by default, `kb_propose` not granted); `kb mcp-entry [--config]` for any other MCP config.
- Citations: `kb://<kb>/<entityType>/<id>` + `source` line (sourceRefs URL, referenced files, sessions, or creating run) + viewer URL; the viewer now selects `?entity=<id>` on load.
- Scope: `retrievalScope` (CODING_TEAMS, else the cwd repo's teams). Coding entities with a `metadata.project` outside it are refused or dropped. OKB only for teams `raas` / `kpifw` (`CODING_KB_OKB_TEAMS`), or `CODING_KB_OKB=on|off`.
- `kb_feedback` appends to `<data home>/var/kb-feedback/<date>.jsonl` (machine-local, not the tracked kb/ side: notes and cwd stay on this machine). P3 reads it.
- `kb_propose` submits `source: agent` to `POST /api/v1/changesets`; the policy holds every agent changeset (checked live: held, "untrusted proposer").

Deviations from the design:

- **stdio, not Streamable HTTP on :3852 in coding-services.** With the server off by default, a daemon would run for nobody; stdio starts only when a client asks, takes its scope from the session's cwd (no `X-Coding-Repo` header needed), needs no port, supervisord program or feature mapping, and kgbench already relays stdio servers into its box.
- **Box mode** (the default run mode while `constraints` is on): a box cannot reach the backends (obs-api is a GET-only view, absent in strict mode; OKM is not forwarded), so neither a stdio server nor `kb` could run inside it directly. `scripts/agent-box.mjs` starts the knowledge server on the HOST per box through `lib/sealed-box/mcp-relay.mjs` (`--cwd <workspace>`, fixed by the host), the gate forwards its port, `kb` in the box speaks MCP to it (`KB_RELAY_PORT`), and `CODING_KB_MCP=1` stages the relay client as the box Claude's `knowledge` server. Checked with boxed headless Claude (box and strict box): MCP tool and CLI both answer. The box's only writes: a feedback line on the host and a held proposal.
- **No Copilot / OpenCode / Pi registration.** Opt-in is Claude-launch and kgbench only; kgbench's sandbox already converts the arm's config for the other agents. Add launcher adapters if P4 shows the tools earn their tokens.
- **OKB scope rule vs. the current teams.yaml:** no repo is in team `raas` or `kpifw` today, so by default no session sees the OKB (rapid-automations is in team `coding`). Use `CODING_KB_OKB=on` or put the repos into those teams.

## P3 as built (2026-12-12)

- `lib/kb-gaps/`: `lsl.mjs` (LSL v3 transcripts → prompt sets: prompt, tool calls, answer, the kb:// cites the agent saw), `sources.mjs` (repos with transcripts, retrieval captures, retrieval REPLAY, feedback, entities, earlier changesets, the presence flag), `detectors/*.mjs` (five, pure over a context), `compose.mjs` (proposal text via rapid-llm-proxy, process `kb-gap-miner`; the model may decline), `miner.mjs` (run, dedupe state, acceptance stats, changesets).
- `scripts/mine-kb-gaps.mjs` (`--dry-run`, `--no-llm`, `--llm`, `--since`, `--only`, `--report`); config `config/kb-gap-miner.yaml`; state and run reports in `<data home>/var/kb-gaps/`.
- Output: `gap-miner` changesets, `groupId gap-miner:<detector>:<date>`, held by the policy; all text through the LSL redactor (`ConfigurableRedactor`), with repo-relative file paths protected (the AWS-secret pattern turned `integrations/unified-viewer/src/panels/filters/OntologyFilter.tsx` into `integrations/unified-<AWS_SECRET_REDACTED>.tsx`).
- Acceptance: `--report` per detector; a detector turns itself off after `minReviewed` (10) reviews below `autoDisableBelow` (50 %), unless `enabled: force`.
- Retrieval-capture retention 30 days (`RETRIEVAL_CAPTURES_RETENTION_DAYS`), context turns stay at 14.
- First live run (window 2026-11-28 → 12-12, 667 prompt sets, 3,907 entities): 7 changesets held (2 weak-retrieval Insights, 5 stale-pointer path repairs), visible in `/viewer/coding?mode=changes`.

Deviations from the design, and why:

- **Not nightly at 02:30.** Composing is deferrable background LLM work, and the health coordinator suspends exactly that while the user is away (`userActiveNow()`: transcript fresh AND HID input within 10 min; the rule that stopped ~5k overnight consolidator calls). The coordinator starts the miner once a day at the first active moment (`maybeMineKbGaps`, 20 h after `lastRunAt`); a run with nobody present detects but leaves findings for the next run.
- **Replay instead of captures, mostly.** The Claude knowledge-injection hook has not been registered since 2026-10-03 (`.claude/settings.local.json` stopped being tracked in tenancy T7; the runtime settings never carried it), so interactive Claude sessions write no retrieval captures — `.data/retrieval-captures` holds one experiment file. Where a turn has no capture, the miner asks `/api/retrieve` now with the hook's parameters (what injection would have offered). Captures are used where they exist (OpenCode, experiments, and Claude again since 2026-12-13). **Resolved 2026-12-13 (user): the hook is back** — `build-claude-runtime-config.mjs` installs it under feature `observations` (wrapper and global scope); in an agent box it runs from the managed policy and reaches retrieval through the box's knowledge relay (`coding/inject`, a non-tool JSON-RPC method on the knowledge MCP server, host-fixed cwd and scope). Checked with boxed headless Claude, box and strict box.
- **Contradicted** reads `kb feedback wrong|stale` only; "agent states the opposite" needs a judge per turn and was left out.
- **Stale pointer** covers Insights only (structural nodes are wave-analysis output) and only items where the repo shows where a file went (the only basename match, not a generic name, or one in a same-named directory; `~/` and absolute paths are machine paths). Checked on 346 stale insights: without a replacement in sight the model declined every time, and many "stale" claims are verifier false positives (GSD skills outside the repo).
- **Repeated question** finds nothing in this data: 76 questions in 30 days, no cluster across 3 sessions even at Jaccard 0.25. Left on; the acceptance report will show it.
- Proxy route: `bg-kb-gap-miner` falls to `defaults.background` (medium), like `bg-consolidator-insight`; no route added in rapid-llm-proxy.

## P4 as built (2026-12-13)

- Scenario sets `config/kb-eval/{coding,okb}.json`, built by `scripts/kb-eval.mjs build` (`lib/kb-eval/build.mjs`): coding = the kb-ab fact sets whose facts are still in their insight, then questions drafted from current insights (rapid-llm-proxy, process `kb-eval-build`; facts must be verbatim in the answer text, the question may not state one); OKB = incidents with a RootCause → Incident → Resolution/Decision/ActionItem chain, then the RCA-run incidents (repeats deduped). Grep filter: a scenario one `git grep` of a question token answers is dropped.
- **Selected for discrimination.** A scenario joins only if it passes with its target entities and fails with them excluded (ablation). Raw rates kept in each set's `selection`: coding 80 drafted → 1 grep-answerable, 8 fail even with the KB, 11 redundant (facts held elsewhere too), 60 kept (85 % of passing drafts discriminate); OKB 72 → 26 fail, 1 redundant, 45 kept (98 %). The OKB set is 45, not 60: that is all its graph and RCA runs support.
- Runner `lib/kb-eval/evaluate.mjs` grades with `lib/kgbench/graders.mjs` (checklist). Per scenario three views of one retrieval: **items** (kb_retrieve's hits read in full — the gate score), **pack** (kb_retrieve's evidence pack as returned), **inject** (the hook's `/api/retrieve` markdown). Baselines committed in `.data/kb-eval/baselines/<kb>.json`; runs, gate verdicts and scheduler state stay machine-local.
- Gate `kb-eval.mjs gate <kb> [--group|--batch]`: compares with the last passing run (else the baseline); a drop > 3 points HOLDs and reverts the unit to held with the flipped scenarios as the note. `kb-eval.mjs auto` (health coordinator, every 15 min, feature `observations`, no presence gate — no LLM calls): each wave-analysis run (groupId) and each bulk accept > 50 (`review.batch`) once quiet 15 min, plus both sets weekly. Performance → Benchmarks card (`kb-eval-card.tsx`, obs-api `GET /api/kb-eval/summary`).
- km-core undo (decision, user 2026-12-13: revert to held): the gate records each apply's before-state and after-fingerprints; `revert`, `revertGroup`, `revertBatch`, routes `POST /changesets/:id/revert`, `POST /changesets/revert-group {groupId|batch, hold, force}`; refuses when a touched entity changed since. Id-less puts get their id before applying. New status `reverted`.
- Viewer **Revert** (2026-12-14): on applied/accepted cards with an undo record; note, "Back to review" (hold) or for good, conflict → server reason + "Revert anyway" (force); revert history on the card and a Reverted filter. Groups and batches stay API/eval-gate only.

Deviations, and why:

- **No LLM answering, no judge.** The gate must give the same verdict twice and runs unattended. Retrieval's own LLM relevance judge (2.5 s, fail-open) flipped 5 of 60 scenarios between two runs over one KB; the evaluation now calls `/api/retrieve` with `judge: false` (new request option) and two runs agree exactly. The score measures what the KB holds and how hybrid search ranks it, not the judge.
- **After the fact, not before.** Writes apply as they go (P1), so the gate judges an applied unit and undoes it — hence km-core undo.
- **OKB: graded weekly only.** OKM's vendored km-core has no undo yet (comes with P6's published km-core).
- Exit "gate ran on two wave-analysis runs" is open: no wave-analysis run has written since P1 (0 wave-analysis changesets). The coordinator gates the next ones automatically.

Findings:

- **kb_retrieve's pack was nearly useless as returned:** 1.7 % of coding scenarios passed on the pack (300-char snippets), 100 % on the same hits read in full; injection passes 100 % at about the same tokens (~2.2k). **Fixed 2026-12-13:** the pack now fills its budget with text — matches with a short text, then extended toward their full text in equal shares up to a per-KB share of the budget (coding 1.0, OKB 0.5), then one-hop neighbours round-robin over the top three hits, then the rest in equal shares; cut items say `truncated` (complete in `kb_get`). Default budget 2000 → 3000 (the hook's). Pack pass rate at 3000: coding 1.7 → 100 %, OKB 53 → 78 %; gate score and discrimination stay 100 % on both; baselines rewritten. Against injection (100 % at 2.24k tokens) the coding pack passes 98 % at 2.24k and 100 % from 2.49k (1.11×), so the P2 exit metric (MCP ≥ injection at ≤ 1.25× tokens) holds on the pack itself, without `kb_get` follow-ups. Tried and dropped: neighbours first (coding 48 %), a fixed neighbour reserve (coding 18–43 %), neighbours last (OKB gate 84 %).
- **Incident 2026-12-13:** obs-api's graph LevelDB was corrupt (missing tables) — semantic-analysis' sse-server had opened the same LevelDB through the container's bind mount on 2026-12-12 (LevelDB's LOCK does not hold across the VM file share). Repaired from a copy (`ClassicLevel.repair`, matched the exports), corrupt copy kept as `leveldb.corrupt-2026-12-13`; sse-server now uses a LevelDB of its own in containers (semantic-analysis 636e288).

## P5 as built (2026-12-13)

- km-core `src/trust/`: `computeTrust(entity, {now, signals})` → `metadata.trust {score, authority, freshness, verification, confirmations, feedback, basis, computedAt}`. Authority: OKM `sourceAuthority` tiers (official_doc 0.95 … user_input 0.5), else the writing changeset's source (human 0.9 … agent 0.4), else `metadata.source` (manual / wave-analysis / online / auto), else the provenance provider (`metadata.provenance` or top-level `createdBy` — the trusted path keeps it there), default 0.6. Freshness: the consolidator's churn-gated decay when an insight has one (stable code does not age — the lesson behind that decay), else 0.05 per full week since the last write or confirmation, floor 0.3. Verification: code-claim ratio (coding verifier) or `metadata.verification` (OKB); left out of the mean when nothing was checkable. Confirmations as corroboration (0 → 0.5, 1 → 0.75 …). Feedback: kb_feedback used/wrong/stale, accepted/rejected changesets, −0.25 when superseded. Weighted mean (0.35 / 0.25 / 0.25 / 0.15) + feedback. `TRUST_FLOOR` 0.35, `pickCanonical`, `recomputeTrust`, `GraphKMStore.allEntities()`.
- **Trust is derived**, written past the gate (no changeset, no `updatedAt` bump) and only when it moved; undo fingerprints ignore `trust` and `decayBreakdown`, so a recompute never makes an applied changeset unrevertable. Weekly freshness steps bound export churn to once a week per entity.
- On write: the CurationGate recomputes trust for what an apply touched (both KBs). Nightly: obs-api `POST /api/kb/trust/recompute` (signals from `lib/kb/trust.mjs`: kb_feedback + reviews) and OKM `POST /api/okm/trust/recompute` (reviews from its gate, OKB feedback sent by the coding host), both started by the health coordinator (asked hourly, obs-api runs it once per 20 h and keeps the date). First runs: coding 4,078 entities (85 below floor — all superseded), OKB 3,068 (0 below floor); a rerun writes 0.
- Coding retrieval: `_applyTrustRerank` replaces the insight-only verification rerank — candidates resolve to their entity (insights by id or legacy id, kg_entities through an md5 point-id index), rrfScore × (0.5 + 0.5·trust), new funnel stages `in-kb` (stale index points: the Qdrant point outlived its entity — 200 such drops over the 60 coding questions) and `trust-floor`, both before the judge. Every injected item ends with `cite: kb://coding/<Type>/<id> · source: …` (`lib/kb/cite.mjs`, shared with the kb tools).
- OKM: vendored km-core refreshed (undo + trust); `rca/lookup` combined score = relevance × 0.7 + **trust** × 0.3 (was OKM's own confidence, still returned for its breakdown), matches below the floor dropped. OKM branch `feat/km-changesets` 981028d; image rebuilt.
- kb tools show trust (stored, else computed) in search/get/retrieve; trust is applied once, by each KB's own ranker — re-ranking again in `kb_search` cost the OKB set 7 points and was removed.
- Consolidator compaction picks the merge canonical by trust (then digest count, then confidence).
- Viewer: Trust block (score, components, basis, cite) in the VKB Confidence tab (replaces the client-heuristic estimate when trust is stored) and in VOKB next to OKM's segment breakdown.
- Exit check: P4 sets after the switch — coding gate 100 %, pack 100 %, inject 100 % (2.47k tokens, +0.2k for cite lines); OKB gate 100 %, pack 78 → 93 %; discrimination 100 % on both; baselines rewritten. Cites: 243 of 243 injected items over the 60 coding questions carry a cite, all 243 resolve with `kb get`.

Deviations, and why:

- **Relevance-judge floor = a trust-floor stage before the judge**, not inside it: the judge is skipped in the evaluation and fails open; the floor must hold either way.
- **OKB verifier not extended.** OKB entities citing code: 2 of 3,068 (in repos not on this machine); job ids: 1 (checking needs the RaaS API's OAuth); the 849 artifact refs are mkdocs pages behind the docs gateway. km-core reads `metadata.verification {ratio, checked}` the moment a verifier writes it.
- OKB trust is recomputed daily from the coding host's coordinator; OKM has no scheduler of its own.

## P6 as built (2026-12-13)

- **km-core by version.** 0.2.1 is the first published release: a `v<version>` tag (checked against package.json) builds, tests and attaches the npm tarball to a GitHub release (`publish.yml`); https://github.com/fwornle/km-core/releases/tag/v0.2.1. OKM pins that URL (lockfile integrity included) instead of `vendor/fwornle-km-core-0.1.0.tgz`; semantic-analysis links the submodule (`file:../../lib/km-core`) instead of a packed tarball named 0.1.0 (the Dockerfile no longer packs, install.sh no longer packs or strips integrity, compose no longer mounts host km-core over the link). Drift checks: coding `tests/kb/km-core-version.test.mjs` (semantic-analysis link; OKM pin = submodule version where an OKM checkout exists), OKM `tests/unit/km-core-version.test.ts` (pin = lockfile = install).
- **km-core CI green** for the first time since October; four Linux-only failures, two of them real store races: an export right after `reloadSources()` skipped the file it had just merged (the exporter took it for an unmerged external change — reproduced deterministically), and `close()` did not wait for a debounced export already in flight. Also: overlapping exports are queued instead of dropped; the coding-data ontology suites skip in a standalone checkout.
- **`~/Agentic/km-core` retired.** Its learning checkout (km-core-history) moved to `lib/km-core/.coding`; discovery registers a submodule that has its own learning checkout, the layout reads a submodule's exclude through its `.git` file; `~/.coding/{teams,repos}.yaml` repointed; the clone went to the Trash (stash included, user's decision).
- **One upper ontology.** km-core `UPPER_CATEGORIES` = OKM's seven roots (System, Workflow, Execution, Data, Failure, Knowledge, Organization); a class names its `category` (inherited along `extends`, merges nothing else); `OntologyRegistry.categoryOf`, `/ontology/classes?withDisplay=true` carries it. Coding's 46 root classes categorised; all 147 coding and 55 OKM classes and every live coding entity resolve (System 1,517 · Knowledge 1,710 · Organization 2). kb tools show `category`, filter `--category` / MCP `category`.
- **Ontology edits as changesets.** kind `ontology` with `ontologyOps` (putClass / deleteClass on a file of the KB's ontology dir); the gate checks the edited hierarchy, writes the real file (through the obs-api dir's symlinks), reloads the registry, records undo. obs-api and OKM wire their ontology dirs (OKM's `ontology/` now bind-mounted rw). semantic-analysis' auto-extend and `suggest_ontology_extension` submit held changesets instead of `pending-classes.json`. Viewer Changes view renders class edits. Live probe found a policy-order bug: the `wave-analysis → apply` rule came before `[reclassify, ontology] → hold`, so a wave run's class proposal applied unreviewed (reverted; rule moved up in both policies, test added).
- **Knowledge packs.** `okb ingest-pack <checkout>` (`src/ingestion/adapters/knowledge-pack-adapter.ts`, both manifest schemas): one item per document with `reviewedAt` (its last commit) and `reviewDue` (its `stale_after`, else the pack's review date) on the entities it creates; same 55 documents and domain split as `ingest-packs.py`, which is gone (`rebuild-okb.sh` calls `okb ingest-pack`; the open owner items moved into `ingest-deltas.py`). Trust: freshness counts from `reviewedAt` (not the ingest), capped at 0.5 once `reviewDue` passed (bases `review` / `overdue`; the creation stamp no longer counts as a confirmation). The 215 pack entities already in the OKB got their dates through `--dates-only` (one migration changeset); all 215 now age by review.
- **Dead paths.** `integrations/memory-visualizer`, `knowledge-management/{ukb,ckb,…}` (the insights symlink stays), `.data/knowledge.db` (3 empty tables) with the scripts and install step that existed only for it; the transcript monitor's unused DatabaseManager / inference imports.
- **Snapshots.** `scripts/kb-snapshot.mjs`: a `snapshot/weekly-<ts>` tag on every learning checkout (17 today), weekly from the health coordinator; km-core `createSnapshot` commits only the export dir and only when it changed. obs-api `/snapshots` points at the coding repo's learning checkout (it pointed at the data-home copy: "No .git found").
- **OKB evaluation gate** (P4's open item): OKM has undo now, so `kb-eval auto` also judges OKB units — RCA import runs (`rca-<run>-<jobId>`) and bulk accepts — and reverts them through OKM; armed 2026-12-13.

Deviations, and why:

- **0.2.1, not 0.2.0.** The v0.2.0 tag's publish run failed on the `close()` race; deleting a pushed tag was refused, so 0.2.0 is a tag without a release.
- **GitHub release tarball, not GitHub Packages:** installing from npm.pkg.github.com needs a token even for public packages, which OKM's Docker build does not have.
- **OKB snapshots not scheduled** (user, 2026-12-13): the OKB's exports are tracked in the rapid-automations work repo; no timed commits there.
- **The rest of the legacy SQLite stack stays** (`DatabaseManager`, `KnowledgeQueryService`, `UKBDatabaseWriter`, `UnifiedInferenceEngine`): nothing live imports it any more, but removing it touches `src/ontology` and tests; a separate cleanup.
- **Restore** over `/snapshots/:id/restore` is not meaningful for the coding KB (hydrate is a union merge; an older file does not remove newer entities).

## After rollout: held entities and follow-up writes (km-core 0.2.2, 2026-12-14)

The first "accept all" of the review queue (2026-12-13) left about 100 orphans and 23 Insights with no Project above them. Cause: a held entity is not in the graph until accepted, and writes that came after it did not know that.

- Relations to a held Digest were applied at once, failed ("names a node that does not exist") and were never retried.
- `ObservationWriter.writeInsight`'s upsert could not see a held Insight, so every consolidation cycle proposed another held copy (60 edgeless plus 23 connected duplicates came in with the bulk accept).
- `ObservationConsolidator._pushInsightToKG` returned as soon as an insight was held, so its `has_insight` edge was never written.

Fix, **km-core 0.2.2** (`CurationGate.submit`): a submission that names entities missing from the store but added by one held changeset joins that changeset (`names-held-entity`) and lands on accept; the same source proposing the same entity (type + normalised name) again while it is held replaces the held content instead of stacking a copy (`same-entity-proposed-again`), with `aliases` renaming later references to the kept id. Both are listed on the held changeset (`joined`). The consolidator now writes `has_insight` for held insights too. Released as v0.2.2; OKM pins it (OKM #22); coding's submodule follows.

Data repair (all as changesets, revertible): 96 failed relations re-applied (`migration`); 83 duplicate-Insight changesets reverted (newest copy kept); 23 `has_insight` edges and one Digest `contains` added; 6 entities whose only parent had been merged away re-parented under the merge survivor. Viewer after repair: orphans 0, connectivity 100 %, 1 unanchored — a May `Detail` claimed by `has_insight` (the attribution report's "wrong class" case, an ontology decision).

## Status

| Phase | State |
| --- | --- |
| P1 Changesets | done (exit metrics measured over the next two weeks); dashboard held-count chip done 2026-12-14; held-entity follow-up writes fixed in km-core 0.2.2 |
| P2 Knowledge MCP | done (opt-in MCP + `kb` CLI); exit metric "MCP arm ≥ injection at ≤ 1.25× tokens" measured in P4 |
| P3 Gap mining | done; exit metric (≥ 20/week, > 50 % accepted) measured from `mine-kb-gaps.mjs --report` over the next weeks; Claude injection hook back on (2026-12-13) |
| P4 Evaluation gate | done (sets, baselines, gate + undo, coordinator, Performance card); OKB units gated since P6; open: gate on two real wave-analysis runs; pack-text finding fixed (2026-12-13) |
| P5 Trust | done (km-core trust, both KBs rank by it and store it, cited injection, viewer); OKB verifier deferred (nothing local to verify) |
| P6 Consolidation | done (km-core 0.2.1 released and pinned, now 0.2.2, one upper ontology + ontology changesets, pack adapter with review dates, dead paths, weekly snapshots, OKB gate); legacy SQLite classes left for a separate cleanup |

## Remaining gaps (re-comparison, 2026-12-15)

P1–P6 cover the AWS Context patterns that the first comparison found missing: curation gate, review queue with provenance, feedback and proposals, gap mining, a baselined evaluation gate, cited and trust-ranked retrieval, one upper ontology. What AWS Context still does that we don't, highest value first:

| # | AWS Context | Here today | Proposal | Size |
| --- | --- | --- | --- | --- |
| G1 ✅ | **Learnings are evaluated before they are proposed.** Trace analysis re-runs retrieval on the questions from the traces with the learning applied: passed → `VERIFIED`, couldn't evaluate → `UNVERIFIED`, failed → not proposed. | The gap miner drafts with an LLM and holds everything, untested. P3 exit metric (> 50 % accepted) still unmeasured. | Before submitting, replay the triggering question(s) through `/api/retrieve` with the draft added (kb-eval graders), and stamp `verification: verified \| unverified` on the changeset; drop failures. Show the stamp in the Changes view. | S |
| G2 | **Evaluation before a change is applied**: the same scenario set runs before and after; regressions are caught before agents see them. | The P4 gate runs after apply and sends the unit back to held on a > 3-point drop. | With Dolt (`dolt-persistence-plan.md`, follow-up 3 "changeset review on Dolt branches"): apply a held changeset on a branch, run kb-eval there, attach the score delta to the proposal, merge on accept. Makes the eval gate the reason for that follow-up. | M, after Dolt |
| G3 | **Governed definitions**: business glossary, how each number is calculated, rules, data dictionaries, gold queries, instruction files. BBVA: 54 % → 89 % accuracy from definitions alone. | `Metric`/`KPI` are classes whose instances come from LLM extraction; no glossary or formula store. No clarification behaviour. | A `Definition` class (term, meaning, formula/query, owner, scope) in the upper ontology, curated as changesets, always injected when its term appears; undefined terms in an OKB question make the agent ask rather than guess. Start with RaaS/KPI-FW terms and Athena gold queries — needs those owners. | M |
| G4 | **Sub-graphs linked into one graph** through shared ontology types; entity resolution across sources; contradiction detection. | `lib/kb/access.mjs` merges coding-KB and OKB *results* by normalised score; graphify, the experiment KB and LSL are outside. No judge-based contradiction detector. | A linker that proposes cross-store edges as changesets (OKB component ↔ coding `Component` ↔ graphify file node), so `kb_traverse` crosses systems. Contradiction detector over linked pairs reuses align's swapped-sides judge. | M |
| G5 | **One-call answer with sources** (`AgenticRetrieve`): the service plans the retrieval and returns a synthesized answer plus citations. | `kb_retrieve` returns evidence only; the agent assembles the answer. | Measure first: a `kb_answer` arm in kgbench / kb-eval against `kb_retrieve`. Build only if it wins on accuracy per token. | S to measure |
| G6 ✅ | **Answer-level provenance**: agent traces and retrieval traces join on `sessionId`; auditors replay every step. | `.data/retrieval-captures/` records what was injected per turn; nothing records which cites the final answer used. | Record cites referenced in the assistant's answer per turn (LSL already has the text), joined to the capture. Also gives the gap miner a better correction signal than the user-turn regex. | S |
| G7 | **Review-queue lifecycle**: decisions carry a `revisionId` (stale decisions refused); auto-reject after a set time; superseded / archived states; "edit proposal" drops single relations before approve; reviewers are authenticated identities. | Free-text `by` / `X-Reviewer`; no expiry; no partial accept. Queue-age exit metric (< 3 days) open. | `revisionId` = Dolt commit hash of the held changeset once Dolt lands; per-policy `expireAfter`; partial accept in the Changes view. | S each |
| G8 | **Agent access on by default**, with plugins for Claude Code and Cursor. | MCP opt-in (`CODING_KB_MCP=1`), Claude only; OKB never injected; no repo in the `raas`/`kpifw` teams. | Register the `knowledge` MCP for all four agents by default once kgbench shows no token regression; put the OKB-consuming repos into their teams. | S |

**Not worth taking now:** promotion across dev/test/prod Agent Contexts (our policies, ontology and mappings already live in git); per-caller spend limits on retrieval. **Still out of scope:** identity-scoped access (until the APIs leave localhost) and `ExecuteSql` against business data — the `s3-session-search` / `raas-api` skills cover Athena and RaaS outside the KB. The AWS Context pilot on the RaaS Glue/Athena catalogs stays an open question (eu-west-1 approval).

**Where we are ahead** (worth keeping in mind for an AWS Context pilot or when "Context for code" ships):

- **Code knowledge**: graphify code graph, wave-analysis over code and git, and the claim verifier that re-checks what insights say about the code.
- **Align**: drift between Confluence, packs, MkDocs and code, judged twice with sides swapped, fixed *in the sources* (PRs, issues, Confluence comments). AWS detects contradictions inside its graph only.
- **Push, not only pull**: hook injection on every prompt for all four agents, with a token budget and a trust floor.
- **Revert after publish**: single changesets with a conflict check, and automatic revert-to-held on an eval regression. The AWS docs describe approve/reject only.
- **Self-checking pipeline**: gap-miner detectors switch off below 50 % acceptance; kb-eval keeps only scenarios that discriminate under ablation and grades deterministically (AWS uses LLM evaluators).
- **History and local control**: per-entity history and live restore with Dolt (planned); local-only, the sealed agent box with signed grants, PII filtering.

**Order:** G1 and G6 done (2026-12-17, below); G7 and G2 after the Dolt cut-over; G3 when the RaaS/KPI-FW owners can supply definitions; G5 as a measurement before any build; G4 and G8 after that.

### G1 as built (2026-12-17)

- `/api/retrieve` takes `candidates` (≤ 5 unsaved entities): embedded from the text the backfill would embed, cosine against the query vector, added to keyword search (`KeywordSearch.search({extra})`, an extra with a stored id replaces it), resolved to themselves in the trust rerank, never captured. `meta.candidates` per candidate: similarity, semantic/keyword hit, injected, rank, or the stage that dropped it (`search`, `idf-floor`, `trust-floor`, `assembly: budget` …).
- `lib/kb-gaps/verify.mjs`: per draft, the triggering questions (≤ 3; weak-retrieval `question`, repeated-question `examples`, user-correction `usedFor`, contradicted feedback `query`) replayed with the draft as a candidate (judge off, Claude hook budget 3000, threshold 0.75), plus the claim verifier (`ObservationConsolidator.verifyInsight`, persist off). Verdict `verified` / `unverified` / `failed` as in the table in `docs-content/_tiers/guides/knowledge-workflows.deep.md`. Failed drafts are not submitted and are recorded `verify-failed` in the miner state (never retried); the rest carry `verification` on the changeset and `metadata.gapMiner.verification` on the entity. Viewer: badge + details on the Changes card. `--report` splits acceptance by verdict.
- Config `verify:` in `config/kb-gap-miner.yaml` (`enabled`, `dropFailed`, `maxQuestions`, `budget`, `threshold`).

Deviations from AWS, and why:

- **Retrieval only for additions.** An update was already retrieved (that is how it was used), and a corrected item may rightly stop matching the question it was wrong about; for updates the claims decide and the replay is recorded.
- **No answer grading.** No scenario checklist exists for a mined question, and an LLM grader would make the verdict differ between runs (the P4 finding). "Injected for its question" plus "names only what exists" is what can be decided twice the same way.
- **Git-ignored paths don't fail a draft.** Checked on the six accepted stale-pointer changesets: one named `integrations/unified-viewer/dist/`, build output that exists only after a build; without this rule an accepted rewrite would have been dropped. Now 5 verified, 1 unverified.

Live check (real Qdrant + fastembed, worktree code, question "which port does the dolt sql-server for the coding knowledge store listen on…"): an on-topic draft scored similarity 0.858 and was injected at rank 3 of 7 at budget 3000 (at the other adapters' 1000 it was cut at `assembly: budget`); an off-topic draft (0.568) was found by neither search.

Fixed on the way: `replayRetrieval` sent questions up to 2,000 characters, `/api/retrieve` refuses more than 500 (HTTP 400), so the detectors silently skipped every long question; now sliced to 500.

Open: the running obs-api needs a restart on this code before the miner can replay (until then every draft is `unverified`, reason "obs-api without candidate support"). Exit metric still the P3 one: > 50 % of reviewed proposals accepted, now also per verdict.

### G6 as built (2026-12-17)

- `lib/kb-gaps/usage.mjs`: each retrieval capture line joined to the agent's own transcript turn — Claude's transcript id is the capture's `task_id`; the turn is the one whose prompt is the capture's query, nearest in time (≤ 10 min). Per injected item: `cited` (cite or id in the turn's text), `read` (fetched through `kb` / knowledge MCP), `echoed` (≥ 2 specific terms — code-like backticked tokens, paths, camel/snake/CONSTANT identifiers, kebab names with 2+ hyphens or a digit — or one file path, none from the prompt). Records `<data home>/var/kb-usage/<session>.jsonl`, keyed by the capture's `(task_id, turn)`; cite lists only.
- Gap miner: refreshes the records each run; `user-correction` only matches a correction against items the answer used (or read) when usage is known; `weak-retrieval` also fires when items were injected but the answer used none (`unusedIsWeak`). `scripts/kb-usage.mjs` (`--since`, `--no-save`, `--json`, `--captures`) reports.
- First numbers (2026-12-01 → 12-17, this machine): 41 captured sessions, 40 with a Claude transcript, 121 turns joined, 115 with an answer; 347 items injected, **11 used (3.2 %)**, all `echoed`, none `cited` or `read`; 7 of 115 turns used anything. The most-injected item (14×) was never used.

Deviations from the plan, and why:

- **Agent transcripts, not the LSL.** The plan said "LSL already has the text". It does not for agentic turns: in three sampled tranches, 0 assistant text blocks against 20–57 tool calls (only a tool-less answer keeps its text). The LSL also never records the agent's session id, so it cannot be joined to a capture by session. Claude transcripts have both. Other agents' transcripts are not read yet.
- **No judge.** A deterministic lower bound, like P4: an item used in the agent's own words is missed. The thresholds were tuned on the live data: generic hyphenated words (`re-run`, `single-owner`), short home paths, `git` commands and remote refs (`origin/main`) produced 19 of the first 30 "uses".

Found on the way: the gap miner's `captureLookup` keyed captures by the LSL session id, which never equals the hook's `task_id`, so no interactive turn ever found its capture — every turn was replayed and `user-correction` never saw an injected item. It now finds a capture by query and time (G6 needs the same join).

Open, worth deciding:

- **3 % used** is either low injection precision or a too-strict attribution. Sample the 108 unused turns by hand before acting; if precision is the problem, the never-used list is the place to start (demote, or feed "injected, unused" into trust as a weak negative).
- **The LSL drops assistant text** for agentic turns. That also starves the gap miner: `weak-retrieval` hands the drafting LLM `answer: ''`. Fixing the LSL writer is a separate change in the live-logging system.

Sources for this section (in addition to the list above):

- https://docs.aws.amazon.com/context/latest/userguide/building-and-curating-context.html
- https://docs.aws.amazon.com/context/latest/userguide/feedback-loop.html
- https://docs.aws.amazon.com/context/latest/userguide/feedback-how-it-works.html
- https://docs.aws.amazon.com/context/latest/userguide/review-proposals.html
- https://docs.aws.amazon.com/context/latest/userguide/review-confidence-provenance.html
- https://docs.aws.amazon.com/context/latest/userguide/promote-environments.html
- https://dev.to/hss_dev/aws-context-explained-giving-your-ai-agents-a-map-of-your-business-reinvent-2026-472c
