# Measurement and Judging Lessons

Everything here was learned by getting it wrong first. Read it before writing a question,
changing a matcher, or believing a table.

=== "⚡ Quick (~3 min)"

    ## The one pattern

    **The detector names a symptom, never a cause.**

    The harness flags *disagreements* — cells where the deterministic checklist and the LLM judge
    differ materially. It is a good alarm and a bad diagnosis. Four times it pointed at a
    question; four times the question was fine:

    | The alarm said | The actual cause |
    |----------------|------------------|
    | B3 is a bad question | The judge's rubric listed optional facts under "REQUIRED FACTS" |
    | B1 is a bad question | The **answer key was false** — the arms had worked that out and were penalised for it |
    | B1 is still wrong | A regex that could not read the phrase split across markdown |
    | A1 is a bad question | A matcher simultaneously too loose and too narrow on the same fact |

    ## The corollary

    **A question appearing in the disagreement list is weak evidence that the question is at
    fault.** Of every investigation run, none ended at the question: two ended at the answer key,
    two at a matcher, one at the judge's prompt.

    ## Before you change anything

    Test a candidate matcher **against the stored answers** before adopting it. Changing an answer
    key obliges a re-judge, not just a regrade — the judge scored against the old key.

    ## Record what was served

    Not what was requested. The two differ, and only one of them is what happened.

=== "📚 Full"

    --8<-- "_tiers/benchmarks/measurement-lessons.deep.md"
