# Architecture

The design principles behind the infrastructure, and where each of them lives in the code.

=== "⚡ Quick (~3 min)"

    ## Four ideas explain the design

    1. **The agent is replaceable.** Everything shared lives outside the agent; adding one is a
       single config file in `config/agents/`, not a change to common code.
    2. **Knowledge is stored in tiers.** Fast in memory, durable in LevelDB, reviewable as
       git-tracked JSON exports.
    3. **Enforcement happens before execution.** Constraints are PreToolUse hooks, so a bad call
       is blocked rather than reported.
    4. **Supervision is layered.** Watchdog, coordinator, verifier and service health escalate
       progressively instead of one monitor trying to catch everything.

    ## Where things live

    | Concern | Where |
    |---------|-------|
    | Agent definitions | `config/agents/<name>.sh` |
    | Shared startup | `scripts/launch-agent-common.sh` |
    | Session wrapping | `scripts/tmux-session-wrapper.sh` |
    | Knowledge store | `~/.coding/data/<scope>/var/dolt/knowledge` |
    | Knowledge to share | `.coding/kb/` in each project |
    | Session logs | `.coding/history/` in each project |
    | Everything else | [Where Your Data Lives](../reference/data-locations.md) |

    ## Read next

    [Health Monitoring](health-monitoring.md) for the supervision layers,
    [Data Flow](data-flow.md) for how information moves between systems, and
    [LLM Routing](llm-routing.md) for how a model is chosen for a piece of work.

=== "📚 Full"

    --8<-- "_tiers/architecture/index.deep.md"
