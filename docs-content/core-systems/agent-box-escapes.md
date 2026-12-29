# Escape Routes

How an agent could get out of the [agent box](agent-box.md), what stops it, and what is
still to do.

=== "⚡ Quick (~3 min)"

    ## The principal ways out

    [![The principal ways out of the agent box. Stopped: breaking the container, approving its own exception. Narrowed: switching off its guard, sending data out, misusing a host service, reading what is not its business, leaving something in the project that the host runs later.](../images/agent-box-escape-routes.svg)](../images/agent-box-escape-routes.svg){: target="_blank" rel="noopener" title="Open full-size image" }

    ## What to remember

    - **The container holds.** The agent is not root, has no Docker socket and no route to the
      internet.
    - **The weak spot is what it leaves behind.** A git hook or a script in your project runs on
      your machine later, with your rights. Git and tool settings are therefore read-only in the
      box.
    - **Read the exit report.** The launcher lists other changed files that your tools act on.
      Look at them before you use git, your editor or `npm`.
    - **Working on coding itself?** The agent gets its own copy, because this machine runs code
      from that folder. Bring its changes over with `coding box apply`.

=== "📚 Full"

    --8<-- "_tiers/core-systems/agent-box-escapes.deep.md"
