# Cluster & Routing

See a GPU cluster's nodes at a glance — gateway health, served models, GPUs, CPU and RAM, and jobs — and
follow every call the offload router sent there, kept back, or let fall back.

=== "⚡ Quick (~3 min)"

    ## Two tabs, shown only where they apply

    | Tab | Appears when | Shows |
    |---|---|---|
    | **Cluster** | `~/.glass/cluster.json` exists | one tile per node, a summary, and the routing history beside it |
    | **Routing** | an offload endpoint is set (or a cluster is configured) | the routing history, full width |

    Without either, glass looks exactly as before: no tab, no request to any node.

    ## The Cluster page

    <!-- screenshot: images/ui-cluster.png — the Cluster page with its node grid and the Routing panel -->
    !!! note "Screenshot to come"
        `images/ui-cluster.png` — the node grid, the summary row and the Routing panel.

    - **Summary** — nodes up, gateways healthy (out of the nodes that run a gateway), GPUs
      busy, active jobs, status services; the trace top right is the share of nodes up at each
      poll (the cluster's heartbeat).
    - **Outside the cluster's network** — a cluster on a private network answers only from
      inside it, or over VPN. When no node answers and none refuses a connection, the page says
      *the cluster is not reachable from this machine* and when it was last reached, instead
      of showing tiles of stale facts.
    - **A node tile** — its name and gateway endpoint (`host:port`), a status dot (green:
      gateway healthy, amber: up but no live backend, blue: no gateway — the node answers
      through its status service only, red: not reachable), GPU utilisation and
      memory bars, the host's CPU load and RAM bars, a sparkline (GPU utilisation, or CPU load
      on a node without a GPU driver), the models its gateway serves, the job on it, and when it
      was last seen.
    - **A clicked node** — opens over the grid: GPU utilisation, GPU memory, CPU and RAM (and
      the gateway's latency) as charts with time and value axes, over the last hour the page
      was open; its hardware, gateway backends, models (an adapter framed dashed) and jobs.
      **all nodes** goes back.
    - **History panel** — the calls the offload router handled and the jobs the nodes
      reported, newest first. A card's faint background says what it is on the cluster:
      blues for LLM work — *offload* (the router sent the call), *agent model* (an agent
      configured with a cluster model), *LLM job* — and green for a *non-LLM job*; a call an
      adapter served keeps its colour with a dashed frame. A call no node served has no tint.
      Hover a card and its node lights up; click a tile to show only that node's cards.

    ## Set it up

    The Cluster page rests entirely on files in `~/.glass` on your own machine: glass ships
    no node list and no keys. Whoever has the cluster's credentials writes two files there
    (a devcontainer does it from its `.env`):

    ```json title="~/.glass/cluster.json"
    { "name": "Turing",
      "nodes": [{ "name": "node1", "host": "192.0.2.10" }, { "name": "node2", "host": "192.0.2.11" }],
      "gatewayPort": 8000, "statusPort": 8099 }
    ```

    `name` is optional; with it the page's title reads "Cluster Turing".

    Two keys, two secrets — each optional — in owner-only files:

    ```bash title="~/.config/llm-offload/.env"
    # the gateways' key: lets glass list the models each gateway serves, and offload to it
    # (this machine's shared offload key file — coding's proxy reads it too)
    CLUSTER_OPS_KEY=…
    ```

    ```bash title="~/.glass/.env"
    # the status services' key: lets glass read GPUs, CPU and RAM, jobs and endpoints
    CLUSTER_MON_KEY=…
    ```

    `chmod 600` both — glass refuses a `.env` other users can read. A `CLUSTER_OPS_KEY` still in
    `~/.glass/.env` is moved to the shared file the first time glass reads it. `CLUSTER_OPS_KEY`
    can also be set from the page: **Offload settings** (top right) opens the offload dialog,
    whose API key field writes it when the endpoint is a cluster gateway. The same dialog
    picks each band's model and switches its **thinking** on or off. qwen3.8-27b thinks by
    default; with thinking off it answers a short prompt in ~0.2 s. Those settings are kept
    in `~/.config/llm-offload/offload.json`, shared with coding (see [Offload](offload.md)).

    With neither key, the page still shows each gateway's health. Open `glass ui` → **Cluster**.
    No restart: the file is re-read when it changes. Key files of earlier set-ups
    (`cluster.key`, `cluster-status.key`, `offload.key`) are moved into `.env` once.

    ## The Routing tab

    <!-- screenshot: images/ui-routing.png — the Routing tab with offloaded, fell-back and kept calls -->
    !!! note "Screenshot to come"
        `images/ui-routing.png` — the Routing tab over 24 h.

    One row per call: when, which agent, the decision (**offloaded**, **fell back**, **kept**, or
    **A/B test** in solid blue for a call of a `glass ab` trial),
    the band and who chose it, the model and host that answered, why, latency and tokens.
    A call of a `glass ab` trial says which call of which trial it is and how the trial ended.
    Click it for the model under test, the agent's run time, the time to the call's first token,
    its tool calls and thinking tokens, and a link to the experiment.
    Pick a window (1 h to 30 days) and filter to offloaded calls or the rest.

    The counts (offloaded, fell back, kept, routed, A/B test) and the three totals below them cover
    every call in the window; the list shows the newest 500 of them. Totals: **Served by**
    (`local` = your endpoint, `cloud` = a hosted provider, `none` = neither answered), **Not served as intended** (calls meant for a local endpoint that
    it did not serve — tried and failed, or kept back while it was down or busy — and why:
    `network_error`, `timeout`, `gateway_5xx`, `overloaded` …) and **Cache hit** (how much of
    the prompt came from cache, counting only backends that report it).

    **Next:** what each node is asked, the key, and how a row becomes a decision — open the deep dive.

=== "📚 Deep Dive (full)"

    --8<-- "_tiers/cluster.deep.md"
