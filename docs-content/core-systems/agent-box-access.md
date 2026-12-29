# What the Box Can Reach

What an agent in the [agent box](agent-box.md) can read, write and call.

=== "⚡ Quick (~3 min)"

    ## Every path at a glance

    Grey is an agent on the host: it reaches everything you can. Colour is the same agent in the
    box.

    [![Every path an agent can read or write: the host agent (grey) reaches all of them; the boxed agent's access per path in colour.](../images/agent-box-access.svg)](../images/agent-box-access.svg){: target="_blank" rel="noopener" title="Open full-size image" }

    ## The short version

    | | In the box |
    |---|---|
    | **Your project** | read-write, except git config, hooks and tool settings |
    | **The rest of your machine** | not visible, apart from read-only skills and the coding repo |
    | **Network** | model calls, the guard, the agent's own login; every refusal is reported |
    | **`git push`, `git fetch`, `gh`** | work through the guard, for the remotes the project had |
    | **coding containers** | `coding svc status`, `logs`, `restart`; `up` and `rebuild` ask you |
    | **`npm install`, `pip install`** | refused: use a host shell |

=== "📚 Full"

    --8<-- "_tiers/core-systems/agent-box-access.deep.md"
