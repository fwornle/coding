# Observational Memory

The system notices what you do, distils it daily, and turns the durable parts into project
knowledge.

=== "⚡ Quick (~3 min)"

    ## Three tiers

    | Tier | What | When | Volume |
    |------|------|------|--------|
    | **Observations** | Per-exchange summaries — intent, approach, artifacts, result | Real time | ~30/day |
    | **Digests** | Daily thematic summaries of a work session | End of day | ~7/day |
    | **Insights** | Persistent project knowledge | Weekly, or after ≥5 new digests | ~10 total |

    Each tier is a compression of the one below it. Nothing is promoted for being recent — only
    for surviving the distillation.

    ## Where it lives

    The runtime store is km-core's graph store at `.data/knowledge-graph/`, with git-tracked JSON
    exported to `.data/observation-export/` so knowledge travels with the repository.

    The observations API is on **port 12436**.

    ## Historical note when reading the Full tier

    Sections describing SQLite, WAL mode and single-owner corruption recovery are **historical**.
    All four writer, consolidator, pruner and retrieval surfaces are km-core-native now; that
    prose is kept for context, not as current behaviour.

    ## Seeing it

    The dashboard's memory tiers let you browse observations, digests and insights, and the same
    material is what gets injected into later sessions.

=== "📚 Full"

    --8<-- "_tiers/core-systems/observational-memory.deep.md"
