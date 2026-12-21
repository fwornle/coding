# Knowledge Bases

coding keeps two knowledge bases. Both are graphs on the same library (km-core), and both
open in the same browser viewer — but they hold different knowledge, come from different
sources and are served by different servers.

=== "⚡ Quick (~3 min)"

    ## The two, side by side

    | | **Coding knowledge** | **Operational knowledge (OKB)** |
    |---|---|---|
    | What it knows | how *your code and projects* work: components, patterns, decisions, lessons from past sessions | how *the RaaS and KPI-FW pipelines* fail: incidents, symptoms, root causes, resolutions |
    | Where it comes from | your agent sessions (automatically) and an on-demand analysis pass | RCA reports and documentation, ingested on request |
    | Served by | obs-api, `:12436`, on your machine | the OKM server, `:8090` (okb-services container) |
    | Look at it | **VKB** — `vkb` | **VOKB** — `vkb okb` |
    | Used for | context injected into your agents' prompts | triaging an incident: what it was last time, and what fixed it |

    ## Open them

    ```bash
    vkb        # VKB:  http://127.0.0.1:3032/viewer/coding
    vkb okb    # VOKB: http://127.0.0.1:3032/viewer/okb
    ```

    Both are the same app ("Unified Viewer"); **VKB** / **VOKB** in its top bar switches
    between them.

    ## Every change is reviewed or reversible

    Neither KB is written to directly. Each write is a **changeset** that the KB's curation
    policy applies, holds for review in the viewer's **Changes** view, or discards; applied
    ones can be undone, and an evaluation gate undoes changes that make the KB answer worse.
    Every entity carries a **trust score**, and what is injected into a prompt is **cited**
    (`kb://…`). Agents can also ask both KBs directly with `kb`.

    ## Where to go next

    - [VKB — the coding knowledge](../guides/vkb-visualization.md): every panel, with
      screenshots
    - [Reading the Graph](../guides/viewer-detail-levels.md): the hierarchy and detail levels
    - [VOKB — the operational knowledge base](vokb.md): Issue Triage, the graph, correlations,
      ingestion
    - [Building the Knowledge](../guides/knowledge-workflows.md): how the coding knowledge is
      made, gap mining and weekly snapshots
    - [Knowledge Timeline](timeline.md): observations, digests and insights in 3D at their
      dates, with arrows to what each was built from
    - [Curation & Review](curation.md): changesets, the curation policy, the review queue and
      undo
    - [Source Alignment](source-alignment.md): where Confluence, knowledge packs and the code
      disagree, reviewed like any change and carried out as PRs, issues or comments
    - [Knowledge Injection](../architecture/knowledge-injection.md): trust scores, citations,
      and the `kb` CLI / knowledge MCP
    - [Ontology](../core-systems/ontology.md): the classes both graphs are typed with
    - [Knowledge-Base Evaluation Gate](../measurement/kb-eval.md): the scenario tests that
      check both KBs still answer, and hold back changes that make them worse

=== "📚 Full"

    --8<-- "_tiers/knowledge-bases/index.deep.md"
