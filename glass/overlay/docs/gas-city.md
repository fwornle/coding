# Gas City & Other Launchers

Some tools start the agent themselves: [Gas City](https://docs.gascity.com/) runs each
agent of a city in its own tmux session and watches its process. `glass-exec` measures
those agents too.

=== "⚡ Quick (~3 min)"

    ## One line per provider

    Point the provider's `command` at `glass-exec` in `city.toml`:

    ```toml
    [providers.claude]
    base = "builtin:claude"
    command = "glass-exec"

    [providers.copilot]
    base = "builtin:copilot"
    command = "glass-exec"
    ```

    Gas City sets `GC_PROVIDER` for every agent session, so `glass-exec` knows which agent
    to start. A provider with another name (`claude-fast`) also needs
    `env = { GLASS_AGENT = "claude" }`. Use the full path (`which glass-exec`) if Gas
    City's tmux server does not have the npm bin directory on its `PATH`.

    ![Gas City starts glass-exec; glass-exec opens a glass session bound to its own process, then replaces itself with the agent, whose model calls pass through the glass daemon.](images/glass-exec-launch.png)

    ## What changes, and what does not

    | | `glass <agent>` | `glass-exec` |
    |---|---|---|
    | Who starts the agent | glass | the launcher (Gas City) |
    | Measured | yes | yes, the same way |
    | tmux and status line | glass's | the launcher's: no glass bar |
    | Session ends | when the agent exits | when the agent exits |
    | Project | the git checkout | the city's name (`GC_CITY`) |

    The agent keeps its own login and its own model choice; glass only measures. See the
    session live with `glass watch` in another terminal, or in `glass ui`.

    ## When the daemon is down

    The agent still starts, **unmeasured**, with one warning on stderr. Gas City never
    loses an agent because glass is not running.

=== "📚 Deep Dive (full)"

    --8<-- "_tiers/gas-city.deep.md"
