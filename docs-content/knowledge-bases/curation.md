# Curation & Review

Nothing writes to a knowledge base directly any more. Every write is a **changeset** that the
KB's curation policy applies, holds for a person to review, or discards — and an applied one can
be undone.

=== "⚡ Quick (~3 min)"

    ## The idea in four sentences

    A writer (online learning, wave-analysis, the gap miner, an agent, a script) hands its
    change to the KB as one changeset: the operations, who proposes them and why. The KB's
    policy file decides: **apply** it now, **hold** it for review, or **discard** it — the first
    rule that matches wins, and a change no rule covers is held. Held changes wait in the
    viewer's **Changes** view until someone accepts or rejects them. Every applied change keeps
    enough to be **reverted**, which is how the evaluation gate takes back a change that made
    the KB worse.

    ![The Changes view in VKB: three held changesets, one opened to show its operations](../images/viewer-changes-view.png)

    ## Where you review

    | | |
    |---|---|
    | Coding KB | [localhost:3032/viewer/coding?mode=changes](http://localhost:3032/viewer/coding?mode=changes) |
    | OKB | [localhost:3032/viewer/okb?mode=changes](http://localhost:3032/viewer/okb?mode=changes) |
    | Reminder | the dashboard's Health header shows **Review N** (held count) beside *Knowledge viewer*; amber once the oldest has waited more than 3 days. **Align N** counts held source-alignment findings in both KBs |

    Open a changeset with **Show changes**, then **Accept** or **Reject** (with a note). Tick
    several and **Accept selected** to accept them in one go. An applied changeset has
    **Revert**: for good, or back to review. **Sources** lists findings of
    [source alignment](source-alignment.md): proposed edits to Confluence, packs or code, which
    `align apply` carries out once accepted. The **⚙** sets what accepting one does.

    ## What is held, what is not

    Routine, high-volume writes apply (observations, consolidation, verifier stamps, people and
    migration scripts, wave-analysis runs). Held: merges, supersedes and deletes, class and
    ontology changes, a new consolidation insight with thin evidence (its sources span fewer
    than 2 days), and anything an agent or the gap miner proposes. Near-duplicate insights
    apply since 2026-12-21. The policy is
    `config/curation-policy.yaml`; the OKB has its own.

    ## The safety nets

    - **Evaluation gate** — after a wave-analysis run or a bulk accept of more than 50
      changesets, the scenario tests run; a drop of more than 3 points puts the whole unit back
      to *held*. See [Knowledge-Base Evaluation Gate](../measurement/kb-eval.md).
    - **Follow-up writes wait with what they follow** — a relation to an entity that is still
      held joins that changeset and lands when it is accepted.
    - **Escape hatch** — `KM_CHANGESETS=0` in obs-api's environment makes the coding writers write
      directly again.

    **📚 Full** has the statuses, the policy rules, the API, undo and a worked example.

=== "📚 Full"

    --8<-- "_tiers/knowledge-bases/curation.deep.md"
