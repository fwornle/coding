# API Reference

The tools and HTTP endpoints the system exposes, and how each is reached.

=== "⚡ Quick (~3 min)"

    ## One MCP server, two CLIs

    **Graphify** is the only remaining MCP server. The semantic-analysis and constraint-monitor
    tools still exist and do the same work — they are reached by running a command instead:

    | Surface | Reached by |
    |---------|------------|
    | Semantic analysis | `semantic <command>`; `semantic tools` lists them |
    | Constraint monitor | `constraints <command>` — works with the container down |
    | Graphify | MCP at `http://localhost:3851/mcp` |

    Retiring those two as MCP servers removed roughly **14 KB of tool schema from every context
    window**.

    ## The endpoints you will actually use

    ```bash
    curl -s localhost:3034/health/state | jq .    # live health, the source of truth
    curl -s localhost:12435/health | jq .         # LLM proxy
    curl -s localhost:3033/api/health | jq .      # health API (backs the dashboard)
    ```

    ## The port pairs that get confused

    **12435** is the LLM proxy, **12436** is observations. **3848** runs workflows, **3033** does
    not. Both mistakes fail as a bare 404 that names nothing.

    ## Generic tool access

    ```bash
    semantic tools                            # everything available
    semantic tool <name> '{"key":"value"}'    # invoke one directly
    ```

=== "📚 Full"

    --8<-- "_tiers/reference/api.deep.md"
