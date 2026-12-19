# Source Alignment

Confluence pages, knowledge packs, MkDocs pages and the code describe the same systems, and they
drift apart. `align` compares them and lists every place where they disagree:
- both sides, quoted verbatim, with links;
- which side the evidence supports;
- a proposed change.

People review the findings. Accepted ones are carried out as pull requests, issues, Confluence
comments or edits.

=== "⚡ Quick (~3 min)"

    ## The idea

    No source is the master. A pack can be better than its Confluence page, and a disagreement
    with the code can be a bug in the code. So `align` does not "fix the pack from Confluence". A
    judge model reads each pair twice, the second time with the sides swapped, and says which side
    its evidence supports. A finding that the two readings disagree on is marked undecided, and
    an owner chooses.

    ## The loop

    ```sh
    align doctor   -c align.yaml   # what this config needs: confcli, git, gh logins, proxy, KB
    align snapshot -c align.yaml   # every source at a pinned version
    align check    -c align.yaml   # judge; only what changed since the last run
    align submit   -c align.yaml   # findings → held changesets (kind source-edit) in the KB
    align ui       -c align.yaml   # review in the browser (or the viewer's Changes → Sources)
    align apply    -c align.yaml --dry-run   # what accepting them will do
    align apply    -c align.yaml   # do it, on the machine with the credentials
    ```

    ![align ui: findings held for review, one opened with its quote, verdict and proposed edit](../images/align-review-page.png)

    ## Where it runs

    | | |
    |---|---|
    | coding | `align` (`bin/align`), the `/align` skill, review in VKB/VOKB → Changes → **Sources**, the **Align N** count in the dashboard's Health header |
    | glass | `glass align …` |
    | rapid-toolkit | `tools/align` (Node, no dependencies) and the `align` skill, generated from coding |
    | anywhere | the standalone package; without a KB the review is kept in `<workdir>/review.json` |

    Accepting a finding only records the decision. The PR, issue or comment comes from
    `align apply`, which runs where the credentials are, never in the KB.

    **📚 Full** covers the config, finding identity across runs, actions, precision and the
    deployments.

=== "📚 Full"

    --8<-- "_tiers/knowledge-bases/source-alignment.deep.md"
