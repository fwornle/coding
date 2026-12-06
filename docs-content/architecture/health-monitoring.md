# Health Monitoring

One process owns the live health state. Everything else either reports into it or reads
from it — which is what makes the dashboard, the status line and the hooks agree.

=== "⚡ Quick (~3 min)"

    ## The shape of it

    A single **health coordinator** on `:3034` holds the truth. Reporters POST signals to it;
    consumers GET state from it. There is exactly one writer.

    ```
    reporters  ──POST──▶  coordinator :3034  ──GET──▶  consumers
    (ETM, probes)         /health/state              (status line,
                                                      dashboard, hooks)
    ```

    ## Checking health

    ```bash
    status --no-open                             # the summary
    curl -s localhost:3034/health/state | jq .   # the raw truth
    ```

    The dashboard renders the same state at [localhost:3032](http://localhost:3032).

    ## Two things that look like bugs and are not

    **A grey health badge** means the coordinator is unreachable, not that a service is down —
    the reader has nothing to read.

    **A stale badge** (state older than 180s) means the writer stopped, not that the services
    stopped. Check the coordinator before checking what it reports on.

    ## When something is genuinely stuck

    A wedged process does not die: `ps` shows it alive while it has stopped doing work. That is
    why the coordinator marks a reporter stopped after **15 seconds** without a heartbeat, rather
    than trusting that the process exists.

=== "📚 Full"

    --8<-- "_tiers/architecture/health-monitoring.deep.md"
