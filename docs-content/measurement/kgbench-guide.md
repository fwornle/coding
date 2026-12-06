# Benchmarking Agent Systems

How to measure systems that do cognitive work with LLMs so the numbers survive scrutiny.
kgbench is the worked example; the hazards are the point.

=== "⚡ Quick (~3 min)"

    ## The hazard

    Every control described here exists because a run without it produced a **plausible,
    publishable, wrong** result. Among them: several distinct channels by which answers leaked into
    the systems being tested, a comparison that turned out to be one configuration measured
    against itself, a token column that silently double-counted, and a report that published a
    grading model which had never graded anything.

    Each of those produced a tidy table. That is what makes this hard — the failure mode is not
    an error message, it is a believable number.

    ## The vocabulary

    Five terms carry the whole framework:

    | Term | Means |
    |------|-------|
    | **Arm** | One retrieval strategy under test |
    | **Cell** | One (arm × agent × model × question × rep) — a single measured run |
    | **Axis** | A dimension the matrix varies |
    | **Containment** | What a system is allowed to read |
    | **Baseline** | The token floor that must be subtracted before arms are comparable |

    ## The one rule

    **Measure the thing you claim to be measuring.** Almost every failure below is a case of
    something else varying at the same time — the environment, the harness overhead, the grader,
    or the answer being reachable by a route nobody accounted for.

    ## Read next

    The [Glossary](kgbench-guide.md#glossary) defines every term precisely. The
    [Tutorial](kgbench-tutorial.md) is hands-on. [Experimental Design](kgbench-experimental-design.md)
    enumerates each control and the failure that motivated it.

=== "📚 Full"

    --8<-- "_tiers/measurement/kgbench-guide.deep.md"
