# Verify & Repair

Checking that the installation actually works, and fixing it when it does not.

=== "⚡ Quick (~3 min)"

    ## The check

    The status line's `[🏥●]` badge, and the dashboard at
    [localhost:3032](http://localhost:3032) — it should read **Healthy**. For a pass over every
    subsystem:

    ```bash
    ./scripts/test-coding.sh                 # checks only, changes nothing
    ./scripts/test-coding.sh --interactive   # offers each repair it finds
    ```

    ## Diagnose in order

    The failures nest, so checking out of order misdiagnoses them:

    1. **Is Docker running?** (learning tiers) Most failures are this.
    2. **Is the coordinator reachable?** `curl -s localhost:3034/health/state | jq .` — a grey
       badge means nothing else on the dashboard can be trusted.
    3. **Is that state fresh?** Older than ~3 minutes means the writer stopped, not the services.
    4. **Only then**, look at individual services.

    ## The usual suspects

    | Symptom | Usually |
    |---------|---------|
    | Everything red | Docker not running |
    | `coding` not found | Shell not reloaded since install |
    | Missing tools in the agent | A container that never started |
    | A project absent from the status line | No session monitor for it |
    | Broken right after `coding update` | Roll back: `coding update --rollback` |
    | A feature switched on but not working | `coding-features repair` |

    ## Full reset

    The Full tab has a complete-reset procedure. Try the targeted repairs first — a reset
    discards local state that is usually fine.

=== "📚 Full"

    --8<-- "_tiers/getting-started/verify-repair.deep.md"
