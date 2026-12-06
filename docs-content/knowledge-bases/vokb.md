# VOKB — the Operational Knowledge Base

The operational knowledge base (OKB) in a browser: incidents of the RaaS and KPI-FW
pipelines, their symptoms, root causes and known resolutions — how to triage an incident with
it, explore the graph, and keep it fed. The coding knowledge has its own viewer:
[VKB](../guides/vkb-visualization.md).

=== "⚡ Quick (~3 min)"

    ## Open VOKB

    ```bash
    vkb okb     # opens http://127.0.0.1:3032/viewer/okb
    ```

    or click **VOKB** in the top bar of VKB. The data comes from the OKM server on `:8090`
    (the `okb-services` container); "Server Connected" at the top of the left rail says it
    answers.

    ## Triage an incident

    VOKB opens in **Issue Triage**: the incidents on the left, with the trending patterns
    above them. Click an incident to see its chain — symptoms, failure patterns, root
    causes, resolutions, risks, decisions — and the links to Argo, Grafana and RaaS jobs.

    ![Issue Triage: an incident and its RCA chain](../images/vokb-issue-triage.png)

    **View in Graph** shows the same incident in the knowledge graph, with its neighbourhood
    lit and its details on the right. **Tour** then walks its related nodes one by one.

    ## The parts that change data

    Most of VOKB only reads. Four controls **write to the OKB**: **Ingest** (RCA
    Operations), **Run Analysis** (Cross-Pipeline Correlations), **Save** (LLM settings) and
    **Restore** (Stats → Snapshots).

    The Full tab covers every panel, with screenshots.

=== "📚 Full"

    --8<-- "_tiers/knowledge-bases/vokb.deep.md"
