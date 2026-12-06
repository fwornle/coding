# Why the agent picks grep

Given every tool and no instruction, an agent reaches for text search almost every time.
This is why — and why a single rate is the wrong way to say it.

=== "⚡ Quick (~3 min)"

    ## The headline, and its correction

    Pooled across four runs with an identical tool surface, **1.57%** of tool calls reach a graph
    tool (95% CI [0.1%, 3.0%], clustered on the question).

    But **a single rate is the wrong summary**. Of 16 questions, **4 ever elicit a graph call and
    12 never do**. The agent is not sampling a strategy at a low rate — it applies a
    near-deterministic policy that selects the graph for a small, stable set of questions.

    ## This is a finding about one agent

    Only claude has its tool surface actually enforced. For the other agents "the grep arm" means
    the agent merely wasn't configured with a graph tool, not that it couldn't reach one — so the
    selection behaviour is only measurable on claude.

    ## Coverage is not the driver

    The obvious explanation — the agent avoids the graph because the graph does not cover what it
    needs — **does not hold**. The null result on coverage is one of the more useful things on
    this page, because it rules out the comfortable answer.

    ## Why the interval moved

    Clustering on the question rather than computing over calls. Treating 1,084 correlated tool
    calls as independent observations produces a confidently narrow and wrong band.

=== "📚 Full"

    --8<-- "_tiers/benchmarks/coding-v1/tool-selection.deep.md"
