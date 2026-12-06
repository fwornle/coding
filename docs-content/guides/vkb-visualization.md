# VKB — the Coding Knowledge Viewer

The coding knowledge graph in a browser: what your agents and the analysis pass have learned
about your projects — how to open it, what every part of the screen does, and what to check
when it shows nothing. The operational knowledge base has its own chapter:
[VOKB](../knowledge-bases/vokb.md).

=== "⚡ Quick (~3 min)"

    ## Open it

    ```bash
    vkb              # opens http://127.0.0.1:3032/viewer/coding
    vkb --no-open    # just print the URL
    ```

    Nothing to build or start: the coding-services container serves the viewer, and the page
    reads the graph from obs-api (`:12436`) on your machine. `vkb` needs the `knowledge`
    feature (the learning install tiers). The health dashboard opens it too — **Knowledge
    viewer ↗** in its top bar, **Open in viewer** on Observations, Digests, Insights and
    Coverage.

    ## The screen

    ![VKB: filters on the left, the graph in the middle, History on the right, the session timeline at the bottom](../images/viewer.png)

    | Where | What |
    |---|---|
    | Top bar | VKB / VOKB switch, the live observation stream, the D3 ↔ Sigma renderer, theme, keyboard help |
    | Stats bar | nodes, edges, evidence, patterns, orphans, connectivity; **LIVE** while the stream is connected |
    | Left | search, **detail level** (Full · Overview · Summary), legend, filters, and the Trending / Hierarchy / Graph quality navigators |
    | Middle | the graph — click a node to select it |
    | Right | the newest insights (History) or the selected node's details |
    | Bottom | the session timeline: when knowledge was learned; click a bar to select what it touched |

    ## Three things to try

    1. **Click a component.** Its path up to the project is drawn, and the right panel shows
       its description, provenance and relationships. **View Insight Document** opens the
       written article, with diagrams.
    2. **Open Hierarchy** (left, under the filters) and click a component: the graph narrows
       to that subtree. Switch the detail level to **Full** to see everything inside it.
    3. **Click a bar on the timeline** at the bottom: everything that session taught is
       selected and listed on the right.

    Press **?** for all keyboard shortcuts. The Full tab describes every panel, with
    screenshots, and what to check when the page stays empty.

=== "📚 Full"

    --8<-- "_tiers/guides/vkb-visualization.deep.md"
