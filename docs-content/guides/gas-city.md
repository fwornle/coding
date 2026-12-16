# Gas City & Other Launchers

Some tools start the agent themselves: [Gas City](https://docs.gascity.com/) runs each
agent of a city in its own tmux session and watches its process. `coding-proxy-exec`
routes those agents through coding's LLM proxy, on your subscriptions, without the
`coding` launcher.

=== "⚡ Quick (~3 min)"

    ## One line per provider

    Point the provider's `command` at `bin/coding-proxy-exec` in your coding checkout, in
    `city.toml`:

    ```toml
    [providers.claude]
    base = "builtin:claude"
    command = "/path/to/coding/bin/coding-proxy-exec"

    [providers.pi]
    base = "builtin:pi"
    command = "/path/to/coding/bin/coding-proxy-exec"
    ```

    Gas City sets `GC_PROVIDER` for every agent session, so the wrapper knows which agent to
    start: `claude`, `copilot`, `opencode` or `pi`. A provider with another name
    (`claude-fast`) also needs `env = { CODING_PROXY_AGENT = "claude" }`.

    ![Gas City starts coding-proxy-exec; it wires the agent for the LLM proxy, checks the proxy answers, then replaces itself with the agent; without a proxy the launch stops.](../images/coding-proxy-exec-launch.png)

    ## What you get, and what you do not

    | | `coding <agent>` | `coding-proxy-exec` |
    |---|---|---|
    | Calls through the LLM proxy (routing, subscriptions, token usage) | yes | yes, the same wiring |
    | Proxy down | launch stops | launch stops |
    | Project in token usage | the repository | the city's name (`GC_CITY`) |
    | Services started, tmux wrapper, status line, session logging | yes | no: Gas City owns the session |

    The LLM proxy runs as a launchd / systemd service once coding is installed; the wrapper
    needs nothing else.

    ## When the proxy is down

    The agent does **not** start: the wrapper exits 1 and prints the command that restarts
    the proxy, as a `coding` launch does. `CODING_PROXY_ROUTE=0` in the provider's `env`
    starts it direct and unmeasured instead.

=== "📚 Full"

    --8<-- "_tiers/guides/gas-city.deep.md"
