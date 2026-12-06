The coding knowledge base is fed by two paths that write into the same km-core graph:

| Path | When | Produces |
|------|------|----------|
| **Online learning** | continuously, in every coding-managed agent session | observations → digests → insights |
| **wave-analysis** (the "ukb" pass) | on demand | the component hierarchy (Project → Component → SubComponent → Detail) and an insight document per entity |

This page is about the second: what it produces, how to run, watch and debug it, what it
costs, and where its results go. The [Knowledge Bases overview](../knowledge-bases/index.md)
explains the knowledge base as a whole.

## What the pass produces

wave-analysis describes the code *as written*, organised as a hierarchy rooted in the coding
project:

- **L0 Project** and **L1 Components** — one entity per component in the component
  manifest (`integrations/semantic-analysis/config/component-manifest.yaml`, the
  authoritative list of the coding project's components)
- **L2 SubComponents** — seeded from the manifest and extended by what the analysis
  discovers in the code; newly discovered sub-components are written back into the manifest
- **L3 Details** — discovered from the code alone
- **Insight documents** — a markdown article per entity, with PlantUML diagrams for L1 and
  L2 entities (L0 is too broad and L3 too narrow to diagram)

Each entity is classified against the ontology and carries its provenance: the run that
created it, and the sessions behind it.

## How a run works

The workflow definition is `integrations/semantic-analysis/config/workflows/wave-analysis.yaml`;
the engine is `WaveController` (`src/agents/wave-controller.ts`). Waves run in order, each
producing the parents the next one attaches children to, and each persisting its entities
before the next starts, so a run that dies halfway keeps what it finished.

| Step | What happens |
|------|--------------|
| **Wave 1** — L0 + L1 | Loads the manifest and the existing graph; refreshes the code-graph index (graphify's `graph.json`); scans the repo's `.md` and `.puml` documentation for context; then one LLM survey per component |
| **Wave 2** — L2 | One agent per component expands it into sub-components |
| **Wave 3** — L3 | Detail entities discovered from the code |
| **KG operators** | Six post-processing operators over all three waves: context enrichment (`conv`), core/non-core roles (`aggr`), embeddings (`embed`), deduplication (`dedup`), relation prediction (`pred`, a score over similarity and graph structure, no LLM), and merge into the graph (`merge`) |
| **Wave 4** — insights | Insight documents and diagrams for the entities the waves produced |

Within waves 1–3, every wave goes through the same sub-steps: **analyze → QA → classify →
persist**. The QA step scores the wave's output; a wave that scores below 60 is re-run
once with the QA findings as feedback, and the better of the two results is kept. Up to
four agents run in parallel within a wave, and the run stops at the first wave that fails.

### Inputs

- **The code**, read directly and through the code graph. If the graphify index is not
  available, the run continues with LLM-only observations.
- **The repository's documentation**.
- **What online learning has already recorded.** Before wave 1, the run indexes the
  insights the session recorder has attached to each hierarchy node, and the waves use them
  as evidence. The waves do *not* re-read raw session transcripts: the recorder has already
  distilled and redacted them.

### Full re-analysis every time

Every run surveys the whole repository from the manifest and merges the result into the
existing graph: entities it already knows are updated, not duplicated. There is no
incremental mode and no checkpoint for wave-analysis, so "ukb" and "ukb full" mean the same
run.

The coordinator workflows — `batch-analysis`, `incremental-analysis` and
`complete-analysis` — are separate workflows that do keep a checkpoint in
`.data/workflow-checkpoints.json` (`semantic checkpoint reset --days-ago <n>` moves it).
They are not the "ukb" pass.

## Running it

The `semantic` CLI (`bin/semantic`) posts to the semantic-analysis service in the
`coding-services` container (`:3848`), which hands the run to obs-api:

```bash
semantic workflow run wave-analysis --team coding           # production run
semantic workflow run wave-analysis --team coding --debug   # debug run (see below)
semantic workflow status                                    # progress of the current run
```

In an agent chat, "ukb" or "ukb full" makes the agent's `/semantic` skill run the first
command, and "ukb debug" the second.

The run executes **inside obs-api** (`:12436`), because obs-api holds the one live km-core
store and is its only writer; a separate process could not open it. This has consequences:

- **The command is asynchronous.** It returns a workflow id immediately; the run goes on in
  obs-api.
- **One analysis run at a time.** Asking for the workflow that is already running attaches
  to it. Asking for a *different* analysis workflow is refused with "Workflow NOT
  started: <x> is running".
- **obs-api must be up.** If it is not, the CLI reports "Could not reach obs-api" and does
  not start anything. Restart it with `launchctl kickstart -k gui/$(id -u)/com.coding.obs-api`.
- **Restarting obs-api kills a run in progress.**

### Cancelling

Use **Cancel Workflow** in the dashboard's run view, or:

```bash
curl -X POST localhost:12436/api/workflows/cancel
```

Cancelling is cooperative: the run stops at the next step boundary, which can take as long
as the step in progress.

## Watching a run

- **Dashboard** (`http://localhost:3032`): the **UKB Workflows** card on the Health tab opens
  the run view. The *Active* tab shows each wave and sub-step as it runs, with the LLM calls
  and tokens per step and the entity counts flowing through QA and persistence; **View
  Trace** opens the full per-step trace. The *History* tab keeps recent completed runs.
- **VKB**: while a run is active, a status panel at the bottom of the coding viewer shows
  per-step progress.
- **CLI**: `semantic workflow status`, or `curl localhost:12436/api/workflows/wave-analysis/status`
  for obs-api's own view (`activeWorkflow` names the run holding the lock).

Live progress is kept in `.data/workflow-progress.json`. When a run ends, a report is written to
`.data/workflow-reports/` and a trace to `.data/trace-history/` (the last ten are kept);
the History tab reads these.

## Debugging a run

`--debug` turns on three settings at once:

| Setting | Effect |
|---------|--------|
| **Mock LLM** | every LLM call returns a canned response, so the run costs nothing |
| **Single-step** | the run pauses before each step until you press **Step** in the run view |
| **Step into sub-steps** | **Into** also pauses at sub-steps (the ontology-classification stages, each KG operator) |

A debug run **writes nothing**: with mock LLM on, the persist steps, the KG operators and
insight generation are skipped, and the QA retry is not attempted (mock output always fails
QA). It shows you the shape of the run without changing the knowledge base.

The same switches are available in the run view while a run is active: an **LLM** selector
(Mock / Local / Cloud) and a **Single-step** checkbox, so you can pause a production run or
move a debug run to real LLM calls.

## Duration and cost

A production run of the coding repository takes about **45–75 minutes** (wave 3 and the
insight documents take the longest) and makes **several hundred LLM calls**. The report in
`.data/workflow-reports/` gives the duration of each wave for a particular run.

All LLM calls go through the rapid-llm-proxy and are tagged per sub-step
(`wave-analysis-wave1-l1emit`, `wave-analysis-wave4-insight`, …; the list is
`src/agents/process-tags.ts`). The tag lets you:

- see what each sub-step spent, on the dashboard's **Token Usage** tab;
- pin a particular provider and model to a sub-step in the proxy's routing settings, for
  example a cheaper model for classification and a stronger one for insight documents.

The cost is attributed to the project being analysed. There is no separate budget setting
for the pass; cost is controlled through routing. See [LLM routing](../architecture/llm-routing.md).

## Where the results go

Each wave writes into obs-api's live store as it persists. obs-api exports the graph per
project into that project's learning checkout; for the coding repository that is its
coding-history checkout:

| Path (in the coding repo) | Contains |
|---------------------------|----------|
| `.coding/kb/knowledge-graph/coding.json` | the entities and relations, including the hierarchy and insight entities |
| `.coding/kb/insights/*.md` | the insight documents |
| `.coding/kb/insights/puml/`, `.coding/kb/insights/images/` | diagram sources and their renders |

`knowledge-management/insights` in the coding repo is a symlink to `.coding/kb/insights`.

`.coding/` is its own git checkout. Changes there are committed automatically and locally
at the end of a session and every 30 minutes; nothing is pushed until you run
`coding sync --push`. A teammate who pulls gets the knowledge through obs-api's merge on its
next load, with no analysis run needed. See [Per-Repo Tenancy](../architecture/tenancy.md) and
[Teams & Shared Learning](teams.md).

The JSON exports are written by obs-api; do not edit them by hand. Change knowledge through
the API or by re-running the analysis.

## Looking at the result

```bash
vkb                 # opens http://127.0.0.1:3032/viewer/coding
```

[VKB](vkb-visualization.md) shows the hierarchy, each entity's insight document and its
provenance. [Reading the Graph](viewer-detail-levels.md) explains the levels.

## How it relates to online learning

The analysis pass is occasional; online learning never stops. Every agent exchange in a
coding-managed session becomes an observation; observations are consolidated into digests and
promoted to insights, each placed under the hierarchy node it is mainly about. That is
[Observational Memory](../core-systems/observational-memory.md).

The two paths meet in the hierarchy. wave-analysis builds the nodes and reads the insights
already attached to them as evidence; online learning attaches new insights to those nodes
between runs. Both end up in the same store, and from there in what is injected into
agents' prompts ([Knowledge Context Injection](../architecture/knowledge-injection.md)). The
vector index (Qdrant) is part of that retrieval side, not of the analysis pass.

## If you are looking for the older system

- `ukb` is not a shell command, and there is no semantic-analysis MCP server; the `semantic`
  CLI is the one entry point.
- The 14-agent batch pipeline with its orchestrator is not the "ukb" pass; wave-analysis is.
- Knowledge is not exported to `.data/knowledge-export/` and there is no
  `.data/ukb-last-run.json` checkpoint; it lives per project under `.coding/kb/`.
- The continuous-learning setup with a SQLite analytics database and a monthly budget
  (`config/knowledge-system.json`) is superseded by Observational Memory; cost is controlled
  through proxy routing.

## Troubleshooting

| Symptom | Cause and fix |
|---------|---------------|
| `semantic: no semantic-analysis service at http://localhost:3848` | The container is down: `cd docker && docker-compose up -d coding-services` |
| "Workflow NOT started … Could not reach obs-api" | obs-api is down: `launchctl kickstart -k gui/$(id -u)/com.coding.obs-api` |
| "Workflow NOT started: <x> is running" | Another analysis workflow holds the lock. Wait, or cancel it, then retry |
| Progress says `running` but nothing moves | obs-api was restarted mid-run, which ends the run. Start it again |
| Run is paused and never advances | Single-step mode is on (a debug run, or the checkbox in the run view). Press **Step**, or untick **Single-step** |
| A debug run finished but the graph did not change | Expected: debug runs use the mock LLM and skip persistence |
| Warning "CGR unavailable -- continuing with LLM-only observations" | The code-graph index could not be read; the run continues with less structural detail. See [graphify](../integrations/graphify.md) |
| Results not visible on another machine | `.coding/` is committed locally but not pushed: run `coding sync --push`, then pull on the other machine |
