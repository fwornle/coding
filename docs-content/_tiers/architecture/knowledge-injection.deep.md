Automatic surfacing of accumulated knowledge into coding agent conversations.

## Overview

The Knowledge Context Injection pipeline (v6.0) makes the coding project's accumulated knowledge actionable by injecting relevant context into every agent conversation. When you type a prompt in any coding agent, the system retrieves semantically relevant observations, digests, insights, and knowledge graph entities, then injects them as invisible context that shapes the agent's response.

The pipeline is fully agent-agnostic: Claude, Copilot, OpenCode, and Pi all receive knowledge injection through their native hook/plugin mechanisms. Claude and Copilot inject **per turn** (fresh, task-relevant knowledge on every prompt); OpenCode and Pi inject a **session-start baseline**, which Copilot also gets on top of its per-turn injection.

## Architecture

![Knowledge Context Injection Architecture](../assets/images/knowledge-context-injection.png)

### Components

| Component | Location | Purpose |
|-----------|----------|---------|
| Embedding Service | `src/embedding/` | fastembed ONNX with all-MiniLM-L6-v2 (384-dim) |
| Retrieval Service | `src/retrieval/retrieval-service.js` | Hybrid search + token-budgeted assembly |
| Retrieval Client | `src/hooks/retrieval-client.js` | Shared fail-open HTTP client for all adapters |
| Claude Adapter | `src/hooks/knowledge-injection-hook.js` | UserPromptSubmit hook (per-prompt, global) |
| OpenCode Adapter | `src/hooks/knowledge-injection-opencode.js` | Session-start context file writer |
| Copilot Baseline Adapter | `src/hooks/knowledge-injection-copilot.js` | Session-start workspace instructions writer |
| Copilot Per-Turn Injector | `src/hooks/knowledge-injection-copilot-posttool.js` | Per-turn injection via `additionalContext` (multi-channel) |
| Copilot Channel Resolver | `src/hooks/copilot-channel-capabilities.js` | Maps Copilot version → honored injection channel(s) |
| Pi Adapter | `src/hooks/knowledge-injection-pi.js` | Session-start context file writer |
| Working Memory | `src/retrieval/working-memory.js` | Live KG + STATE.md project summary |
| Agent Profiles | `config/agent-profiles.json` | Per-agent tier weight multipliers |
| Session State | `scripts/write-session-state.js` | Cross-agent continuity on agent switch |

### Data Flow

1. **Write path**: ETM creates observations → Redis pub/sub → embedding listener → Qdrant upsert
2. **Read path**: Agent prompt → adapter → retrieval client → retrieval service → Qdrant + km-core store → RRF fusion → token-budgeted markdown → agent context

## Retrieval Pipeline

![Retrieval Service Pipeline](../assets/images/retrieval-service-pipeline.png)

### Request Flow

The retrieval service (`POST /api/retrieve`, served by obs-api on `:12436`; the adapters call
port 3033 by default, the dashboard API, which is a thin forwarder to obs-api —
`CODING_RETRIEVAL_PORT` overrides it) processes each request through:

1. **Working Memory (Step 0)**: Reads Project + Component entities from the knowledge store, parses STATE.md for current milestone/phase, checks for cross-agent session state. Fixed 300-token budget.

2. **Parallel Search (Step 1)**: Runs three search strategies simultaneously:
   - Qdrant semantic search across 4 collections (observations, digests, insights, kg_entities)
   - Keyword search over the km-core store
   - Recency scoring with time-decay

3. **RRF Fusion (Step 2)**: Merges results using Reciprocal Rank Fusion with:
   - Tier weights (insights > digests > entities > observations)
   - Per-agent profile multipliers from `config/agent-profiles.json`
   - Context boost (project name 1.15x, cwd 1.10x, recent files 1.20x)

4. **Token-Budgeted Assembly (Step 3)**: Constructs markdown with tier headers. Working memory takes its 300 tokens; retrieved items get the rest of the caller's budget (at least 100). The Claude hook asks for 3000 tokens, the other adapters for 1000. (A literal `Math.min(…, 700)` used to clamp the semantic part to 700 whatever the caller asked for; the caller's budget now governs.)

### Candidates: retrieval as if the KB held a draft

`/api/retrieve` also accepts `candidates`: up to 5 unsaved entities (`id`, `entityType`, `name`,
`description`, `metadata`), retrieved as if the KB held them. Each is embedded from the text the
indexer would embed (an insight's summary, any other entity's name and description), scored
against the query vector with Qdrant's metric (cosine), and added to keyword search, so it goes
through fusion, the relevance floor, the trust rerank (at its own trust) and the budget like
stored knowledge. A candidate with a stored entity's id replaces it. Nothing is stored, indexed
or captured. `meta.candidates` reports each one: similarity, which searches found it, whether it
was injected and at what rank, or the stage that dropped it. The gap miner uses it to check a
draft before proposing it ([Building the Knowledge](../guides/knowledge-workflows.md)).

### What limits the injected payload: the stored preview

`formatResult` (`src/retrieval/token-budget.js`) renders each item's `summary_preview` and nothing
else, so whatever the indexer stores in that field is the hard ceiling on what any single item can
contribute — independent of the token budget.

That length is `SUMMARY_PREVIEW_CHARS` in **`src/embedding/preview.ts`**, the single source of
truth for both the live indexer (`listener.ts`) and the batch re-index (`backfill.ts`).

It was previously a bare `substring(0, 200)` duplicated across five call sites, which nothing named
and nothing connected to its consequence. Measured over 1419 captures / 4624 injected items under
that regime: **every** preview was ≤200 chars, median 2 items per turn, and median `tokens_used`
**285 of 1000 — 28% of budget**. The injected block named a relevant insight and then stopped
mid-sentence, before anything actionable. The budget was never the binding constraint; the preview
was.

It was first raised to **1200 chars**, chosen from where useful content actually sits rather than by feel:
insight bodies have a median length of 2246 chars, and the decisive fact in the top-ranked insights
for three sample tasks sat at offsets 520, 592 and 769 — all lost at 200, all captured at 1200. At
~3.5-4 chars/token that is ~300-340 tokens, so two items filled most of the then 700-token semantic budget
and a third truncated gracefully, preserving the multi-tier breadth the pipeline is designed around.

It has since been raised again, to **3300 chars**: the p90 of indexed insight summaries (measured
2026-08-23 over 713 insights — median 2,239, p90 3,220), so 90% of insights are delivered
complete rather than mid-sentence; at 1,200 the cap still truncated 96% of them. Together with the
larger Claude budget, about three complete insights now fit in one injection. This is a
*delivery* limit, not a retrieval one: all-MiniLM-L6-v2 truncates its input at 512 tokens
(~2,050 chars), so content past that point is invisible to ranking however large the preview is.

**Changing it requires a re-index.** The preview is written into the Qdrant payload at index time,
so a new value only affects items indexed afterwards. Every payload carries `preview_version`, and
`backfill.ts` skips a point only when `content_hash` *and* `preview_version` both match — a
content-hash-only check would report every point as current (the content did not change; the policy
did) and the new length would never reach the index.

```bash
npm run build && node dist/embedding/backfill.js --prune
```

`--prune` deletes points whose id is absent from the source *after* upserting, so ids that drifted
under an older indexing scheme do not survive as duplicates. It never drops the collection: every
agent prompt queries it, so the failure mode to avoid is an empty index, and it refuses to prune
against an empty source.

Measured on the 200 → 1200 re-index (14,047 points):

| | before | after |
|---|---|---|
| median `tokens_used` of 1000 | 285 (28%) | 812 (81%) |
| median items injected/turn | 2 | 3 |
| decisive fact present in the block (3 sample tasks) | 1 of 3 | 3 of 3 |

The same run resynced the index with km-core, which had drifted badly while the batch tooling was
silently a no-op — 636 indexed insights against 709 real ones, and 12,660 observation vectors
against 8,026 surviving records (the rest pointed at rows the 7-day pruner had already removed).
All four collections now match the source exactly.

The relevance judge deliberately sees only the first 600 chars of a preview
(`src/retrieval/relevance-judge.js`), not the whole of it. It used to see 240, which on a median
insight was just the `## Purpose` preamble — plausibly relevant to almost any query, so the gate
was weakest exactly where it mattered. 600 costs well under 1k extra tokens in one batched call,
and the judge stays inside its 3500 ms timeout (it fails open past that).

### Response Shape

```json
{
  "markdown": "## Working Memory\n...\n## Insights\n...\n## Digests\n...",
  "items": [
    { "id": "…", "tier": "insights", "rrfScore": 0.374, "score": 0.812, "payload": { "topic": "…" } }
  ],
  "trace": {
    "candidates": { "semantic": 80, "keyword": 0, "fused": 80 },
    "stages": [
      { "name": "idf-floor",  "in": 80, "out": 52, "dropped": [], "dropped_total": 28 },
      { "name": "judge-topk", "in": 52, "out": 12, "dropped": [], "dropped_total": 40 },
      { "name": "judge",      "in": 12, "out":  3, "dropped": [], "dropped_total":  9 },
      { "name": "assembly",   "in":  3, "out":  3, "dropped": [], "dropped_total":  0 }
    ],
    "injected": 3, "tokens_used": 328, "budget": 700, "judge_outcome": "judged"
  },
  "meta": {
    "query": "Docker build pipeline",
    "budget": 1000,
    "results_count": 12,
    "tokens_used": 950,
    "working_memory_tokens": 112,
    "latency_ms": 160
  }
}
```

`items` is the structured subset actually injected. `trace` is the selection funnel — per-stage
in/out counts plus the candidates each stage dropped, so "why was nothing injected?" is
attributable to a named stage. Each stage names at most its 12 highest-ranked casualties and
carries an exact `dropped_total`, so a capped list never reads as a complete one. Both fields are
additive; `retrieval-client.js` and the four agent adapters ignore them.

### Per-Turn Capture

When `/api/retrieve` is called with a `task_id`, obs-api appends one JSONL line per retrieval to
`<data home>/var/retrieval-captures/<task_id>.jsonl` via `src/retrieval/capture-store.js` — `{task_id, turn,
capturedAt, meta, items, trace}`. Turn ordinals resume from disk after a restart.

This replaced a writer that wrote `<task_id>.json` and **overwrote** it every call: because
`task_id` is the session UUID for interactive sessions, a 39-turn session kept exactly one capture,
always the last. Legacy `.json` files are read as a single turn-0 fallback and are not migrated.
A turn that injected nothing is still recorded whenever a trace explains the silence — the old
writer discarded that case outright.

`GET /api/retrieve-capture?task_id=…[&turn=N]` serves them: top-level `items`/`meta` are the
selected turn (default: the last), with the full history under `turns[]`. The dashboard's
Performance → context explainer renders these as scored cards, a turn picker, and the funnel.
Retention is 30 days (`RETRIEVAL_CAPTURES_RETENTION_DAYS`; the context turns themselves stay at
14) via the existing `com.coding.context-turns-sweeper` job. The gap miner reads these captures
([Building the Knowledge](../guides/knowledge-workflows.md#gap-mining-what-the-kb-was-missing)).

### Which injected items the answer used

A capture says what was injected; the **answer usage** says which of it the agent's answer relied
on (`lib/kb-gaps/usage.mjs`). Each captured turn is joined to the same turn in the agent's own
transcript: for Claude the capture's `task_id` is the transcript id
(`~/.claude/projects/<dir>/<session>.jsonl`), and the turn is the one whose prompt is the
capture's query, nearest in time. The LSL is not used for this: for an agentic turn it keeps the
tool calls but not the assistant's text.

An injected item counts as used when, in that turn, the agent

| How | Means |
|---|---|
| `cited` | wrote its cite (`kb://coding/Insight/<id>`) or its id |
| `read` | read it through `kb` or the knowledge MCP |
| `echoed` | repeated its specific terms: code-like backticked tokens, paths, identifiers (camelCase, snake_case, CONSTANTS, kebab-case names with two hyphens or a digit). It needs two such terms, or one path to a file, and none of them may come from the prompt |

No LLM is involved, so the result is a lower bound: an item whose idea the agent used in its own
words is not counted, and words the user supplied never credit an item.

Records go to `<data home>/var/kb-usage/<session>.jsonl`, one line per captured turn:
`{session, turn, capturedAt, at, agent, answered, injected[], used[{cite, how, terms?}],
readOnly[]}`. `session` and `turn` are the capture's own keys, and `readOnly` lists cites the agent
read that injection did not offer. Prompts and answers stay in the transcript and the capture.
The gap miner refreshes the records on every run; `node scripts/kb-usage.mjs` refreshes them on
demand and prints the share of injected items used, per agent, and the items injected most often
without ever being used. Only Claude transcripts are read so far.

## Trust and citations

Since December 2026 both knowledge bases store a **trust score** on every entity, and every
injected item says where it came from.

### The trust score

km-core (`lib/km-core/src/trust/`) computes `metadata.trust` — a score from 0 to 1 with its
components kept beside it, so the number can be explained:

| Component | Weight | From |
|---|---|---|
| **authority** | 0.35 | who wrote it: OKM's source tiers (official documentation 0.95 … user input 0.5), else the changeset source (a person 0.9, wave-analysis 0.7, consolidation 0.65, gap miner 0.5, an agent 0.4), else older provenance fields; 0.6 when nothing is known |
| **freshness** | 0.25 | 0.05 lower per full week since it was last written or confirmed, never below 0.3. An insight whose code has not churned does not age (the consolidator's churn-gated decay); a knowledge-pack page ages from its review date and is capped at 0.5 once its review is overdue |
| **verification** | 0.25 | the share of its code claims the verifier still finds true (coding), or a stored verification (OKB); left out when nothing was checkable |
| **confirmations** | 0.15 | how often it was confirmed again (0 → 0.5, 1 → 0.75, …) |
| feedback | added | `kb feedback` used / wrong / stale, accepted or rejected changesets, −0.25 once superseded |

Trust is **derived** data: it is written past the curation gate (no changeset, no `updatedAt`
change) and only when it moved, and undo ignores it, so a recompute never makes an applied
changeset unrevertable. It is recomputed for whatever an apply touches, and once a day for the
whole graph: the health coordinator asks obs-api (`POST /api/kb/trust/recompute`, which runs at
most once per 20 hours) and then OKM (`POST /api/okm/trust/recompute`).

### What trust changes

- **Ranking.** The retrieval service resolves each candidate to its entity and scales its fused
  score by `0.5 + 0.5 × trust`. Two funnel stages come before the relevance judge: `in-kb` drops
  index points whose entity is no longer in the KB, and `trust-floor` drops anything below
  **0.35**. Both show in the context explainer's funnel.
- **OKB lookups.** `POST /api/okm/rca/lookup` ranks by relevance × 0.7 + trust × 0.3 and drops
  matches below the floor.
- **Merges.** When the consolidator merges duplicates, the one with the higher trust survives.
- **The viewer.** VKB's Confidence tab and VOKB's entity panel show the score, its components,
  the basis and the cite.

### Citations

Every injected item ends with a line like

```text
cite: kb://coding/Insight/01a2…f3 · source: files: src/retrieval/retrieval-service.js; by obs-api run obs-api-20716 at 2026-12-13
```

The cite has the form `kb://<kb>/<entityType>/<id>`; the source names where the knowledge came
from (a document URL, referenced files, sessions, or the run that wrote it). `kb get <cite>`
resolves it, and the viewer opens it at `/viewer/<kb>?entity=<id>`. One module
(`lib/kb/cite.mjs`) builds cites for injection and for the `kb` tools, so a cite the hook
injects is one the tools resolve.

## Asking the KB on demand: `kb` and the knowledge MCP

Injection decides what the agent sees before it starts. For anything more, an agent (or you)
can ask both KBs directly:

```bash
kb search "why does the status line show K:NO"     # ranked hits from both KBs, each with its cite
kb retrieve "consolidation stalls" --budget 3000    # an evidence pack, cited, cut to a token budget
kb get kb://coding/Insight/<id>                     # one entity with provenance, trust, relations
kb traverse <cite> --rel contains --depth 2         # neighbours by relation type
kb rca "pods stuck in Pending" --pipeline raas      # OKB failure patterns and resolutions
kb feedback <cite> wrong --note "path moved"        # mark an item used / wrong / stale
kb propose --file proposal.json                     # a change, held for review
kb scope                                            # which KBs and projects this directory sees
```

`bin/kb` and the `knowledge` MCP server (`lib/kb/mcp-server.mjs`, stdio) are two front ends over
the same seven operations in `lib/kb/access.mjs` — `kb_search`, `kb_get`, `kb_traverse`,
`kb_retrieve`, `kb_rca_lookup`, `kb_feedback`, `kb_propose`. Neither has a store of its own:
the coding KB is read through obs-api (`/api/retrieve` for ranking, `/api/v1/*` for entities and
relations), the OKB through OKM (`/api/okm/rca/lookup`, `/api/v1/*`). If one KB is down, the
other still answers and the result carries a warning.

| | |
|---|---|
| **The CLI** | always available; the `/kb` skill tells an agent when to reach for it, so it costs nothing per session |
| **The MCP server** | **opt-in**: `CODING_KB_MCP=1 coding --claude` adds it to that launch; `kb mcp-entry [--config]` prints an entry for any other MCP config. Off by default so seven tool schemas (about 850 tokens) do not ride along in every session before the tools have shown they earn it |
| **Scope** | the coding KB is filtered to the teams of the repository you are in (`CODING_TEAMS` overrides). The OKB is visible to teams `raas` / `kpifw` (`CODING_KB_OKB_TEAMS`), or with `CODING_KB_OKB=on` |
| **Feedback** | `kb feedback` appends to `<data home>/var/kb-feedback/<date>.jsonl`, on this machine only; trust and the gap miner read it |
| **Proposals** | `kb propose` submits a changeset with source `agent`; the curation policy holds every one ([Curation & Review](../knowledge-bases/curation.md)) |
| **In the agent box** | the box cannot reach obs-api or OKM itself, so the host starts a knowledge server per box (`scripts/agent-box.mjs`, `lib/sealed-box/mcp-relay.mjs`) and `kb` in the box talks to it |

`kb retrieve` fills its budget (default 3000 tokens, the hook's) with text: the matches first,
extended toward their full text, then one-hop neighbours of the top hits. Items it had to cut say
`truncated`; `kb get` returns them whole. On the evaluation scenarios the pack answers as well as
injection at about the same size ([Knowledge-Base Evaluation Gate](../measurement/kb-eval.md)).

## Agent Adapters

### Claude Code (per-prompt injection)

The Claude adapter runs as a `UserPromptSubmit` hook. `scripts/build-claude-runtime-config.mjs` installs it with the feature `observations` (global — works in all projects); in an agent box it runs from the box's managed policy and reaches retrieval through the box's knowledge relay. On every substantive prompt (4+ words, not a slash command):

1. Reads prompt from stdin JSON
2. Calls retrieval service with prompt as query + project context
3. Writes JSON to stdout with `additionalContext` field
4. Claude sees the knowledge as a `<system-reminder>` block

**Fail-open**: 4.5-second HTTP timeout (room for the server-side relevance judge), 5-second safety ceiling — 12 s and 15 s inside an experiment cell. Any error exits 0 with no output, so a retrieval outage gives you an ordinary conversation rather than a hung prompt.

### OpenCode, Copilot, Pi (session-start baseline)

These adapters run once at session start via `launch-agent-common.sh`:

| Agent | Context File | Mechanism |
|-------|-------------|-----------|
| OpenCode | `.opencode/knowledge-context.md` | Custom instructions file |
| Copilot | `.github/copilot-instructions.md` | Workspace context (marker-based merge) |
| Pi | `AGENTS.md` in pi's config dir | Read via pi's own context-file discovery |

The launch system calls `_inject_knowledge_context()` at step 12.5, which dispatches the appropriate adapter with a 10-second timeout. For Copilot this is only the **baseline** — task-relevant per-turn injection is layered on top (see below).

### GitHub Copilot (per-turn, version-adaptive multi-channel)

On top of the session-start baseline, Copilot injects fresh knowledge **per turn** through its native filesystem hooks (`.github/hooks/hooks.json` → `lib/agent-api/hooks/copilot-bridge.sh` → `knowledge-injection-copilot-posttool.js`).

**The churn problem.** A Copilot filesystem hook can only inject context the model reads via an `additionalContext` field, and *which* event's `additionalContext` is honored changes version to version:

| Copilot version | Honored per-turn channel |
|-----------------|--------------------------|
| ≤ 1.0.71 | `postToolUse` only (`userPromptSubmitted` output is dropped) |
| 1.0.72 – 1.0.x | `userPromptSubmitted` (honored & reliable; `postToolUse` went flaky) |
| unknown / ≥ 1.1.0 | *undetermined* — treated as fail-safe |

A single fixed channel is therefore never upgrade-safe.

**The design — the emit set is the dedup.** `copilot-channel-capabilities.js` maps the installed version (via `copilot --version`, file-cached 6 h) to the set of channels to emit on, and that set is itself the deduplication:

- **Known single-honored version** → emit on that one channel ⇒ injected exactly once, no duplication.
- **Unknown / newer version** → fail-safe: emit on **both** `postToolUse` and `userPromptSubmitted` (tolerating one duplicate to *guarantee* delivery), and log a note to extend the map.

This deliberately rejects "emit everywhere, then suppress after the first hit": on 1.0.71 the `userPromptSubmitted` hook process runs first and emits, but Copilot silently drops it — so suppression would kill the `postToolUse` channel that actually works. Keying the emit set to the version avoids that trap.

**Mechanics.** The injector runs in two modes from the bridge:

| Mode | Fires on | Behavior |
|------|----------|----------|
| `prompt` | `userPromptSubmitted` | Starts a fresh turn; stashes the prompt + resolved plan. If the plan includes `userPromptSubmitted`, retrieves and emits `additionalContext`. |
| `tool` | `postToolUse` | If the plan includes `postToolUse` and it hasn't emitted this turn, injects (reusing the cached block if the prompt channel already retrieved). Once per turn. |

Retrieval runs **at most once per turn** — the retrieved block is cached in a per-session stash (`$TMPDIR/coding-copilot-kb/<sid>.json`), so the fail-safe second channel reuses it rather than making a second HTTP call. Fail-open throughout: a disabled toggle, a short/slash prompt, no plan, or any error emits a no-op and never blocks a request.

**Prerequisites.** Copilot gates all filesystem hooks behind two settings that are OFF by default — without them the hooks never fire, silently; `install.sh install_copilot_file_hooks` sets both:

- `enableFileHooks: true` in `~/.copilot/settings.json`
- the repo folder present in `trustedFolders` in `~/.copilot/config.json`

**Diagnostics & overrides.** `scripts/verify-copilot-hook-injection.sh` runs a deterministic firing check plus an N-run, neutral-token injection probe per channel — run it after any Copilot upgrade, and feed the delivering channel back into `KNOWN_RANGES`. `COPILOT_KB_CHANNELS` forces the channel set (or `none` to disable); `COPILOT_VERSION` overrides the version the resolver reasons about (for tests).

## Working Memory

Every retrieval response begins with a Working Memory section containing:

- **Project structure**: Top-level Project + Component nodes from the Knowledge Graph (e.g., "LSL System", "ETM Pipeline", "Docker Services")
- **Current state**: Active milestone, current phase, status from STATE.md
- **Known issues**: Blockers/concerns from STATE.md
- **Previous session** (if switching agents): Summary from the previous agent's session state file

Budget: 300 tokens, enforced via `gpt-tokenizer`. Progressive truncation: drop descriptions first, then components, then fall back to project + state only.

## Per-Agent Profiles

Each agent gets differently weighted retrieval results based on their typical work patterns:

```json
{
  "claude": { "insights": 1.3, "digests": 1.2, "kg_entities": 1.0, "observations": 0.9 },
  "opencode": { "insights": 1.0, "digests": 1.0, "kg_entities": 1.2, "observations": 1.1 },
  "copilot": { "insights": 0.9, "digests": 1.0, "kg_entities": 1.3, "observations": 1.1 },
  "pi": { "insights": 1.1, "digests": 1.3, "kg_entities": 1.0, "observations": 1.0 }
}
```

Profiles are applied as multipliers during RRF fusion. Unknown agents fall back to default weights (all 1.0).

## Cross-Agent Continuity

When you switch agents mid-task (e.g., Claude → OpenCode), the new agent receives context from the previous session:

1. On agent exit, `write-session-state.js` captures: agent name, project, timestamp, recent files, key decisions
2. Written to `.coding/session-state.json` (gitignored)
3. On next agent start, working memory reads the state file
4. If the previous agent is different AND within 2 hours: injects a "Previous Session" section
5. Same agent restart or stale session: no injection — the aim is handover, not repetition

## Configuration

| Setting | Location | Default | Purpose |
|---------|----------|---------|---------|
| Token budget | retrieval call parameter | 3000 (Claude), 1000 (other adapters) | Total injection size |
| Working memory budget | `working-memory.js` WM_BUDGET | 300 | Fixed WM prefix size |
| Relevance threshold | retrieval call parameter | 0.70 (Claude, Copilot per-turn), 0.65 (session-start adapters) | Minimum score for inclusion |
| HTTP timeout | `retrieval-client.js` / `knowledge-injection-hook.js` | 4500ms (12000ms in an experiment cell) | Retrieval call timeout |
| Safety timeout | `knowledge-injection-hook.js` | 5000ms (15000ms in an experiment cell) | Absolute hook ceiling |
| Min words for injection | `knowledge-injection-hook.js` | 4 | Short prompt filter |
| Agent profiles | `config/agent-profiles.json` | per-agent | Tier weight multipliers |
| Preview length | `src/embedding/preview.ts` `SUMMARY_PREVIEW_CHARS` | 3300 chars | Most any item can contribute (re-index to change) |
| Session staleness | `working-memory.js` | 2 hours | Cross-agent window |
| Copilot channel set | `COPILOT_KB_CHANNELS` env | version-resolved | Force Copilot injection channel(s), or `none` to disable |
| Copilot version override | `COPILOT_VERSION` env | detected | Version the channel resolver reasons about (tests) |
| Copilot file hooks | `~/.copilot/settings.json` + `config.json` | off | `enableFileHooks` + `trustedFolders` gate all Copilot hooks |
