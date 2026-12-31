## Opening the viewer

```bash
vkb              # open http://127.0.0.1:3032/viewer/coding
vkb okb          # the operational knowledge base (VOKB) instead
vkb --no-open    # print the URL, do not open a browser
```

`vkb`:

1. checks the `knowledge` feature is on (`coding-features status`) — it exits with the reason
   and the fix when it is off;
2. checks the container serves the viewer on `:3032`, and says to rebuild the image when the
   container is older than the viewer;
3. warns when obs-api does not answer on `:12436` (the page would open empty);
4. opens `http://127.0.0.1:3032/viewer/<system>` (macOS `open`, Linux `xdg-open`, WSL
   `wslview`; otherwise it prints the URL).

From the health dashboard (`:3032`): **Knowledge viewer** in the Health page header (with the
**Review** and **Align** counts beside it), and **Open in viewer** on the Observations, Digests,
Insights and Coverage pages. They all use one viewer tab: the first click opens it, later ones
switch to it. All are hidden while `knowledge` is off.

## Layout

![VKB with nothing selected](../images/viewer.png)

From top to bottom: the **top bar**, the **stats bar**, then three columns — **filters** on
the left, the **graph** in the middle, **details** on the right — and below them the
**session timeline**, the **footer** ("Showing 339 of 4002 nodes · 24842 edges") and the
**workflow status** bar.

## Top bar

| Control | Does |
|---|---|
| **Unified Viewer · VKB · VOKB** | switch between the coding knowledge and the operational knowledge base. The other system starts clean: selection, search and filters belong to one system |
| **Knowledge Graph** | the mode switch; VKB has only the graph (VOKB adds Issue Triage) |
| **Blood version** | opens the experimental [Blood](https://github.com/anomalyco/blood) port of VKB on the same data (`?ui=blood`); its **JS version** button leads back. Only shown when the `blood` repo sits next to `coding` and is built (`tools/build.sh` there). VOKB and Changes always use the JS viewer |
| Radio icon | the [observation stream](#live-observation-stream); a green badge counts observations that arrived while it was closed. Key **t** |
| Workflow icon | the renderer: **D3** (default — shapes, labels, ancestry traces) or **Sigma** (WebGL, for very large views). Only the view changes |
| Sun / moon | theme: **System** (default, follows the OS), Light or Dark. Remembered per browser |
| Keyboard icon | keyboard shortcuts (also **?**) |

## Stats bar

nodes · edges · evidence · patterns · orphans · connectivity — for the whole graph, not just
what is on screen. *Connectivity* is the share of nodes with at least one edge (not the size
of the largest connected component). On the right, **LIVE** (pulsing) while the live stream
is connected, **Polling** when it fell back to reading every 30 s, **Connecting…** at start.
"Could not load stats" with a red line means obs-api did not answer.

## The graph

Each node's **shape** says what kind of thing it is, its **colour** how far down the
hierarchy it sits and where it came from:

| Shape | Classes |
|---|---|
| hexagon | System, Project, Feature |
| square | Component, SubComponent, Service, File, Contract |
| diamond | Insight, Digest, Pattern, LearningArtifact |
| triangle | RuntimeDiagnostics |
| circle | Detail, Observation, anything else |

Knowledge from the batch analysis pass is blue/teal (dark for a System, lighter going down
to a Detail); knowledge learned **online** from sessions is pink, with a pink ring.

Drag to pan, scroll to zoom, drag a node to move it. **Click a node** to select it: it gets a
red ring, its path up to the root is drawn, related nodes get a light-blue halo, and its
details open on the right. Click the background to clear the selection; **Esc** steps back.

![LiveLoggingSystem selected: its ancestry path on the canvas, and the Entity panel](../images/viewer-details.png)

**Sigma** (renderer button) draws the same graph with WebGL: faster for thousands of nodes,
with zoom buttons in the corner; double-click a node to expand its neighbours.

![The same view in the Sigma renderer](../images/viewer-sigma.png)

When nothing can be drawn, the canvas says why: *No entities yet* (empty store), *No
matches* with **Clear filters** (the filters exclude everything), or that the server is not
reachable, with **Retry**.

## Filters (left)

The rail collapses to a strip with the chevron or **f**.

![The filter rail with Scope open: Teams / Views, then the levels](../images/viewer-filter-rail.png){ width="260" }

**Search** (key **/**) narrows the graph by name or description as you type.

**Detail level** decides how much of the hierarchy is drawn:

| Level | Draws |
|---|---|
| **Full** | every row |
| **Overview** (default, ≤40) | rolled-up rows hidden, sub-components collapsed into their component |
| **Summary** (≤10) | roll-up parents and the architecture backbone only |

Below it, "339 nodes · 7 unanchored": *unanchored* (amber) are drawn rows with no project
above them — the [Graph quality](#graph-quality) navigator says why. [Reading the
Graph](viewer-detail-levels.md) explains the levels in depth.

**Legend** lists only what is on screen. Click a class (Project, Component, Insight…) or a
relationship type to hide or show it; *all* / *none* reset the group.

The four collapsed groups below refine the view further:

| Group | Contains |
|---|---|
| **Scope** | **Teams / Views** — projects, teams and saved views; starts from the selection in Dashboard → Teams (see [Teams & Shared Learning](teams.md)). **Level** — L0–L3. **Ontology Class** — the classes, grouped as the ontology groups them |
| **Knowledge source** | Batch (the analysis pass), Online (learned from sessions), or Combined (default) |
| **Content** | Hide Documentation · Show stale (code gone) · Show debug entity types (Observation, Digest) |
| **Structure** | Hide rolled-up rows · Aggregates only · Collapse sub-components (with a per-component expander list). The detail level sets these; changing one by hand shows a *custom* tag |

All of these change only the view; nothing is written.

## Navigators (left, below the filters)

### Trending insights

Insights whose occurrences are increasing, refreshed every minute: a sparkline, a score and
the 7/30/90-day counts. Click one to select it.

![Trending insights](../images/viewer-trending.png){ width="260" }

### Hierarchy

The System → Project → Component → SubComponent → Detail tree, each row with how many
descendants it has. **Click a row** to narrow the graph to that subtree — a *Focused on …*
chip appears above the graph; click the row again or the chip's × to go back. At the
**Overview** level a focused component is drawn collapsed; switch to **Full** to see
everything inside it:

![Focused on LiveLoggingSystem at the Full level: the component's whole subtree](../images/viewer-hierarchy-navigator.png)

Search the tree with **g** then **h** (or Cmd/Ctrl+F inside it). Where *intent* entities
exist, a **Code / Intent** switch shows the tree by what the code is *for* instead of where it
lives.

### Graph quality

How well the graph hangs together, and two repairs:

- **Attribution** — drawn rows with no project above them, by reason (*parent recorded but
  unused*, *claimed by a project with the wrong class*, *broken reference*, *nothing claims
  these*). **Place N rows using the recorded parent** fixes the first kind.
- **Evidence** — rows missing sources or occurrences that can be recovered from data the
  graph already holds (an insight document, evidence edges). **Add sources to N rows** writes
  them.
- **Store hygiene** — share placed under a project, orphans, self-edges, duplicate edges.

![Graph quality](../images/viewer-graph-quality.png){ width="260" }

The two buttons **write to the knowledge graph**; everything else in the viewer only reads.

## Details (right)

### History

With nothing selected, the newest insights, digests and observations (within the Teams
filter), each with a source badge — *Online* (pink) or *Batch* (blue) — a one-line headline,
its age and team. Click one to select it.

### The selected entity

- **Header** — name, class, level, parent, when it was created and last confirmed.
- **View Insight Document** — when the entity has a written article: it opens rendered, with
  its diagrams; links to other insight documents open in the same window, with **←** back.

  ![An insight document](../images/viewer-insight-document.png)

- Four tabs (keys **1**–**4**):

| Tab | Shows |
|---|---|
| **Default** | description (a headline, the full text behind *Full reference article*), identity, provenance (created by, confirmation count, last confirmed by, last run), **relationships** grouped by type — expand a group, click a neighbour to go there — **sources & evidence**, **occurrence history**, and the raw JSON |
| **Evolution** | how the description grew: one segment per run that confirmed it, colour-coded by run |
| **Confidence** | the overall score and label (*High · 82%*) and a score per description segment |
| **Timeline** | dated events: created, segments added, occurrences, evidence, resolutions |

![Evolution](../images/viewer-entity-evolution.png){ width="380" }
![Confidence](../images/viewer-entity-confidence.png){ width="380" }
![Timeline](../images/viewer-entity-timeline.png){ width="380" }

**Code it touches** (under Sources & Evidence, on a lesson) lists the files the lessons about
this entity cite, with how many lessons and when that was verified. Click a file to narrow
the graph to the lessons that cite it.

### Several selected

A timeline bar or a multi-select lists the entities under **Selected**: "21 items · 3 visible
· 18 hidden by the current filters". Hover a card to find its node; click it for its details.

## Session timeline (bottom)

One bar per recorded session in the window (**24h · 7d · 30d · 1y**) — dark blue for batch,
pink for online sessions; a running session has a ring, a session that produced nothing is
dimmed. **Click a bar** to select what that session taught (Cmd/Ctrl+click adds to the
selection); ←/→ move between bars, Enter selects, Esc clears.

![A session selected on the timeline: 21 entities listed on the right](../images/viewer-lsl-timeline.png)

## Workflow status (bottom)

"No workflows running." — or, while an analysis pass runs, its name, progress and current
phase. It opens by itself when a workflow starts; expanded, each step shows its progress, and
a failed step links to the dashboard to retry. Clicking a step selects the entity it is
working on.

## Live observation stream

The radio icon (or **t**) opens the **ETM Live Tail**: the observations your agents' sessions
produce, as they are written — time, agent (colour-coded: Claude, Copilot, OpenCode, Pi) and
summary, newest first, up to 100. A fresh observation is not yet linked to graph entities;
that happens when it is consolidated into a digest.

![The observation stream](../images/viewer-observation-stream.png)

## Keyboard

| Key | Does |
|---|---|
| **/** | focus search |
| **f** | collapse / expand the filter rail |
| **t** | open / close the observation stream |
| **1**–**4** | entity tabs: Default, Evolution, Confidence, Timeline |
| **g** then **h** | search the Hierarchy navigator (when it is open) |
| **Esc** | leave search, close a dialog, or step back one selection level |
| **?** | this list |
| ←/→, Enter | move along / select on the session timeline |

![Keyboard shortcuts](../images/viewer-keyboard-help.png){ width="420" }

## When it shows nothing

| Symptom | Check |
|---|---|
| "This command needs the 'knowledge' feature" | `coding-features set knowledge on` (or a learning tier) |
| `nothing answers on :3032` | `docker ps` — is coding-services up? Is `health` on? |
| `has no viewer build — its image predates it` | rebuild the image: `docker compose -f docker/docker-compose.yml build coding-services`, then `up -d coding-services` |
| `obs-api is not answering on :12436` | `curl -s localhost:12436/health`; Dashboard → Health |
| "Showing 0 of 0 nodes" for a long time | `curl -s 'localhost:12436/api/v1/entities?limit=1'` — is the store hydrated? |
| Old UI after an update | the image builds the viewer — rebuild it (as above) |
| A viewer window stays empty, or lacks teams and ontology classes, while others work | close or minimise some viewer windows: each visible viewer holds two live connections to `:12436`, and Chrome allows six per address across all tabs. Background tabs let theirs go, so this takes three or more viewers on screen at once |
| A focused component shows only itself | the Overview level collapses sub-components — switch to **Full** |

## How it is served

| Piece | Where | Role |
|---|---|---|
| `bin/vkb` | coding repo | feature gate, checks the container serves the viewer, obs-api check, opens the browser |
| `integrations/unified-viewer` | coding repo | the React app (Vite); `dist/` is its build, gitignored |
| `docker/Dockerfile.coding-services` | image build | `npm ci` + `vite build` of the viewer; ships `dist/`, not its `node_modules` |
| `lib/viewer/mount.mjs` | dashboard frontend (`:3032`, `static-server.js`) in coding-services | serves `dist/` under `/viewer/`, the app shell for every route, mounted before the dashboard's own catch-all |
| obs-api `/api/v1/*`, `/api/coding/*`, `/api/teams` | obs-api `:12436` (host) | the data the app reads |

The app's production build uses base `/viewer/` (`vite.config.ts`), so its assets resolve
under `/viewer/assets/` and never collide with the dashboard's routes. Hashed assets are cached
for good; the shell (`index.html`) is never cached, so a new build shows on the next load.
Every answer from the mount carries `X-Coding-Viewer: built` (or `not-built`, with a 503 page
saying how to get a build); `vkb` checks for it, because without the mount the dashboard's
catch-all answers `/viewer/coding` with its own shell, also a 200.

The page's origin does not matter for its data: the backend URLs are absolute (below) and
obs-api answers CORS for any loopback origin (`lib/network/local-only.mjs`).
`lib/viewer/` is bind-mounted into the container next to `static-server.js`, so the two always
match; the build itself is the image's.

### Systems and backends

| URL | Shows | Backend |
|---|---|---|
| `/viewer/coding` (VKB) | the coding knowledge graph | obs-api `:12436` |
| `/viewer/okb` (VOKB) | the operational knowledge base | OKM `:8090` |

Backends are fixed at build time (`src/config/system-endpoints.ts`); override with
`VITE_BACKEND_CODING_URL` / `VITE_BACKEND_OKB_URL` when building. Loopback addresses are
`127.0.0.1`, not `localhost` — see the comment there for the Chrome hang that taught it.

### When the build is redone

With every image build (`docker compose -f docker/docker-compose.yml build coding-services`,
and the release images on GHCR). The build is `vite build` only — not `npm run build`, which
type-checks first and would let a type error anywhere in the viewer keep everyone from opening
it. The step fails the image build if it produces no `dist/index.html`. Nothing builds the
viewer on the host any more.

### Feature gating

`vkb` is guarded by `lib/features/require-feature.sh` on `knowledge` (exit 2 with the reason
and the fix when it is off; `tests/features/cli-and-rules-gating.test.mjs`). The page is
served by the dashboard frontend, so it also needs `health` on (the default).

### Developing the viewer

```bash
cd integrations/unified-viewer
npm run dev            # http://127.0.0.1:5173/viewer/coding, hot reload
npm test               # vitest
```

The dev server reads the same obs-api. What everyone else sees is the image's build, so a
change to the viewer reaches `vkb` with the next image build. End-to-end specs live in
`tests/e2e/unified-viewer/` (`npx playwright test --project=unified-viewer`).

## History

Until 2026-09-08 `vkb` started a separate server, vkb-server, on `:8080`, with
`start/stop/status/logs/fg/port` subcommands. That server was retired when the unified viewer
replaced it (its experiment and kgbench APIs moved to obs-api first), and with it went the
command — leaving the viewer reachable only through its dev server until `vkb` came back as
this launcher. From 2026-10-05 obs-api served a host build (`:12436/viewer/`, built by the
installer and by `vkb` when stale); since 2026-11-28 the container serves the image's build on
`:3032`, so the host needs no npm and no build for it.

On 2026-12-05 VOKB moved into the unified viewer, and since 2026-12-06 both systems share the
viewer's top bar; a switch between them clears the selection, search and per-system filters.
