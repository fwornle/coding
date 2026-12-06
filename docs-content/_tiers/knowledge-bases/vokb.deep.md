## What VOKB shows

The OKB holds operational knowledge about two data-processing pipelines, **RaaS**
(reprocessing) and **KPI-FW** (the KPI framework), plus a **General** domain for what applies
to both. Every entity sits in one of two **layers**:

| Layer | Holds | Examples |
|---|---|---|
| **Evidence** | what was observed | Incident, Symptom, Job, Service, Session, DocumentSource |
| **Pattern** | what was concluded | FailurePattern, RootCause, Resolution, Risk, Decision |

The OKM server builds it from RCA reports and documentation, through an LLM pipeline — see
[Knowledge Bases](index.md#operational-knowledge-okb) for how, and where it is stored.

## Opening it

```bash
vkb okb            # http://127.0.0.1:3032/viewer/okb
vkb okb --no-open  # print the URL
```

or **VOKB** in the top bar of VKB. `?mode=kg` in the URL opens the graph instead of Issue
Triage. Switching between VKB and VOKB starts the other system clean.

## Layout

The top bar is VKB's (system switch, theme, keyboard help), with a mode switch: **Issue
Triage** · **Knowledge Graph** (key **m**). Below it, the **left rail** — the same in both
modes — and the centre, which is either Issue Triage or the graph with a details sidebar.

Above the centre, the OKB's numbers: nodes, edges, evidence, patterns, orphans and
connectivity, then **LIVE** — or, after a snapshot was restored, an amber
**@ abc1234 · message** naming it.

## Issue Triage

![Issue Triage: the incident list with Trending Patterns, and "Job Not Accepted" with its symptoms and failure patterns](../images/vokb-issue-triage.png)

**Left:** *Search incidents…* (with "31 of 31 incidents"), the **Trending Patterns** strip —
the five patterns recurring most, ▼ for all ten; a click opens the pattern in the graph — and
the incidents, each with its date, its number of connections and its domain.

**Right**, for the selected incident: a header (name, type, domain, date) with **View in
Graph**, then its RCA chain, one section per kind of entity:

| Section | |
|---|---|
| 🔴 **Symptoms** | what was seen |
| 🟡 **Failure Patterns** | the recurring shape of the failure |
| 🟣 **Root Causes** | why it happened |
| 🟢 **Resolutions** | what fixed it |
| 🟠 **Risks** | what could make it happen again |
| 🔵 **Decisions** | what was decided about it |

Each card names its relation to the incident ("has symptom", "derived from"); click one to
open it in the graph. **Sources & Evidence** lists the links found for the incident, grouped
by kind — Argo workflows, Grafana dashboards, RaaS jobs, documentation.

## The Knowledge Graph

### Reading it

| Encodes | How |
|---|---|
| domain | shape: RaaS ● circle, KPI-FW ◆ diamond, General ■ square |
| layer and class | colour: evidence blue, pattern amber, business and documentation green |
| source authority | ring: official documentation, team knowledge, automated RCA |
| connectedness | size: more connections, bigger node |

The **Legend** at the bottom of the left rail spells this out, with the edge styles
(derived from, caused by, correlated with, relates to).

By default only the selected node's edges are drawn; **Show All Relations** draws every edge
(with **Labels** for their types).

### Selecting

Click a node: the camera fits its neighbourhood, its neighbours stay lit and everything else
fades, and **Entity Details** opens on the right. Click the background to clear it.

![The incident in the graph: neighbourhood lit, Entity Details on the right](../images/vokb-entity-details.png)

With nothing selected, the right sidebar lists **Recent Entities** — the 50 most recently
updated, with layer, class, age and domain; click one to select it.

![Search for "sigv4": four matches, and Recent Entities on the right](../images/vokb-search.png)

### Entity Details

- **Back** / **Forward** — move through everything you have selected.
- **Tour (N)** — walk the selected node's N related nodes one at a time, causes first. Before
  it starts, the stops flash on the graph; during it, a **Guided Tour** box shows *i / n* with
  **Prev**, **Next** and **Exit** (which returns to where you started), and the next stops
  pulse. The tour counts the starting node as stop 1, so *Tour (9)* is 10 stops.
- Badges: type, class, layer, domain, and a **confidence** percentage.
- Tabs **Default · Evolution · Confidence · Timeline** (when the entity has merge history):
  Evolution shows how its description was built up run by run; **Confidence** breaks the
  score down — base, confirmation bonus, run diversity, evidence backing, quality bonus,
  temporal decay, segment consensus — and says whether the server or the browser computed
  it; Timeline lists dated events.
- **Relationships (N)** grouped by type; click a neighbour to go there.
- **Sources & Evidence (N links)** — documentation opens in a **Source Document** window,
  RaaS jobs in a **RaaS Job Details** window; other links open in a new tab.
- **Occurrence History** and **Raw Metadata**.

![A guided tour at stop 3 of 10](../images/vokb-guided-tour.png)

![The Confidence tab: score breakdown](../images/vokb-confidence.png){ width="380" }

## Left rail

**Header:** *VOKB · Server Connected* (or *Server Unavailable*), and three buttons:
**LLM**, **Stats**, **>_ Logger** — see [Settings and history](#settings-and-history).

**Search** asks the server once you have typed two characters and lists up to ten matches;
matching nodes stay bright in the graph, the rest fade. Click a match to select it.

**Filters** — tick boxes with counts, all view only:

| Filter | |
|---|---|
| **Layer** | Evidence, Pattern |
| **Domain** | RaaS, KPI-FW, General |
| **Ontology Class** | grouped as the ontology groups them: upper ontology (execution model, failure model) and the lower ontologies (RaaS, KPI-FW, Business, Other); *all \| none* per group |

**Display:**

| Toggle | |
|---|---|
| **Show All Relations** | every edge, not just the selection's (**Labels** adds their types) |
| **Show Clusters** | coloured halos around densely linked groups |
| **Merged Only** | only nodes with content from more than one ingestion run |
| **Hide Documentation** | hides the green business and documentation nodes (Decision, Requirement, DocumentSource…) |

![Show Clusters: halos around connectivity clusters](../images/vokb-clusters.png)

### Trending Patterns

The patterns recurring most, with a score and how often each occurred in the 7 / 30 / 90
days **before the last ingestion**. The section names that date at its top ("as of *date*
(last ingestion)"), so a knowledge base that has not been fed for a while still says what
recurred. Click a pattern to open it in the graph.

![Trending Patterns, counted back from the last ingestion](../images/vokb-trending.png){ width="280" }

### Cross-Pipeline Correlations

Links between patterns of *different* domains — a RaaS failure and a KPI-FW failure with the
same cause. **Run Analysis** computes them (and **writes** them into the OKB as
`CORRELATED_WITH` edges, replacing the previous ones); it takes under a second. Each result
shows *source → target*, its kind and a confidence:

| Kind | Means |
|---|---|
| **Infra** | the two share infrastructure — at least two common services, nodes or components |
| **Root Cause** | same class and type, *and* backed by the same evidence |
| **Temporal** | they occur within a day of each other — skipped when the whole knowledge base's occurrences are bunched too closely (ingestion dates rather than incident dates) for that to mean anything |

![Correlations after Run Analysis](../images/vokb-correlations.png){ width="280" }

Click a result for the **Correlation Analysis**: what the kind means, the shared concepts,
both patterns with their connections, and the *bridge entities* that link them.

![Correlation Analysis: two patterns sharing iceberg-ingest, waitForRefData and the sr_sgtl_kpi container](../images/vokb-correlation-detail.png)

It needs both RaaS and KPI-FW data; with only one, the panel says so.

### RCA Operations

Feeds the OKB from RCA runs (the directories under the OKM repo's `.data/rca/`). Every
**Ingest** button **writes** to the OKB.

![RCA Operations: KPI-FW, RaaS and end-to-end RCA runs, each with Ingest](../images/vokb-rca-operations.png){ width="280" }

| Control | |
|---|---|
| **Force re-ingest** | ingest again even if the content was ingested before |
| **KPI-FW** / **RaaS** / **E2E RCA** | the RCA runs found, with their number of findings; **Ingest** (or **Ingest All** / **RaaS** / **KPI-FW** for an end-to-end run) |
| **Quick Ingest (latest)** | the newest run of each kind |
| **Refresh** | look for new runs |

While an ingest runs, a progress bar, the current finding and the stage chips **Extract →
Dedup → Store → Synthesize → Resolve** stay visible even with the section collapsed (hover a
chip for the provider, model and duration it used), with **Cancel**. Afterwards: "Done: …
extracted, … stored", and any errors.

## Settings and history

### LLM

Which models the ingestion pipeline uses. **Save** writes the settings to the OKM server.

- **Providers & Quality** — the quality level (Fast · Standard · Thorough), the model per
  tier for each provider, and the **provider priority**: the first available provider in the
  list serves the call.
- **Pipeline Steps** — which tier (fast · standard · premium) each step uses. Resolve uses
  the Dedup tier.

![LLM Ingestion Settings: Providers & Quality](../images/vokb-llm-settings.png)

![LLM Ingestion Settings: tier per pipeline step](../images/vokb-llm-pipeline.png)

### Stats

- **History** — every ingestion run: entities extracted, merged and stored, tokens in and
  out, LLM calls, quality, time and errors; totals on top, and per provider. Click a run for
  its numbers.
- **Snapshots** — every git commit that changed the OKB's exports, with its node and edge
  counts per domain. **Restore** loads that snapshot into the OKB (it **writes**); the stats
  then show **@ hash · message** instead of LIVE, and the snapshot is marked *Active*.
  Restoring the newest commit returns to live. A server restart is always live again.

![Ingestion history](../images/vokb-ingestion-history.png)

![Snapshots: git commits of the OKB exports, each restorable](../images/vokb-snapshots.png)

### Logger

Which of the viewer's log levels and categories go to the browser console. Stored in the
browser; it changes nothing on the server.

![Logging configuration](../images/vokb-logging.png)

## Keyboard

| Key | Does |
|---|---|
| **m** | Issue Triage ↔ Knowledge Graph |
| **Esc** | close a dialog, or step back one selection level |
| **?** | keyboard shortcuts |

## When it shows nothing

| Symptom | Check |
|---|---|
| *Server Unavailable* | `curl -s localhost:8090/api/health`; `docker ps` — is `okb-services` up? |
| "No incidents in knowledge base" | nothing ingested yet: RCA Operations → **Quick Ingest** |
| Correlations: "Requires both RaaS and KPI-FW data" | one domain is empty — ingest the other |
| "No RCA data found" | no RCA runs under the OKM repo's `.data/rca/` |
| The numbers show **@ hash** | a snapshot is restored — Stats → Snapshots → **Restore** the newest one to return to live |

## Behind it

VOKB is the OKM viewer's own layout (Issue Triage, its rail, Entity Details, the guided
tour), running inside the unified viewer (`integrations/unified-viewer/src/shells/vokb/`);
the OKM server also serves that original viewer on `:3002`. VOKB reads the OKM server's
`/api/v1/*` (the km-core surface both knowledge bases share) and `/api/okm/*` (triage,
trending, correlations, ingestion, LLM settings, snapshots). The OKM server is built from
`rapid-automations/integrations/operational-knowledge-management`.
