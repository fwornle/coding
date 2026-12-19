## Two knowledge bases, one library

Both graphs are built on **km-core** (`lib/km-core`, the `@fwornle/km-core` package): the
same entity and relation model, the same deduplication, the same ontology registry, the same
`/api/v1` REST surface. That is why one viewer can show both — it talks to two servers that
answer the same API, and adds a few calls specific to each.

## Coding knowledge

### What it holds

What your agents and the analysis pass have learned about the projects you work on:

- **Structure** — a hierarchy of *System → Project → Component → SubComponent → Detail*
  ([Reading the Graph](../guides/viewer-detail-levels.md) walks it).
- **Insights** — named lessons and patterns ("Background Task Verification Discipline"),
  many with a full insight document: a written article with diagrams.
- **Digests and observations** — the raw material insights are distilled from; hidden in the
  viewer unless you ask for them.

Every entity carries its provenance: which run created it, how often it has been confirmed
since, and which sessions it came from.

### How it is made

```mermaid
graph TD
  S["agent sessions<br/>Claude · Copilot CLI · OpenCode · Pi"] --> O["observations"]
  O --> D["digests"]
  D --> I["insights"]
  W["wave-analysis<br/>(on demand)"] --> H["component hierarchy<br/>+ insight documents"]
  I --> G[("obs-api :12436<br/>km-core graph")]
  H --> G
  G --> F["&lt;repo&gt;/.coding/kb/<br/>shared by git"]
  G --> INJ["prompt injection"]
  G --> V["VKB · /viewer/coding"]
```

Two paths feed the same graph:

| Path | When | What it produces |
|---|---|---|
| **Online learning** ([Observational Memory](../core-systems/observational-memory.md)) | continuously — every agent exchange in a coding-managed session | observations, consolidated into digests and promoted to insights |
| **Wave analysis** ([Building the Knowledge](../guides/knowledge-workflows.md)) | on demand: `semantic workflow run wave-analysis --team coding` (45–75 min) | the component hierarchy, insights and insight documents — from the code, its docs and code graph, and the insights online learning has already recorded |

The analysis pass is what people call **"ukb"** (update knowledge base). There is no `ukb`
command any more; saying "ukb" in an agent chat makes the `/semantic` skill run the command
above.

### Where it lives

obs-api (`:12436`, on your machine) is the one live store; it is the only writer. It persists
one JSON file per project into that project's own learning checkout:

| Path | Contains |
|---|---|
| `<repo>/.coding/kb/knowledge-graph/<project>.json` | the project's entities and relations |
| `<repo>/.coding/kb/insights/*.md` | insight documents |

`.coding/` is a separate git checkout per repo, so knowledge travels with the repository:
commits are local and automatic, pushing is `coding sync --push`. See
[Per-Repo Tenancy](../architecture/tenancy.md) and [Teams & Shared Learning](../guides/teams.md).

### What uses it

- **Your agents.** Relevant insights, digests and observations are injected into prompts,
  each with its `kb://` cite ([Knowledge Injection](../architecture/knowledge-injection.md)).
  For more, an agent asks with `kb search` / `kb retrieve`, or through the opt-in knowledge MCP
  server.
- **You**, through VKB.

## Operational knowledge (OKB)

### What it holds

Knowledge about operating two data-processing pipelines — **RaaS** (reprocessing) and
**KPI-FW** (the KPI framework) — plus a **General** domain for what applies to both:

- **Evidence** — incidents, symptoms, jobs, services, documentation sources: what was
  observed.
- **Patterns** — failure patterns, root causes, resolutions, risks, decisions: what was
  concluded, and what fixed it.
- **Correlations** — links between patterns of *different* domains that share
  infrastructure or evidence ("Cross-Pipeline Correlations").

### How it is made

```mermaid
graph TD
  R["RCA reports · documentation"] --> X["Extract"]
  X --> DD["Dedup"]
  DD --> ST["Store"]
  ST --> SY["Synthesize"]
  SY --> RS["Resolve"]
  RS --> G[("OKM server :8090<br/>km-core graph")]
  G --> F[".data/exports/<br/>git commits = snapshots"]
  G --> V["VOKB · /viewer/okb"]
```

The OKM server (Operational Knowledge Management, `:8090`, in the `okb-services` container)
ingests **RCA reports** and **documentation** through an LLM pipeline:

1. **Extract** — entities and relations from the text, guided by the ontology
2. **Dedup** — match against what the graph already knows
3. **Store** — write new entities, merge confirmations into existing ones
4. **Synthesize** — rewrite an entity's accumulated description into one summary
5. **Resolve** — merge near-duplicates across the whole graph

Ingestion is started from VOKB (**RCA Operations**), which lists the RCA runs found under
`.data/rca/`. Which LLM serves each step, and at what quality, is set in VOKB's **LLM**
dialog.

### Where it lives

In the OKM repository (`rapid-automations/integrations/operational-knowledge-management`):
a LevelDB store plus one JSON export per domain in `.data/exports/` (`raas.json`,
`kpifw.json`, `general.json`). Every git commit that touched those exports is a
**snapshot**, and VOKB can restore the graph to any of them.

### What uses it

- **People triaging an incident**, through VOKB's Issue Triage: the incident, its symptoms,
  root causes and known resolutions, with links to Argo, Grafana and RaaS jobs.
- **Tools**, through the OKM API — `POST /api/okm/rca/lookup` answers "what do we know about
  this failure?" in one call.
- **Agents**, through `kb rca` / `kb search` (or the knowledge MCP), when their repository is
  in team `raas` or `kpifw`, or with `CODING_KB_OKB=on`.

## Curated, trusted, cited — the same in both

Since December 2026 both KBs share one way of changing and one way of judging what they hold.
All of it lives in km-core, so it works the same for obs-api and the OKM server.

| | What it is | Read more |
|---|---|---|
| **Changesets** | every write is a changeset (who proposes it, why, on what evidence); the KB's `config/curation-policy.yaml` applies it, holds it for review or discards it — first matching rule wins, default hold | [Curation & Review](curation.md) |
| **Review queue** | held changesets wait in the viewer's **Changes** view (`?mode=changes`); the **Review N** count in the dashboard's Health header counts them | [Curation & Review](curation.md#reviewing) |
| **Undo and the gate** | applied changes record what they replaced; the scenario tests run after each wave-analysis run, RCA import and large bulk accept, and put a unit that made the KB worse back to held | [Knowledge-Base Evaluation Gate](../measurement/kb-eval.md) |
| **Trust** | a 0–1 score per entity from authority, freshness, verification and confirmations; ranking uses it, nothing below 0.35 is injected | [Knowledge Injection](../architecture/knowledge-injection.md#trust-and-citations) |
| **Citations** | `kb://<kb>/<entityType>/<id>` plus a source line on every injected item and every `kb` result | [Knowledge Injection](../architecture/knowledge-injection.md#citations) |
| **Gap mining** | a daily run that proposes fixes for what sessions needed and did not get (coding KB) | [Building the Knowledge](../guides/knowledge-workflows.md#gap-mining-what-the-kb-was-missing) |
| **One upper ontology** | both KBs' classes sit under the same seven categories; class edits are changesets | [Ontology](../core-systems/ontology.md) |

## One viewer for both

The **Unified Viewer** (`integrations/unified-viewer`) shows both graphs. The coding-services
container serves it on `:3032`:

| URL | Shows | Reads from |
|---|---|---|
| `/viewer/coding` (**VKB**) | the coding knowledge | obs-api `:12436` |
| `/viewer/okb` (**VOKB**) | the operational knowledge base | OKM `:8090` |

The two share the top bar (system switch, theme, keyboard help) but are laid out differently,
because they answer different questions: VKB is for exploring structure and provenance; VOKB
opens in Issue Triage, for working an incident. Switching between them starts the other
system clean — selection, search and filters belong to one system.

`vkb` opens VKB, `vkb okb` opens VOKB; `vkb --no-open` prints the URL instead. `vkb` needs the
`knowledge` feature (the learning install tiers).
