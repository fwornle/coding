# Code-retrieval benchmark: `coding-v1`

**Does a code-graph backend earn its keep, compared with an agent that just greps?**

=== "⚡ Quick (~3 min)"

    ## The answer

    **No measurable correctness gain.** Every arm's median correctness is 1.00 — grep, graphify,
    codegraph and hybrid alike. What differs is what asking costs.

    | | grep | graphify | codegraph | hybrid |
    |---|--:|--:|--:|--:|
    | Correctness (median) | 1.00 | 1.00 | 1.00 | 1.00 |
    | Tokens per query | **69,164** | 139,809 | 72,662 | 78,854 |
    | Latency per query | 16.2s | 29.3s | 15.1s | **14.4s** |
    | Hard failures | 0/48 | 0/48 | 0/48 | 0/48 |

    ## Read the claude column only

    It is the only agent whose tool surface is actually **enforced**, so it is the only one where
    "the grep arm" means the agent *could not* reach a graph tool rather than merely wasn't
    configured with one.

    ## What the agent does when free to choose

    Given every tool and no instruction, it reaches for text search **91%** of the time. But a
    single rate is the wrong summary: of 16 questions, **4 ever elicit a graph call and 12 never
    do**. That is a near-deterministic policy, not a low sampling rate.

    ## The honest framing

    A **null result on 16 questions** — not proof that code graphs are worthless. One question
    still runs against the graph arms, three now run in their favour, and the earlier headline
    finding was withdrawn when it turned out to measure a broken index rather than a backend.

=== "📚 Full"

    --8<-- "_tiers/benchmarks/coding-v1/README.deep.md:3"
