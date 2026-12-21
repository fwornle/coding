# Health Dashboard

Where to look when something is unhealthy, and the supervision design that decides what
"unhealthy" even means.

=== "⚡ Quick (~3 min)"

    ## Open it

    [localhost:3032](http://localhost:3032). The same state is available raw:

    ```bash
    curl -s localhost:3034/health/state | jq .
    ```

    ## What the dashboard shows

    Service health and container state, per-project session activity, the knowledge-workflow
    monitor with its debug controls, database health, and performance metrics. Tabs whose
    feature is off are not shown.

    When a newer release of `coding` is out, a banner across the top says so — "coding x.y.z
    is available" — with an **Update** button, the release notes and a link to the release on
    GitHub. Update runs `coding update` on the host through the health coordinator; dismissing
    the banner hides it until the next release.

    The **Features** tab chooses which parts of `coding` run. Beside the list of switches,
    **How the parts fit** draws them as a map: click a box to switch a feature, or a family
    title to switch the family. Dependencies are honoured and nothing is saved until
    **Save & apply**. See [Composing What Runs](features.md).

    The card-stack icon at the top right (beside Teams) opens the **Timeline**: the knowledge base in 3D,
    each observation, digest and insight at its own date, in the dashboard's theme. It is the
    separate timeline app, so it opens only while that app runs (`npm run dev` in its
    checkout, at [localhost:3001](http://localhost:3001)). See [Knowledge Timeline](../knowledge-bases/timeline.md).

    ## The one idea behind the design

    **Every layer assumes the one below it might be lying.** A process that exists is not a
    process that works, so liveness is judged by heartbeats rather than by the process being
    present. That is what catches a wedged service — alive, answering `ps`, doing nothing.

    ## Diagnosing in order

    1. Is the **coordinator** reachable? A grey badge means the reader has nothing to read.
    2. Is the state **fresh**? Older than 180s means the writer stopped, not the services.
    3. Then, and only then, look at what the state says about individual services.

    Skipping to step 3 is how a coordinator problem gets misdiagnosed as five service problems.

    ## Watching a knowledge run

    The workflow monitor shows the extraction pass live, with debug controls for single-stepping
    against a mocked LLM — which is the cheap way to understand the workflow.

=== "📚 Full"

    --8<-- "_tiers/guides/health-dashboard.deep.md"
