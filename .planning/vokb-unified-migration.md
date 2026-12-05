# VOKB → Unified Viewer migration plan

**Created:** 2026-12-05
**Goal:** `/viewer/okb` in the unified viewer renders and behaves exactly like the original VOKB
(`localhost:3002`), in every view. `/viewer/coding` (VKB) has no noticeable change.

**Original source:** `_work/rapid-automations/integrations/operational-knowledge-management/viewer/src`
(about 10.3k lines: React 18, Redux Toolkit, D3 7, Tailwind 3, react-markdown, mermaid).
**Target:** `coding/integrations/unified-viewer/src` (React 18, Zustand, Sigma + D3, Tailwind 3,
shadcn).

---

## 1. What is wrong today (gsd-browser, 2026-12-05)

Screenshots: `/private/tmp/claude-502/-Users-Q284340-Agentic-coding/8a1006f9-ff71-4cdb-9f86-6695652634e7/scratchpad/vokb/`
(`01`–`18` = original, `u01-okb.png` = unified).

| Area | Original VOKB | Unified `/viewer/okb` |
|---|---|---|
| Layout | left rail · mode tabs + stats in the top bar · graph · right sidebar (Entity Details / Recent Entities) | VKB layout: separate stats row, FilterRail, Entity/Markdown tabs, footer |
| Default mode | Issue Triage | Knowledge Graph |
| Stats | 1665 nodes, 5221 edges, 1321 evidence, 344 patterns, 44 orphans, 88% connected, LIVE | all "—", "Could not load stats", "Polling" |
| Graph | D3 force graph: clustered layout, shapes per domain (RaaS ● / KPI-FW ◆ / General ■), colours per layer (Evidence/Pattern × Execution/Failure, Business), source rings, labels | Sigma: one big ring, every class a grey circle, "1,665 unanchored" |
| Edges | all 5221, with focus mode (selected node's neighbourhood lit, rest faded, edge labels) | capped at 2000 of 5221 |
| Left rail | Search · Layer (Evidence/Pattern + counts) · Domain (RaaS/KPI-FW/General + counts) · Ontology Class tree (Upper: Execution / Failure model, Lower, Business; all/none per group; counts) · 4 toggles · Legend (Domains, Layers, Source, Relationships) · Trending Patterns · Cross-Pipeline Correlations (Run Analysis) · RCA Operations (ingest per run, E2E, Quick Ingest, Force re-ingest, Refresh) | VKB filters: Detail level, flat class legend, Scope, Knowledge source, Content, Structure, Trending insights, Graph quality |
| Header buttons | `LLM` (Ingestion Settings: quality level, provider priority, models per provider, pipeline steps; Save), `Stats` (Ingestion History: runs, tokens, per-provider, Snapshots tab with restore), `>_ Logger` | none |
| Right sidebar, no selection | Recent Entities (50, cards with class chip, layer chip, date, domain) | "History · 0 items" |
| Right sidebar, selection | Entity Details: Back / Forward, **Tour (n)**, title, chips (class, layer, domain, confidence %), sub-tabs Default / Evolution (provenance timeline) / Confidence (score breakdown) / Timeline (n events), Relationships grouped by type with expandable targets, Sources & Evidence grouped by source with links + age badges, Raw Metadata (JSON) | VKB entity panel |
| Tour | Guided Tour box: progress bar, Prev / Next, "1 / 5 — name", Exit; pulse ring on the graph | absent |
| Issue Triage | incident search, "31 of 31 incidents", Trending Patterns strip, incident list (connections, domain, date); detail = Symptoms / Root Causes / Resolutions cards with edge labels, "View in Graph" | a Phase-55 re-implementation |
| Markdown | full-screen MarkdownViewer (back/forward history, mermaid) | VKB Markdown tab |
| Theme | ☾/☀ toggle, light + dark | unified toggle; okb dark untested |

### Root causes

1. **Wrong approach in Phase 55/61.** VOKB was re-implemented inside VKB's generic panels with
   `system === 'okb'` branches, instead of porting VOKB's own components. That gave VKB's layout,
   VKB's Sigma renderer and VKB's coding-ontology layout (hierarchy anchoring → "1,665 unanchored",
   ring layout) to OKB data. `55-VERIFICATION.md` already rejected the result (score 6/10, OKB
   "hard regression").
2. **API contract drift.** Three different contracts are in play:
   - the live `okb-services` container (image built 2026-04-18) serves the **legacy** `/api/*`
     (`/api/export`, `/api/stats`, `/api/rca/status` → 200; `/api/v1/*`, `/api/okm/*` → 404);
   - the running `:3002` VOKB bundle is the April build and calls that legacy `/api/*`;
   - OKM source **HEAD** (commit `246390b`, Plan 44-09) rewrote both the server and the viewer to
     `/api/v1/*` + `/api/okm/*`, but was never rebuilt or redeployed.
   The unified viewer calls `/api/v1/stats`, `/api/v1/stream` and `/api/teams` on `:8090` → 404,
   hence "Could not load stats", and its 2000-relation cap.
3. **Missing features**: LLM / Stats / Logger, RCA Operations, Correlations, Tour, Recent Entities,
   Raw Metadata, D3 shapes, focus mode, MarkdownViewer + mermaid.


## 2. Approach: one core, one profile per system

**Decided 2026-12-05:** the unified viewer stays *unified*: a shared core plus a per-system profile.
Copying VOKB in as a second app was rejected (it would be a fork that only shares the URL).

The two original viewers share an ancestor: `memory-visualizer` (old VKB) and the VOKB viewer have
the same file set (`KnowledgeGraph/{GraphVisualization,NodeDetails,HistorySidebar,index}.tsx`,
`MarkdownViewer.tsx`) and have since diverged (≈1,450 changed lines in `GraphVisualization` alone).
The unified viewer's `D3GraphCanvas` is a port of the VKB variant. So most of the core exists; it
just encodes VKB's decisions.

Phase 55 tried a shared core and failed because okb was added as scattered `system === 'okb'`
branches while coding-only logic (hierarchy anchoring, detail levels, coding ontology layout) stayed
in the core. OKB data then went through coding's layout. The fix is an explicit boundary:

```
core (shared, system-agnostic)
  D3 graph canvas      shapes, colours, rings, labels, focus mode, zoom, selection
  entity detail shell  title, chips, sub-tabs, relationships by type, sources, raw metadata, back/forward
  filter rail frame    search, checkbox groups with counts, tree groups (all|none), toggles, collapsibles
  legend, stats bar, recent/history sidebar, markdown viewer (+ mermaid), theme, navigation history

profile (one per system, one typed interface: SystemProfile)
  data adapter         system API → common view model (nodes, edges, stats, details)
  encoding             shape / colour / ring / edge style rules
  layout strategy      coding: hierarchy anchoring + detail level; okb: plain force layout
  filter spec          which filter groups, in which order, from which fields
  shell layout         which regions exist and where (top bar, rails, sidebars)
  slots                system-only panels

plug-ins (one system only, mounted through profile slots)
  okb:    Issue Triage, Guided Tour, RCA Operations, Cross-Pipeline Correlations,
          LLM settings, Stats/Ingestion history, Logger, Confidence/Evolution data
  coding: Hierarchy navigator, LSL strip, ETM tail, workflow status
```

Rules:

- **No `system === …` inside core code.** Everything system-specific comes from the profile. A core
  component that needs a branch gets a profile field instead.
- **The VKB profile reproduces today's VKB exactly.** Every core change is gated by the VKB baseline
  (`.planning/vokb-migration/baseline/`). Where VKB and VOKB render the same element differently
  (fonts, spacing, chip styles), the difference becomes a profile/theme token with VKB's current
  value as the VKB setting. The core doesn't pick a winner.
- **The OKB profile reproduces the original VOKB**, judged against `:3002` rebuilt from OKM HEAD.
  VOKB source is the spec; its components are refactored into core + okb profile, not copied whole.
- **Plug-ins import core, never the other way round**, and are lazy-loaded (Redux is not needed:
  VOKB's slices map onto the unified Zustand store's per-system state).

## 3. API contract: option A (decided)

Rebuild `okb-services` from OKM HEAD (`/api/v1/*` + `/api/okm/*`), and rebuild the `:3002` VOKB
from HEAD as the reference. The OKB data adapter targets that contract, so the ApiClient's `'legacy'`
variant goes away.

## 4. Steps

Each step ends with a visual check in gsd-browser and the VKB gate, not a testid probe.

**VKB gate** (run after every step that touches core):
1. `npx vitest run` in `integrations/unified-viewer`: pass list equals `baseline/vitest.json`.
2. `npx playwright test --project=unified-viewer`: pass list equals `baseline/e2e.json`.
3. Fingerprints: `gsd-browser eval "$(cat .planning/vokb-migration/vkb-fingerprint.js)"` in the four
   baseline states (default light; "Coding" selected light; same dark; same Sigma). Must equal
   `baseline/fp-*.json` (it ignores live data; a rerun on unchanged code gave zero diffs).
4. Screenshots `baseline/vkb-*.png`: eyeball comparison (live data moves node positions/counts).
5. Bundle: the VKB path loads the same chunks; `index-*.js` may change size only by what the core
   change itself adds (reported, not silently accepted).

**S0 – VKB baseline. DONE 2026-12-05** (see `baseline/README.md`).

**S1 – OKM server + reference viewer (option A). DONE 2026-12-05** (see
`vokb-migration/reference/README.md`; needed three local build fixes in the OKM repo, image runs as
linux/amd64). Rebuild `okb-services` from HEAD. Probe
`/api/v1/export`, `/api/v1/stats`, `/api/v1/stream`, `/api/okm/rca/status`,
`/api/okm/patterns/trending`, `/api/okm/llm/*`. Confirm 1665 nodes / 5221 edges. Rebuild the
`:3002` viewer from HEAD and re-shoot the reference screenshots against it.

**S2 – Introduce `SystemProfile` with VKB as the only profile (pure refactor). DONE 2026-12-05**
(gate evidence in `vokb-migration/gates/s2/`, see the S2 result note below). Move every
`system === 'coding'|'okb'` branch and every coding-only rule (hierarchy anchoring, detail level,
coding ontology grouping, LSL/ETM/workflow mounts) out of core into `profiles/coding.ts`. The
existing okb branches move into a temporary `profiles/okb-legacy.ts` so `/viewer/okb` doesn't break
meanwhile. **VKB gate must be green with zero fingerprint diffs**: this step changes no pixels.

S2 result: `src/profiles/{types.ts,coding.tsx,okb-legacy.ts,index.ts}`. Fields: `api.variant`,
`canvas.d3`, `relations.capped`, `hierarchy.derive`, `legend.hideLayers`,
`filterRail.{ontologySchema,layerFilter,navigatorSections}`, `sidePanel.markdownTab`,
`navBar.observationStream`, `slots.{aboveFooter,belowFooter,overlay}`. UnifiedViewer, FilterRail,
SidePanel and NavBar no longer test the system id (a vitest guards it). Gate:
- vitest 1109/1109: the two source-grep tests for `system === 'coding'` near the plug-in names were
  replaced by `profiles.test.ts` and a slot-order check.
- Fingerprints: zero diffs in selected-light, selected-dark and selected-sigma. In default-light the
  only diff was `etm-tail-trigger-badge`, the unread-observation count, which is live data.
- Bundle: same chunks; CSS byte-identical (`index-dWI28wQf.css`); `index` 547.18 → 548.24 kB, which
  is the profile module.
- E2E: no VKB test lost. 5 previously failing VKB tests passed (the known load race). Two okb tests
  changed and one more now passes because of S1: legacy `/api/entities` returns 404.
- Not moved yet: the hierarchy re-homing inside `D3GraphCanvas` (`buildRehomeEdges`,
  `explicitPlacementEdges`). It becomes a profile `layout` strategy in S3, when the okb force
  layout gives it a second implementation; with one implementation the abstraction would be guesswork, and
  the canvas' memo dependency lists are pinned by the G9/G13 source-grep gates.

**S3.0 – OKB on `/api/v1` (moved up from S4). DONE 2026-12-05.** `/viewer/okb` 404'd since S1, and no
S3 capability can be checked against :3002 without OKM's data. OKM HEAD serves the km-core
`/api/v1` contract, so the ApiClient `'legacy'` variant, its CORRELATED_WITH drop and 2000-edge cap,
the footer's relation-cap caption and the shell's relation-total query are gone; `okb-legacy.ts`
became `okb.ts`. `/viewer/okb` shows 1665 nodes / 5221 edges again (still the Phase 55 UI). VKB
gate: vitest 1105/1105 (legacy tests removed), four fingerprints zero diffs.

**Canvas decision (user, 2026-12-05): shared primitives.** The D3 skeleton (zoom, drag, bounds/fit,
simulation and tick wiring) moves to a shared module; VKB's `D3GraphCanvas` keeps its own
selection/viewport code (25 source-grep gates pin it), and the okb canvas is a second strategy
over the same core, selected by the profile.

**S3.1 – Canvas. DONE 2026-12-05.** `graph/d3-core.ts` (bounds, centre transform, zoom, drag) is
shared; `D3GraphCanvas` uses it and is otherwise unchanged. `graph/okb/` holds VOKB's canvas, ported
from `GraphVisualization.tsx`: encoding (`encoding.ts`), filter pipeline with orphan removal and
search fade (`visibility.ts`), force layout with cluster forces and halos, focus mode with
neighbourhood zoom and injected focus edges. The profile's `canvas.d3` is now the canvas component
(okb's is lazy: a 19.3 kB chunk, `index` unchanged). New store toggles `showEdges`,
`showRelationLabels`, `showClusters`, `showMergedOnly`; `ApiClient.listClusters()`.
Verified on :5173 against :3002: same shapes and colours; selecting "AWS Credential Authentication
Failure" lights the same five nodes and six edges as `reference/vokb-03`. VKB gate: vitest
1112/1112, four fingerprints zero diffs. Known difference: the initial fit scale is 0.10 against
VOKB's 0.14. Both canvases restart the layout on each early dimension update, as VOKB's code does,
but the restarts land at different times (VOKB's first pass is slower), and the force layout
depends on that timing. Tour overlays come with the Tour plug-in (S5).

**S3.2 – VOKB shell. DONE 2026-12-05.** Decision (user): keep a slim system bar (VKB/VOKB switch +
theme) above VOKB's layout. New profile fields `shell` (null = the default chrome) and
`defaultMode` (okb: triage). `shells/vokb/`: `VokbShell` (layout), `VokbRail` (header card, Search
with server results, Layer, Domain, Ontology tree with all/none, toggles + legend),
`VokbTopBar` (tabs, OKM stats, LIVE/snapshot), `RecentEntities`. `panels/SystemSwitchBar.tsx`;
NavBar's theme logic moved to `hooks/useThemeToggle.ts` (shared). `ApiClient.search()` and
`health()`. Lazy 23 kB chunk; CSS +5.6 kB (VOKB's Tailwind classes, new names only). The triage
view and the detail panel are still the Phase 55 ones until S5 / S3.3.
VKB gate: vitest 1112/1112, four fingerprints zero diffs, E2E no VKB test lost (5 flaky VKB tests
passed; 7 Phase-55 okb specs now fail, to be replaced in S7). The gate script now starts light by
toggling: the store follows `prefers-color-scheme` on load, and the Mac went dark at dusk.

Deliberate differences from :3002 so far (each is a fix to a VOKB defect):
- Layer / Domain checkboxes: unchecking one unchecks only that one (VOKB narrowed "all" to the
  clicked item); unchecking the last hides everything.
- Search hits select the entity (OKM's `/search` returns `pattern:<uuid>`, which VOKB passed on
  and so selected nothing).
- The initial fit is slightly wider (scale 0.10 vs 0.14): see S3.1.

**S3.3 – Entity Details + Tour. DONE 2026-12-05.** `shells/vokb/NodeDetails.tsx` is VOKB's panel
with only the wiring changed: `model.ts` turns the unified graph into VOKB's entity/edge shapes,
`navigation.ts` ports `navigationSlice` (history, tour, preview, markdown history) next to the
unified selection, `okmClient.ts` ports `okbClient` for the `/api/okm/*` routes.
`guidedTraversal.ts` and `inlineMarkdown.tsx` are copied unchanged. The tour moved up from S5
because it is built into the panel and the canvas: the canvas now draws the starsign, the half-lit
dependents, the pulse rings and the preview flash, and VOKB's tour CSS is in `index.css`. The shell
sets `color-scheme: normal` as VOKB does (the viewer's `light dark` made native checkboxes follow
the OS). Checked against `reference/vokb-03/07/08`: same chips (28%), Relationships (6), Sources
(12 links) with age badges, Raw Metadata, Tour (4) → 5 stops. VKB gate: vitest 1115/1115,
fingerprints zero diffs, `index` unchanged (549.16 kB); the VOKB shell chunk is 78 kB.

**S3.4 – Markdown viewer: dropped.** In OKM HEAD nothing opens VOKB's MarkdownViewer (`openMarkdown`
is only dispatched from links inside an open document; no first document is ever set), so there is
no view to match. The ported navigation store leaves the markdown half out.

**S3 status: DONE 2026-12-05** (S3.0–S3.4 above). S4 is covered by S3.0 (adapter = `/api/v1`, the
`legacy` variant and `okb-legacy` are gone) and S3.2 (layout, default mode Issue Triage).
Remaining for S5: Issue Triage (VOKB's own), the header buttons (LLM, Stats/Snapshots, Logger),
Trending Patterns, Cross-Pipeline Correlations, RCA Operations. The Tour is done (S3.3).

**S3 – Core capabilities VOKB needs, off by default.** One capability per commit, each enabled only
by the okb profile, each VKB-gated:
- canvas: VOKB encoding (domain → shape, layer×model → colour, source → ring), focus mode
  (neighbourhood lit, rest faded, edge labels on focus), all edges without the 2000 cap,
  plain force layout;
- detail shell: chips row incl. confidence %, Back/Forward header, relationship rows that expand
  to targets, sources grouped by type with link + age badge, Raw Metadata JSON, Tour slot;
- filter frame: grouped tree with all|none per group and per-class counts (Upper/Execution/
  Failure/Lower/Business), Layer and Domain groups with counts, the four toggles;
- shell layouts: VOKB's (left rail · top bar with mode tabs + stats + LIVE · canvas · right sidebar
  switching Recent Entities ↔ Entity Details) as a second layout the profile selects;
- Recent Entities sidebar variant; markdown viewer with history + mermaid.

**S4 – OKB profile and adapter.** Data adapter on `/api/v1` + `/api/okm`, encoding, filter spec,
layout = VOKB layout, default mode = Issue Triage. Delete `profiles/okb-legacy.ts` and the ApiClient
`'legacy'` variant.

**S5 – OKB plug-ins** (ported from VOKB source onto core components): Issue Triage (incident list,
search, trending strip, Symptoms/Root Causes/Resolutions, View in Graph), Guided Tour
(`guidedTraversal.ts`, pulse ring, Prev/Next/Exit), RCA Operations, Cross-Pipeline Correlations,
LLM settings, Stats/Ingestion history + Snapshots, Logger, Confidence/Evolution/Timeline data.
Write actions (Ingest, LLM Save, Snapshot restore, Run Analysis) are wired and rendered, and only
fired with the user's OK.

**S5 result. DONE 2026-12-05.** Ported into `shells/vokb/` with only the wiring changed:
`IssueTriage`, `TrendingPanel`, `CorrelationPanel` + `CorrelationDetail`, `RcaOperationsPanel`,
`LlmSettingsControl`, `IngestionStats` (History + Snapshots), `LoggingControl`. `okmState.ts`
holds what VOKB's graph slice shared: trending patterns (a query), correlations (a store, set
by Run Analysis) and the post-write reload (query invalidation). The active snapshot comes from
the stats query (VOKB copied it from `/stats` too). `ConfirmDialog` (never used) and `UndoToast`
(its undo stack is never filled) were not ported. The shell no longer mounts the Phase-55
`routes/IssueTriageView` (deleted in S7).
Checked on :5173 against :3002: triage list and `kpifw-rca-group-10` detail (root cause, 6 Argo
links), LLM settings, Stats history, rail Trending / Correlations / RCA Operations: same
content and layout. Write actions were rendered, not fired.
Deliberate differences: trending ids (`pattern:<uuid>`) and correlation ids resolve to the
entity, so a click selects it (in VOKB it selected nothing, as with search); the Logger lists the
unified viewer's own categories (ROUTING, PANELS, …).
VKB gate: vitest 1115/1115, four fingerprints zero diffs (`gates/s5/`), `index` 549.16 → 549.20
kB; the lazy VOKB chunk is 164 kB (was 78). Core files untouched, so the E2E run was skipped.

**S6 – Parity pass, view by view** against the rebuilt `:3002`, same window size, light and dark:
light and dark):

1. Issue Triage default: incident list, search, trending strip, incident detail (Symptoms / Root
   Causes / Resolutions), View in Graph.
2. Knowledge Graph without selection: clustered D3 layout, shapes, colours, source rings, labels;
   Recent Entities sidebar.
3. Selected node: focus mode (neighbourhood lit, others faded, edge labels), Entity Details with all
   four sub-tabs, Relationships expand, Sources & Evidence expand (links, age badges), Raw Metadata.
4. Back / Forward navigation; Tour (n): pulse ring, Prev / Next, progress, Exit.
5. Left rail: Search highlight, Layer / Domain counts, Ontology tree (Upper / Execution / Failure /
   Lower / Business, all/none), 4 toggles (Show All Relations, Show Clusters, Merged Only, Hide
   Documentation), Legend, Trending Patterns, Cross-Pipeline Correlations, RCA Operations.
6. Header: LLM settings (both tabs), Stats (History + Snapshots), Logger; stats bar + LIVE.
7. MarkdownViewer (history, mermaid).
8. Dark mode for all of the above.

Write-actions (RCA Ingest, LLM Save, Snapshot restore, Run Analysis) mutate OKM data: check that
they render and are wired, but only trigger them with your OK.

**S6 result. DONE 2026-12-05.** 16 states × light/dark captured on :5173 and :3002 at 1920×1080
and compared side by side (samples in `gates/s6/`): triage, triage with incident, View in Graph,
the four Entity Details sub-tabs, Tour + Next, Back, no selection + Recent Entities, Legend,
LLM (both tabs), Stats (History + Snapshots), Logger. Same content and layout everywhere, apart
from the slim system bar. One defect fixed: in dark mode native checkboxes stayed light, because
the shell pinned `color-scheme: normal`; VOKB's `html.dark { color-scheme: dark }` is now
reproduced in the shell. Checked, not a difference: after View in Graph both apps sometimes
show the full-graph fit for several seconds (a layout restart) and then settle on the focus
zoom (scale 1.11 vs 1.16 at 12 s, three runs each). Markdown viewer: dropped in S3.4.


**S7 – Clean up and ship.**
- Remove the Phase-55/61 okb code that S2–S5 superseded (`routes/IssueTriageView.tsx`, okb E2E
  specs `55-okb-routing`, `55-issue-triage`, okb parts of `55-filters-parity`, `55-stats-bar`,
  `55-side-by-side-screenshots`), VKB-gated, one commit each.
- New E2E `tests/e2e/unified-viewer/okb-*.spec.ts`, one per view in S6, asserting rendered content
  (counts, section titles, sub-tab content), plus visual baselines.
- Rebuild the coding-services image (`docker/Dockerfile.coding-services` builds the viewer) and
  verify `localhost:3032/viewer/okb` and `/viewer/coding` there.

**S7 result. DONE 2026-12-05.**
- Removed `routes/IssueTriageView` + `TriagePlaceholder` (and tests); the default layout always
  shows the canvas and the NavBar mode toggle holds only Knowledge Graph (VKB data has no
  incidents, so it never showed the Triage item). VKB gate: vitest 1092/1092, fingerprints
  zero diffs (`gates/s7/`).
- E2E: new `okb-{triage,graph,rail,header,theme}.spec.ts` + `okb-support.ts` (22 tests, two
  visual baselines; live OKM on :8090, skipped when down, no write action clicked), 22/22 twice.
  Deleted `55-okb-routing`, `55-issue-triage`, `markdown-viewer`, the okb parts of
  `55-entity-sub-tabs`, `55-filters-parity`, `55-stats-bar`, and the VOKB capture in
  `55-side-by-side-screenshots`; `system-routing`, `state-reset`, `55-cap-removal` and
  `55-coding-surfaces` expect the VOKB shell. Against the baseline pass list no VKB test was
  lost (`56.1 … bug-2` failed once, then passed 3/3: known load flake); the remaining failures
  were already failing at S0.
- Image: `docker compose build coding-services` + `up -d`; `:3032/viewer/okb` serves the VOKB
  shell with OKM data, `:3032/viewer/coding` is VKB (checked in gsd-browser).
- Found while writing specs, unchanged because VOKB does the same: a group's ontology "none" is
  a no-op while every class is selected (VOKB's empty selection means "all"); Exit from a tour
  returns to its start entity as a new history entry.

## 5. Risks

- **Core refactor regresses VKB.** Mitigation: S2 is a pure move with a zero-diff gate; every S3
  capability is off for VKB and gated.
- **"Same element, two looks."** VKB and VOKB style the same element differently. Each case becomes
  an explicit profile token; list them as they come up so the user can later decide to converge.
- **18 MB export** per okb visit (VOKB does the same). Acceptable for parity.
- **Two VOKB codebases** (OKM `viewer/` and the unified okb profile) during the transition. After
  cutover decide whether OKM's `viewer/` is retired.
- **`localhost` vs `127.0.0.1`**: VOKB hardcodes `http://localhost:${port}`; the adapter uses
  `SYSTEM_ENDPOINTS.okb`.
- **Write actions** hit live OKM data; never fired in tests against the real server.

## 6. Done when

- Every row of the table in §1 matches the original, in light and dark, judged on screenshots
  side by side (not testids).
- No `system === …` checks remain in core; the two profiles are the only system-specific code
  besides plug-ins.
- The VKB gate is green: unit + E2E pass lists, fingerprints and bundle as in the baseline.
- Served from the rebuilt `:3032` image, not only from Vite dev.

### Follow-up (2026-12-05): the two VOKB quirks fixed

- Ontology tree: class toggles and group all | none go through
  `panels/filters/ontology-selection.ts` (the `[]` = all / `['__none__']` =
  none sentinels, materialised before every edit), shared with VKB's
  OntologyFilter. A group's "none" now works from the all-selected start, and
  a single untick no longer narrows the selection to that one class.
- Tour Exit moves the history pointer back to the seed's entry instead of
  pushing a new one, so Forward still walks the tour stops; starting a tour on
  the already-selected seed no longer adds a duplicate entry.
- okb E2E: 22/22 three runs in a row; `requireOkm` retries (it skipped tests
  at random when other workers' graph loads delayed the probe). Unit 1100/1100.
  VKB gate: selected-node fingerprints differ from the baseline in LSL badges
  and "View Insight Document", identically with main's OntologyFilter
  (live coding data drift, not this change).

