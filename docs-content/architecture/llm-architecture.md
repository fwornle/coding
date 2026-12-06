# LLM Architecture

The provider layer underneath routing: which backends exist, how quota and fallback are
handled, and what happens when a subscription runs out.

=== "⚡ Quick (~3 min)"

    ## What this layer is

    A single shared library that every LLM caller in the project goes through, replacing three
    separate abstractions that each handled providers differently. It owns provider registration,
    caching, circuit-breaking and metrics.

    It answers **how a provider is talked to**. Which provider a given piece of work goes to is a
    separate question, answered by [LLM Routing](llm-routing.md).

    ## Subscriptions first, APIs as fallback

    Work is served from flat-rate subscription accounts wherever possible, and only falls through
    to metered API keys when those cannot serve it — on quota exhaustion, or when a capability is
    missing.

    ## Three modes

    | Mode | Uses | For |
    |------|------|-----|
    | **Mock** | No network at all | Tests and single-stepping a workflow |
    | **Local** | A local model runner | Offline or cost-free work |
    | **Public** | Cloud providers | Normal operation (default) |

    ## Resilience defaults

    A circuit breaker opens after **5 consecutive failures** and resets after **60 seconds**; an
    LRU cache holds 1,000 entries for an hour. Both are shared by every caller, so one service's
    retries do not become every service's outage.

=== "📚 Full"

    --8<-- "_tiers/architecture/llm-architecture.deep.md"
