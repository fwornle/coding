# kgbench: the code-retrieval benchmark

One question: is a code-graph backend worth its cost, compared with an agent that just
greps?

=== "⚡ Quick (~3 min)"

    ## What it does

    The same questions run through several **arms** — each a headless agent restricted to one
    retrieval strategy — scored on correctness, tokens, latency and failure rate.

    ## How to run it

    ```bash
    # check every arm is reachable before spending anything
    node scripts/kgbench-run.mjs --set coding-v1 --preflight-only

    # the full matrix
    node scripts/kgbench-run.mjs --set coding-v1 --reps 3 --run-id my-run

    # render the report
    node scripts/kgbench-report.mjs --run my-run
    ```

    Always start with `--preflight-only`. It prints which combinations will run **and which will
    be refused, with reasons**, before anything is spent.

    ## Resuming and re-grading

    Results stream to `~/.coding/data/<scope>/var/kgbench/runs/<run-id>/results.jsonl` as they complete, so a run can
    be inspected mid-flight and resumed with the same `--run-id`. Full answers are stored, which
    means a corrected grader can be re-applied offline instead of re-running the matrix.

    ## The disposition

    The harness is built to **fail loudly rather than produce a plausible number**, because its
    output informs a keep-or-drop decision. Two of its properties exist specifically because the
    benchmark got a wrong answer past its own author on the first real run.

=== "📚 Full"

    --8<-- "_tiers/measurement/kgbench.deep.md"
