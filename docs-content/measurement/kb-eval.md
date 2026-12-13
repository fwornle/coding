# Knowledge-Base Evaluation Gate

One question: does the knowledge base still hand an agent the facts it needs — and does a
change to the KB make that worse?

=== "⚡ Quick (~3 min)"

    ## Where it is

    [localhost:3032](http://localhost:3032) → **Performance** → **Benchmarks** → card
    **Knowledge-base evaluation gate** (at the bottom). Every underlined label on the card
    explains itself on hover; every percentage shows its count on hover.

    ![The Knowledge-base evaluation gate card — Coding KB and OKB side by side](../images/measurement-kb-eval-card.png)

    ## What it does, in four sentences

    A **scenario** is a question an agent might ask, plus a checklist of facts a correct answer
    must contain, plus the KB entries that hold those facts (its **targets**). The script
    `scripts/kb-eval.mjs` searches the KB with each question, exactly as an agent would, and
    checks whether every required fact came back — no LLM writes an answer, nothing is judged.
    The coding KB has 60 scenarios, the OKB 45. When the KB changes, the scenarios run again;
    if more than 3 points of them stop passing, the change is held back for review.

    ## The columns

    | Column | Share of scenarios where… | Acts on the gate? |
    |--------|---------------------------|-------------------|
    | **Pass** | every required fact is in the search hits, each **opened in full** | **yes** — the gate score |
    | **Pack** | every required fact is in the search result **as returned** (no hits opened) | no |
    | **Inject** | every required fact is in the block the prompt hook **injects** (coding only) | no |
    | **Target hit** | a target entry is among the hits | no |
    | **Tokens** | — mean size of the search result, against a 3000-token budget | no |

    ## The rule to remember

    Only **Pass** decides. A drop of **more than 3 points** against the last passing run is a
    **HOLD**: the change (a wave-analysis run, or a bulk accept of more than 50 changesets) goes
    back to *held* for review. Every other column explains *why* Pass moved.

    ## Reading today's card

    Both KBs pass 100 % with the right entry found every time. Search results on their own
    already hold the answer for all 60 coding questions and 42 of 45 OKB questions (the OKB
    gives a shorter share of its budget to each entry's full text). The only gate verdicts so
    far are the weekly scheduled runs, both PASS.

=== "📚 Full"

    --8<-- "_tiers/measurement/kb-eval.deep.md"
