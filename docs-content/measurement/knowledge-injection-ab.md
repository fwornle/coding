# Does Knowledge Injection Help? A Controlled A/B

Two arms of the same agent, differing only in whether retrieved knowledge is prepended to
the prompt. Graded mechanically, with no model in the loop.

=== "⚡ Quick (~3 min)"

    ## The headline

    On tasks whose answers live in the knowledge base rather than in the code, the control arm
    failed where the treatment arm succeeded in **9 of 11 cases (82%, 95% Wilson 52–95%)** — and
    spent **3.1× the steps, 1.8× the wall-clock and 6.8× the tokens** failing.

    Injection was not a trade of cost against accuracy. It was cheaper *and* correct.

    ## The kind of test

    Closed-book versus open-book, **not** needle-in-a-haystack. The graded fact is deliberately
    **absent** from the frozen repository copy both arms work in, so the only way to know it is
    to have been given it.

    Each task asks for an operator runbook, graded by regular expressions over the produced file.

    ## The caveat that must travel with the number

    82% is **not** the probability that injection helps on an arbitrary task, and must never be
    quoted as though it were.

    The gates are mined from what the treatment arm wrote, so the treatment arm passes them close
    to by construction. The load-bearing half of the measurement is the **control arm's failure**
    — which nothing in the gate's construction arranged, because the control arm is never
    consulted while a gate is built.

    ## What it does not establish

    One model, one repository, deliverables that are documents rather than code that must compile
    and pass tests. At n=11 the interval is wide enough to size the next round rather than settle
    the question — **report it as a pilot**.

    One curated task showed injection making things *worse*. That is the most transferable
    finding here.

=== "📚 Full"

    --8<-- "_tiers/measurement/knowledge-injection-ab.deep.md"
