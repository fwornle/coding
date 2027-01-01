# Live Session Logging

Every conversation, captured as it happens, classified to the right project and stripped of
secrets — without you doing anything.

=== "⚡ Quick (~3 min)"

    ## Where your sessions go

    `.coding/history/YYYY/MM/`, one file per time window, named
    `YYYY-MM-DD_HHMM-HHMM-<hash>.jsonl`.

    There is nothing to run. Logging starts with the session and stops with it.

    ## What it handles for you

    | Concern | How |
    |---------|-----|
    | Multi-project work | A 5-layer classifier decides which project each piece belongs to |
    | Secrets | Redacted before anything is written |
    | Reliability | Layered monitoring, designed for zero data loss |
    | Other agents | Claude, Copilot CLI, OpenCode and Pi all captured |

    ## Reading them back

    Use `/sl` in a session to load recent logs for continuity. Files are ordered by
    **filename**, not modification time — a checkout or submodule update rewrites mtimes
    wholesale, and only the date-encoded name is reliable.

    ## When logging looks stalled

    The `[LSL●]` badge appears in the status bar **only when this pane's logging is unhealthy** —
    no badge is good news. If it does appear, check the per-project log under `<data home>/var/logs/`.

=== "📚 Full"

    --8<-- "_tiers/core-systems/lsl.deep.md"
