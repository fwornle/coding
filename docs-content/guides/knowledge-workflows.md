# Building the Knowledge

How the coding knowledge base is built: an on-demand analysis pass over the code, alongside
the online learning that runs in every session, plus the daily gap miner and weekly snapshots. For what the knowledge base *is*, see the
[Knowledge Bases overview](../knowledge-bases/index.md).

=== "⚡ Quick (~3 min)"

    ## The analysis pass in one paragraph

    **wave-analysis** surveys the coding repository in four waves: the project and its
    components, their sub-components, then details, and finally an insight document for each.
    It reads the code, the code graph, the docs and what online learning has already
    recorded, and writes a component hierarchy plus insights into the same graph that
    sessions feed continuously. People call it **"ukb"**; there is no `ukb` command any
    more, but saying "ukb" in an agent chat makes the agent run it for you.

    ## Start it

    ```bash
    semantic workflow run wave-analysis --team coding           # production run
    semantic workflow run wave-analysis --team coding --debug   # mock LLM, single-step, writes nothing
    ```

    The command returns at once and the run continues inside obs-api (`:12436`). Only one
    analysis workflow runs at a time. A production run takes roughly **45–75 minutes** and
    makes several hundred LLM calls.

    ## Follow it

    ```bash
    semantic workflow status
    ```

    Or open the dashboard (`http://localhost:3032`): the **UKB Workflows** card on the Health
    tab opens the run view, with live progress per step, the trace and the history of past
    runs. VKB shows a compact status panel at the bottom while a run is active.

    ## See the result

    ```bash
    vkb     # http://127.0.0.1:3032/viewer/coding
    ```

    New and updated components and insights appear in [VKB](vkb-visualization.md) as soon as
    each wave persists. On disk they land in the coding repo's learning checkout:
    `.coding/kb/knowledge-graph/coding.json` and `.coding/kb/insights/*.md`.

    ## Around the pass

    - A run's writes apply as it goes, grouped per run; the [evaluation gate](../measurement/kb-eval.md)
      puts a run that made the KB worse back up for review ([Curation & Review](../knowledge-bases/curation.md)).
    - The **gap miner** (`scripts/mine-kb-gaps.mjs`) runs once a day while you are active and
      proposes fixes for what sessions searched for and the KB lacked. Each draft is first
      replayed through retrieval for the question that triggered it and its code claims are
      checked; drafts that fail are dropped, the rest are held for review marked verified or
      unverified.
    - Once a week every learning checkout gets a `snapshot/weekly-*` tag
      (`scripts/kb-snapshot.mjs`).

    The **📚 Full** tab covers each wave, debugging, costs, storage, gap mining, snapshots and
    troubleshooting.

=== "📚 Full"

    --8<-- "_tiers/guides/knowledge-workflows.deep.md"
