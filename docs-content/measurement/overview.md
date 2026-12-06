# Measurement & Cost Optimization

Run the same task across agents, models and methodologies; measure what each costs; rank
them by cost per unit of quality.

=== "⚡ Quick (~3 min)"

    ## What this answers

    "Which model should I use?" — as a measured decision rather than a feeling. The same coding
    goal is run across variants, each run is measured on three axes, and the variants are ranked.

    - **Tokens** — the cost proxy (input + output + reasoning)
    - **Wall-clock** — how long you waited
    - **Quality** — a 0–1 rubric score, gated by an objective pass/fail test

    The headline number combines them:

    ```
    composite = totalTokens / goal_aligned_ratio     (lower is better)
    ```

    A variant that is 3× cheaper at 10% lower quality usually wins — which is exactly the
    trade-off this makes visible.

    ## The one thing to remember

    **A comparison never fakes a winner.** A variant is only cost-ranked if it passed an
    objective test gate. Anything that failed, was never gated, or could not be scored is shown
    separately and never averaged into the ranking. If nothing passed, the ranked list is empty.

    ## Start here

    The [Tutorial](tutorial.md) goes from a plain-English description to a cost decision in about
    five minutes. Or open the dashboard at [localhost:3032](http://localhost:3032) → **Performance**.

=== "📚 Full"

    --8<-- "_tiers/measurement/overview.deep.md"
