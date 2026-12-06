# Tutorial — Running and Extending the Benchmark

Hands-on: run a measurement, read its output, then add a question, an arm, a retrieval
backend and an agent.

=== "⚡ Quick (~3 min)"

    ## What must be true first

    Three things must be true: you are in a **git checkout** (each run searches an export of a commit), the **LLM
    proxy is up on `:12435`**, and each graph arm has a **built index**.

    Preflight checks all three and tells you the fix for whichever is missing:

    ```bash
    node scripts/kgbench-run.mjs --set coding-v1 --preflight-only
    ```

    ## Your first measurement

    ```bash
    node scripts/kgbench-run.mjs --set coding-v1 --only L1 --reps 1 --run-id first
    node scripts/kgbench-report.mjs --run first
    ```

    One question, one repetition — enough to see the shape of the output without spending much.

    ## Then a real matrix

    ```bash
    node scripts/kgbench-run.mjs --set coding-v1 --reps 3 --run-id real
    ```

    Repetitions matter: a single run of a non-deterministic system is an anecdote.

    ## What you can extend

    New questions, new arms, new retrieval backends and new agents are all additive — each has a
    worked walkthrough in Full, in that order of difficulty.

    ## The pitfall to know first

    Run `--preflight-only` before every real run. Some combinations are deliberately refused, and
    a matrix that quietly ran fewer cells than you expected still produces a tidy table.

=== "📚 Full"

    --8<-- "_tiers/measurement/kgbench-tutorial.deep.md"
