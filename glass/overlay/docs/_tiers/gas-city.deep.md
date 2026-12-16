## How `glass-exec` starts an agent

A launcher such as Gas City decides an agent is running by looking at its process: the
process must be the agent, and it must live as long as the agent. `glass <agent>` would
break both, since it starts the agent as its child inside a tmux session of glass's own.
`glass-exec` does it the other way round:

1. It picks the agent: `GLASS_AGENT`, else `GC_PROVIDER` (`claude`, `copilot`,
   `opencode` or `pi`). Anything else exits 2 before the agent starts.
2. It runs `glass env <agent> --pid <its own pid>`. That starts the daemon if needed,
   opens a session **bound to that pid**, and prints the session's wiring as shell
   `export` and `unset` lines: the same variables `glass <agent>` sets
   ([Connectivity](connectivity.md)).
3. It applies the lines and **replaces itself** with the agent (`exec`). The agent keeps
   the pid, so the session is bound to the agent, and the launcher watches the agent's
   own process.
4. When the agent exits, the daemon notices the pid is gone and ends the session within
   about a minute.

All arguments go to the agent unchanged, so whatever Gas City passes (prompt, model,
resume flags) reaches it as if `glass-exec` were not there.

![Gas City starts glass-exec; glass-exec opens a glass session bound to its own process, then replaces itself with the agent, whose model calls pass through the glass daemon.](images/glass-exec-launch.png)

## Settings

| Variable | Default | Effect |
|---|---|---|
| `GLASS_AGENT` | `GC_PROVIDER` | the agent to run |
| `GLASS_<AGENT>_BIN` | the agent's name on `PATH` | the binary to run, e.g. `GLASS_OPENCODE_BIN=~/.opencode/bin/opencode` |
| `GLASS_PROJECT` | the city's name (last part of `GC_CITY`), else the git checkout | the project the session is filed under |
| `GLASS_NO_INTERCEPT` | — | `1`: copilot, opencode and pi run without interception, as with `--no-intercept` |

Set them per provider in the provider's `env` table:

```toml
[providers.claude-fast]
base = "builtin:claude"
command = "glass-exec"
option_defaults = { model = "haiku" }
env = { GLASS_AGENT = "claude", GLASS_PROJECT = "nightly" }
```

A provider whose name is not an agent's (here `claude-fast`) needs `GLASS_AGENT`:
`glass-exec` does not know which agent `claude-fast` is.

## The environment the agent inherits

The agent sees the environment of Gas City's tmux server, not of the shell you typed
`gc` in. Two things follow:

- **Proxy settings.** glass uses the `HTTPS_PROXY` / `NO_PROXY` the session starts with,
  as for `glass <agent>`. On the corporate network or VPN, start Gas City from a shell
  with that network's proxy settings.
- **claude's base URL.** An `ANTHROPIC_BASE_URL` already set in that environment
  becomes glass's upstream, as described in *glass next to another local LLM proxy*
  ([Troubleshooting](troubleshooting.md)).

## Agent versions

`glass doctor` checks the same minimum versions for `glass-exec` as for `glass <agent>`.
Gas City reads the agent's printed answer, so opencode below 1.17.0, which exits before
printing it, gives Gas City an empty reply.

## Without Gas City

`glass-exec` works for any launcher that runs a command and watches the process: set
`GLASS_AGENT` instead of relying on `GC_PROVIDER`.

```sh
GLASS_AGENT=claude GLASS_PROJECT=my-batch glass-exec -p "summarise CHANGELOG.md"
```

For a launcher that composes the command line itself, `glass env <agent> --pid <pid>`
prints only the wiring, for the launcher to apply to the process it starts. The pid must
be that process's, so the session ends with it.

## Platforms

`glass-exec` is a POSIX shell script: macOS, Linux and WSL. On native Windows use
`glass <agent> --no-tmux`.
