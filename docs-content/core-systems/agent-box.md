# Agent Box

`coding` runs claude, copilot, opencode and pi inside a container, the **agent box**. The
agent can edit your project. It cannot touch the guard that checks its tool calls, and it
cannot approve its own exceptions.

=== "⚡ Quick (~3 min)"

    ## The idea

    ![Agent box architecture](../images/agent-box-architecture.png)

    The agent runs inside. What controls it stays outside: the guard's keys, your approval and
    the network gate.

    ## Pick a level

    | | `--no-box` | `--box` (default) | `--strict-box` |
    |---|---|---|---|
    | Runs | on the host, as you | in the box | in the box |
    | Your home, other repos, Docker | everything | not visible | not visible |
    | Dashboard and viewer | full use | look only | hidden |
    | Use it for | work the box refuses, such as `npm install` | everyday work | content you do not trust |

    ## Start it

    ```bash
    coding box build        # once, and after an update of the box
    coding                  # claude in the box; also: coding copilot | opencode | pi
    coding --strict-box     # host pages hidden too
    coding --no-box         # on the host; recorded in the audit log
    coding box apply        # only for work on coding itself: bring the agent's changes over
    ```

    Log the agent in once, inside the box. The status bar shows where you are: dark blue is the
    box, dark green the strict box.

    ## Read on

    | If you want to know … | Read |
    |---|---|
    | how an agent could get out, and what stops it | [Escape Routes](agent-box-escapes.md) |
    | what it can read, write and reach | [What the Box Can Reach](agent-box-access.md) |
    | how a blocked call gets your approval | [Guard & Overrides](agent-box-overrides.md) |
    | Docker or Podman, limits, session logs, measured runs | [Engine, Logs & Measured Runs](agent-box-runtime.md) |

=== "📚 Full"

    --8<-- "_tiers/core-systems/agent-box.deep.md"
