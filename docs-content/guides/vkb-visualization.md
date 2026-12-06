# VKB Visualization

The knowledge graph in a browser — how to open the viewer, what it shows, and what to check
when it shows nothing.

=== "⚡ Quick (~3 min)"

    ## Open it

    ```bash
    vkb
    ```

    That opens [127.0.0.1:3032/viewer/coding](http://127.0.0.1:3032/viewer/coding), served by
    the coding-services container — nothing to build or start on your machine.

    ```bash
    vkb okb          # the operational knowledge base (VOKB) instead
    vkb --no-open    # just print the URL
    ```

    `vkb` needs the `knowledge` feature (the `learning` tiers), which runs the container
    anyway. The page reads its graph from obs-api (`:12436`) on your machine.

    From the health dashboard: **Knowledge viewer ↗** in the top bar (every page), and
    **Open in viewer** on Observations, Digests, Insights and Coverage. Both open it in a new
    tab, and both are hidden while `knowledge` is off.

    ## What you see

    ![Knowledge Graph Viewer](../images/viewer.png)

    Entities as a graph — projects, components, insights, details — filterable by team, type,
    learning source and detail level. Click a node for its details and relations; where an
    entity has a full insight document, a button opens it rendered, with diagrams.

    ## Teams

    The **Teams / Views** rail on the left starts from the selection in **Dashboard → Teams**
    and changes it both ways. See [Teams & Shared Learning](teams.md).

=== "📖 Standard (~15 min)"

    ## How it is served

    The viewer is a static single-page app (`integrations/unified-viewer`). The
    coding-services image builds it, and the dashboard frontend in the container (`:3032`)
    serves the build under `/viewer/`, every viewer route falling back to the app's shell. The
    app reads its data from obs-api (`:12436`) on the host. `vkb`:

    1. checks the `knowledge` feature is on (`coding-features status`);
    2. checks the container serves the viewer on `:3032` — and says to rebuild the image when
       the container is older than the viewer;
    3. warns if obs-api does not answer on `:12436` (the page would open empty);
    4. opens `http://127.0.0.1:3032/viewer/<system>` (macOS `open`, Linux `xdg-open`, WSL
       `wslview`; otherwise it prints the URL).

    ## Exploring the graph

    ![A component selected: its ancestry path on the canvas, and the Entity panel with description, identity, provenance and relationships](../images/viewer-details.png)

    | Panel | Does |
    |---|---|
    | Filters (left) | search, detail level (Full · Overview · Summary) and the legend; then collapsible sections: **Scope** (teams / projects / views, level, ontology class), **Knowledge source**, **Content** (documentation, stale and debug entity types), **Structure** (roll-ups, aggregates, sub-components); then the navigators **Trending insights**, **Hierarchy** and **Graph quality** |
    | Canvas | the graph; drag to pan, scroll to zoom, click a node to select it; the renderer button in the top bar switches between D3 (default) and Sigma |
    | Entity / History (right) | the selected node's details (Default, Evolution, Confidence and Timeline tabs; keys 1–4), or the newest insights |
    | Timeline (bottom) | when knowledge was learned (24h · 7d · 30d · 1y); click a bar to select what it touched |

    ![The filter rail with the Scope section open: Teams / Views grouped into projects, teams and views, then the levels](../images/viewer-filter-rail.png){ width="260" }

    Switching between VKB and VOKB starts the other system clean: the selection, the search
    and the layer / domain / ontology filters belong to one system and are cleared.

    [Reading the Graph](viewer-detail-levels.md) explains the detail levels.

    ## When it shows nothing

    | Symptom | Check |
    |---|---|
    | "This command needs the 'knowledge' feature" | `coding-features set knowledge on` (or a learning tier) |
    | `nothing answers on :3032` | `docker ps` — is coding-services up? Is `health` on? |
    | `has no viewer build — its image predates it` | rebuild the image: `docker compose -f docker/docker-compose.yml build coding-services`, then `up -d coding-services` |
    | `obs-api is not answering on :12436` | `curl -s localhost:12436/health`; Dashboard → Health |
    | "Showing 0 of 0 nodes" for a long time | `curl -s 'localhost:12436/api/v1/entities?limit=1'` — is the store hydrated? |
    | Old UI after an update | the image builds the viewer — rebuild it (as above) |
    | A viewer window stays empty, or lacks teams and ontology classes, while others work | close or minimise some viewer windows: each visible viewer holds two live connections to `:12436`, and Chrome allows six per address across all tabs. Background tabs let theirs go (since 2026-12-06), so this takes three or more viewers on screen at once |

    ## VOKB — the operational knowledge base

    `vkb okb` opens [127.0.0.1:3032/viewer/okb](http://127.0.0.1:3032/viewer/okb): incidents,
    their root causes and resolutions from the OKM server (`:8090`), in the same viewer and
    under the same top bar as VKB. It opens in **Issue Triage**; **Knowledge Graph** next to it
    switches to the graph.

    ![Issue Triage: the incident list with Trending Patterns, and an incident's RCA chain — root causes, resolutions, risks, decisions](../images/vokb-issue-triage.png)

    **View in Graph** opens the incident in the graph, with its neighbourhood highlighted and
    its details on the right:

    ![The incident in the Knowledge Graph: related nodes highlighted, Entity Details with relationships and sources](../images/vokb-entity-details.png)

    **Tour** walks the selected entity's related nodes one at a time; **Exit** returns to where
    the tour started, and **Back** / **Forward** move through everything visited:

    ![A guided tour at step 3 of 11, on the incident's resolution](../images/vokb-guided-tour.png)

    | Part | Does |
    |---|---|
    | Left rail | search; Layer (evidence / pattern), Domain and Ontology Class filters; Show All Relations, Show Clusters, Merged Only, Hide Documentation; Trending Patterns, Cross-Pipeline Correlations, RCA Operations |
    | **LLM** · **Stats** · **Logger** | ingestion LLM settings (quality level, provider priority, models); ingestion history and KB snapshots; the viewer's log levels |
    | Right panel | Recent Entities, or the selected entity's details, sub-tabs, relationships, sources and raw metadata |

    ![LLM Ingestion Settings: quality level, provider priority and models per provider](../images/vokb-llm-settings.png)

    **Run Analysis**, **Ingest**, **Save** (LLM settings) and **Restore** (snapshots) change
    OKM's data: they act on the operational knowledge base, not just the view.

    ## Developing the viewer

    ```bash
    cd integrations/unified-viewer
    npm run dev            # http://127.0.0.1:5173/viewer/coding, hot reload
    npm test               # vitest
    ```

    The dev server reads the same obs-api. What everyone else sees is the image's build, so a
    change to the viewer reaches `vkb` with the next image build.

=== "📚 Deep Dive (full)"

    --8<-- "_tiers/guides/vkb-visualization.deep.md"
