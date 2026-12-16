## How `coding-proxy-exec` starts an agent

A launcher such as Gas City decides an agent is running by looking at its process: the
process must be the agent, and it must live as long as the agent. `coding <agent>` would
break both, since it starts services and wraps the agent in a tmux session of its own.
`coding-proxy-exec` runs only the routing part of a `coding` launch, then gets out of the
way:

1. It picks the agent: `CODING_PROXY_AGENT`, else `GC_PROVIDER` (`claude`, `copilot`,
   `opencode` or `pi`). Anything else exits 2 before the agent starts.
2. It sets the project: `CODING_PROJECT_ID`, else the last part of `GC_CITY`, else the
   current directory's name.
3. It runs the two phases of `lib/agents/proxy-routing.mjs` that `coding` runs:
   **pre-launch** (opencode's provider config, pi's `models.json` and settings, copilot's
   inherited BYOK variables cleared) and **route** (probe the proxy's `/health`, then
   base URLs, headers and BYOK variables).
4. It **replaces itself** with the agent (`exec`), with the arguments it was given. The
   agent keeps the pid, so Gas City watches the agent's own process.

![Gas City starts coding-proxy-exec; it wires the agent for the LLM proxy, checks the proxy answers, then replaces itself with the agent; without a proxy the launch stops.](../images/coding-proxy-exec-launch.png)

What each agent is pointed at is the same table as for `coding`:
[Connectivity & Recovery → Agent → LLM proxy](../architecture/connectivity.md#agent-llm-proxy).
Log lines go to stderr, prefixed `[coding-proxy-exec]`.

## Settings

| Variable | Default | Effect |
|---|---|---|
| `CODING_PROXY_AGENT` | `GC_PROVIDER` | the agent to start |
| `CODING_PROXY_HARNESS` | the agent's name on `PATH` | the executable to start, e.g. `~/.opencode/bin/opencode` |
| `CODING_PROJECT_ID` | the city's name, else the directory's | the project the proxy files usage under |
| `CODING_PROXY_ROUTE` | `1` | `0` / `off`: start direct and unmeasured |
| `LLM_PROXY_PORT` | `12435` | the proxy's port |
| `TASK_ID`, `CODING_COPILOT_BAND`, `COPILOT_MODEL`, … | as for `coding` | see [LLM Routing](../architecture/llm-routing.md) |

Set them per provider in the provider's `env` table:

```toml
[providers.claude-fast]
base = "builtin:claude"
command = "/path/to/coding/bin/coding-proxy-exec"
option_defaults = { model = "haiku" }
env = { CODING_PROXY_AGENT = "claude", CODING_PROJECT_ID = "nightly" }
```

A provider whose name is not an agent's (here `claude-fast`) needs `CODING_PROXY_AGENT`.

## What a `coding` launch adds

`coding-proxy-exec` does not start the services, does not wrap the agent in tmux, and
shows no status line; Gas City owns the session and its terminal. Session logging and
pipe capture are set up by the `coding` launcher, which the wrapper skips.

Claude Code's hooks are a different matter: coding installs them into Claude Code's own
settings, so constraint checks and knowledge injection run in every Claude Code session,
including the ones Gas City starts.

## Agent versions

Gas City reads the agent's printed answer. opencode below 1.17.0 exits before printing
it, so Gas City gets an empty reply; `install.sh` and `coding opencode` warn about such a
version, and the fix is
`curl -fsSL https://opencode.ai/install | bash -s -- --no-modify-path`.

## Without Gas City

The wrapper works for any launcher that runs a command and watches the process: set
`CODING_PROXY_AGENT` instead of relying on `GC_PROVIDER`.

```sh
CODING_PROXY_AGENT=pi CODING_PROJECT_ID=my-batch coding-proxy-exec -p "summarise CHANGELOG.md"
```

## coding or glass

[glass](https://fwornle.github.io/glass/gas-city/) ships a wrapper of the same shape,
`glass-exec`. They do different jobs: `coding-proxy-exec` **routes** the agent's calls
through coding's proxy, which picks providers and models; `glass-exec` only **measures**
them and leaves the agent's own login and model in place. Use one per provider.
