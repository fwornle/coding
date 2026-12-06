# Experimental Design

Every control standing between a benchmark run and a number you should not trust — and,
for each, the specific failure that made it necessary.

=== "⚡ Quick (~3 min)"

    ## Nothing here is hypothetical

    Every control below exists because a run without it produced a plausible, publishable, wrong
    result.

    ## The seven parts

    | Part | Controls |
    |------|----------|
    | 1 | **Containment** — what the system is allowed to read |
    | 2 | **Enforcement** — what it is allowed to do |
    | 3 | **The asymmetry that cannot be fixed** |
    | 4 | **The environment** it inherits |
    | 5 | **Making token counts comparable** |
    | 6 | **Scoring** without fooling yourself |
    | 7 | **What is still not controlled** |

    Part 7 is not an omission. A design document that lists only solved problems is telling you
    less than it appears to.

    ## The one principle

    Measure the thing you claim to be measuring. Every failure catalogued here is a case of
    something else varying at the same time — the answer reachable by an unaccounted route, the
    harness overhead differing between arms, or the grader itself being under test.

    ## If you read one part

    **Part 3.** Some asymmetries between arms cannot be engineered away, only stated. Knowing
    which ones those are is the difference between a limitation and a flaw.

=== "📚 Full"

    --8<-- "_tiers/measurement/kgbench-experimental-design.deep.md"
