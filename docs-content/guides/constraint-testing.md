# Constraint Testing

Constraints are checked before a tool call runs, not after. This is how they fire, how to
test one, and how to override a false positive honestly.

=== "⚡ Quick (~3 min)"

    ## What a constraint does

    A PreToolUse hook sees each tool call **before execution**. A CRITICAL or ERROR match blocks
    the call; WARNING and INFO let it through with feedback. Eighteen ship configured, covering
    security, architecture, code quality and documentation.

    | Severity | Score impact | Tool call |
    |----------|--------------|-----------|
    | CRITICAL | −3.0 | blocked |
    | ERROR | −2.0 | blocked |
    | WARNING | −1.0 | proceeds |
    | INFO | −0.5 | proceeds |

    Compliance starts at 10.0 and each violation subtracts.

    ## When one blocks you

    Read what it says — the message names the rule and usually the fix. Then **fix the code**.

    Do not reword the command to slip past the pattern. Swapping an API purely to dodge a regex
    leaves the real problem in place and removes the only signal that it was there.

    ## When it is genuinely wrong

    Ask the user, with a reason they can check. The block filed a draft with the host guard
    that nobody sees. Explain it with
    `coding guard ask <id> --need "<what the call has to do>" --why "<why the rule cannot be followed>"`.
    `--why` must be a fact: an error you got, a missing tool, why the match is a false positive.
    The guard refuses vague or template text. An accepted explanation opens the approval page
    in the user's browser; give them the rule, your reason and the link. They approve it with
    Touch ID, phone, security key or password, then the same call is repeated. Nothing typed
    into a prompt overrides a rule.

    That keeps the escape hatch auditable — an override is a signed, logged decision by the
    user, a reworded command is a silent one.

    ## Where to look

    The dashboard at [localhost:3030](http://localhost:3030) shows the live violation feed,
    compliance trend and each rule's configuration.

=== "📚 Full"

    --8<-- "_tiers/guides/constraint-testing.deep.md"
