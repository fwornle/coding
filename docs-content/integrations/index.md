# Integrations

The MCP servers and services that run alongside your agent, what each one is for, and
which port it answers on.

=== "⚡ Quick (~3 min)"

    ## What runs alongside the agent

    | Integration | Gives the agent |
    |-------------|-----------------|
    | [Semantic Analysis](semantic-analysis.md) | The 14-agent knowledge extraction workflows |
    | [Constraint Monitor](constraint-monitor.md) | Rule checking on every tool call |
    | [Graphify](graphify.md) | A tree-sitter code graph — ask about structure instead of grepping |
    | [Dashboard](dashboard.md) | Health, tokens, measurement, all at `:3032` |
    | [LLM CLI Proxy](llm-cli-proxy.md) | One routed, accounted path for every LLM call |

    ## The ports worth remembering

    | Port | Service |
    |------|---------|
    | 3032 | Health dashboard — the one you open; the knowledge viewer (`vkb`) is at `/viewer/` |
    | 3033 | Health API |
    | 3030 | Constraint dashboard |
    | 3848 | Semantic Analysis (workflows) |
    | 12435 | LLM proxy |

    `3848` runs workflows and `3033` does not — sending a workflow to the health API returns a
    confusing 404, and it is the single most common mix-up here.

    ## Check they are up

    ```bash
    curl -s localhost:3034/health          # the health coordinator (host)
    curl -s localhost:3033/health | jq .   # the health API
    docker compose -f docker/docker-compose.yml ps   # which containers are up
    ```

=== "📚 Full"

    --8<-- "_tiers/integrations/index.deep.md"
