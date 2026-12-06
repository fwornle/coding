# Network Configuration

!!! tip "Every path, and how it recovers"
    [Connectivity & Recovery](../architecture/connectivity.md) maps every path from an agent
    to a model, what has to be up, and each automatic recovery, with the current rules
    (Kerberos ticket requests, the 45 s restart cooldown, the egress pin).
    [Connectivity](../connectivity.md) is the same as slides.

Corporate VPN, proxy detection, and how each agent's API traffic is routed on either
network.

=== "⚡ Quick (~3 min)"

    ## Three environments, one detector

    | Where you are | Path to the model |
    |---------------|-------|
    | On the corporate network | LLM proxy → proxydetox `127.0.0.1:3128` → corporate proxy (Kerberos) |
    | On VPN | the same |
    | At home or anywhere public | LLM proxy → direct |

    The **health coordinator is the single authority** on which one you are in. It probes every
    15 seconds and at once when the OS reports a network change (macOS, Linux); the launcher, the status line and
    the LLM proxy all read its answer rather than detecting independently.

    ## Check where the system thinks you are

    ```bash
    curl -s localhost:3034/health/state | jq .network
    ```

    ## `vpn` and `corporate` mean the same thing

    The coordinator says `vpn`, `corporate` or `open`. The LLM proxy says `corporate` or
    `public`. **`vpn` and `corporate` are the same network** — comparing the two vocabularies as
    raw strings is a real and recurring source of restart loops.

    ## When calls fail on the corporate network

    Routing can look perfect while every off-premises call fails. Check egress, not routing:

    ```bash
    curl -s localhost:12435/health | jq '.egress, .networkMode'
    ```

    `"degraded": true` means no proxy answered on the corporate network. The pin moves on its own
    (every 30 s, and at once when the coordinator sees a network change); if it stays degraded,
    the local proxy or the Kerberos ticket is the problem — `K:NO` in the status line says which.

=== "📚 Full"

    --8<-- "_tiers/guides/network-configuration.deep.md"
