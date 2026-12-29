# Guard & Overrides

The guard checks every tool call. When a rule stands in the way of legitimate work, only you
can let the call through.

=== "⚡ Quick (~3 min)"

    ## From block to approval

    ![Override flow](../images/agent-box-override-flow.png)

    1. A rule blocks a call. The agent first tries to follow the rule; most blocks end there.
    2. If it cannot, it explains why. The guard opens the approval page in your browser.
    3. You compare the rule with the agent's reason and pick a scope: this call, some minutes,
       or the session.
    4. You confirm with a fingerprint, phone, security key or password. The agent repeats the
       call.

    Nothing typed into a prompt overrides a rule.

    ## The commands

    ```bash
    coding guard enroll        # add a factor; enrol more than one
    coding guard pending       # what is waiting for you
    coding guard approve <id>  # open the approval page
    coding guard deny <id>
    coding guard audit         # who asked, who approved
    ```

    ## Why the agent cannot cheat

    | Attempt | What stops it |
    |---|---|
    | edit or switch off the guard | it is root-owned in the image |
    | write the file through the shell instead | files are checked after each call, and undone |
    | forge an approval | the signing key is on the host, outside the box |

=== "📚 Full"

    --8<-- "_tiers/core-systems/agent-box-overrides.deep.md"
