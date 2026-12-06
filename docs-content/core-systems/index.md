# Core Systems

These systems run behind every session. This is what each one is for and how they feed each
other.

=== "⚡ Quick (~3 min)"

    ## The systems at a glance

    | System | Does | You interact with it via |
    |--------|------|--------------------------|
    | **Live Session Logging** | Records every prompt, tool call and response | Nothing — it is automatic |
    | **Knowledge Management** | Extracts a searchable graph from history and git | `semantic`, and `vkb` to browse |
    | **Observational Memory** | Captures observations across all four agents, consolidated into digests and insights | The knowledge base |
    | **OKB** | Cross-repo root-cause analyses and runbooks | Its own viewer |
    | **Constraints** | Blocks a violating tool call before it executes | The dashboard at `:3030` |
    | **Agent Box** | Runs the agent in a container under a guard it cannot edit; you approve overrides with a factor | `coding box`, `coding guard`, `coding --no-box` |
    | **Health Monitoring** | Supervises services and restarts what dies | `coding --health`, `:3032` |
    | **Status Line** | Live health, cost and logging state | Your tmux bar |

    ## Commands you will actually type

    ```bash
    coding --health                                      # is everything up
    vkb                                                  # browse the knowledge graph
    semantic workflow run wave-analysis --team coding     # refresh that graph
    semantic workflow status                              # how far it has got
    ```

    Logging and constraints need no commands at all — they are hooks and daemons that start with
    the session.

    ## Reading the room

    If the status bar shows red, or `coding --health` disagrees with what you are seeing, start
    at [Health Monitoring](../architecture/health-monitoring.md). If a tool call was blocked and
    you think it should not have been, [Constraints](constraints.md) explains the rule and the
    override.

=== "📚 Full"

    --8<-- "_tiers/core-systems/index.deep.md"
