# Troubleshooting

Indexed by symptom. Start with the quick diagnostics, then the section matching what you
are seeing.

=== "⚡ Quick (~3 min)"

    ## First three commands

    ```bash
    status --no-open                              # what the system thinks
    docker compose -f docker/docker-compose.yml ps  # what is actually running
    curl -s localhost:3034/health/state | jq .    # the raw state document
    ```

    If those three disagree with each other, that disagreement **is** the diagnosis — something is
    reading a stale copy.

    ## By symptom

    | What you see | Section |
    |--------------|---------|
    | Install failed, `coding` not found | Installation issues |
    | Sessions not being logged | LSL issues |
    | Containers missing or restarting | Docker issues |
    | The knowledge graph is empty or stale | Knowledge base issues |
    | A tool call was blocked unexpectedly | Constraint monitor issues |
    | Everything is slow | Performance issues |

    ## The rule that saves the most time

    **Check the reporter before the thing reported.** A grey or stale health badge means the
    process writing that state has stopped — the services it describes may be entirely fine.

    ## Last resort

    A complete reset is described in the Full tab. Try targeted fixes first; a reset discards state
    that is usually not the cause.

=== "📚 Full"

    --8<-- "_tiers/reference/troubleshooting.deep.md"
