# Reference

Commands, ports, paths and environment variables — the things you look up rather than read.

=== "⚡ Quick (~3 min)"

    ## The five commands

    ```bash
    coding                  # launch the default agent with everything wired up
    curl -s localhost:3034/health   # is the health coordinator up?
    vkb                     # knowledge viewer (127.0.0.1:3032/viewer/coding)
    semantic workflow run wave-analysis --team coding    # refresh the knowledge base
    ./scripts/test-coding.sh                             # verify the installation
    ```

    ## Ports

    | Port | Service | | Port | Service |
    |------|---------|-|------|---------|
    | 3030 | Constraint dashboard | | 3849 | Constraint SSE |
    | 3031 | Constraint API | | 3851 | Graphify |
    | 3032 | **Health dashboard** (+ viewer) | | 6333 | Qdrant |
    | 3033 | Health API | | 6379 | Redis |
    | 3848 | **Semantic Analysis** | | 12435 | LLM proxy |

    Bold are the two you will open most. Note that **3848 runs workflows and 3033 does not** —
    the health API answers a workflow request with a bare 404.

    ## Going deeper

    [Commands](commands.md) · [API](api.md) · [Troubleshooting](troubleshooting.md)

=== "📚 Full"

    --8<-- "_tiers/reference/index.deep.md"
