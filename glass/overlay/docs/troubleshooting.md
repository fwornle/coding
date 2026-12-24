# Troubleshooting

Start with `glass doctor`; most problems show up there.

=== "⚡ Quick (~3 min)"

    ## Common problems

    | Symptom | Fix |
    |---|---|
    | "daemon not reachable … running unmeasured" | See `~/.glass/logs/daemon.log`; port taken → `GLASS_PORT=<free port>` |
    | In tmux, dragging the mouse selects nothing, or nothing reaches the clipboard | Restart the agent with `glass <agent>`: the session's mouse bindings and the agent's mouse setting are set when it starts. The agent makes the selection (Copilot copies with Ctrl+C outside macOS) ([Status Line → Selecting text](status-line.md)). In a session that did work: drag once more. A terminal can lose its mouse mode (VS Code's does at times), and each click turns it back on |
    | In tmux, a selection is a block of whole lines that takes in the agent's sidebar or vertical bars | tmux's copy-mode selected instead of the agent: restart it with `glass <agent>` (without `GLASS_AGENT_MOUSE=off`) so the drag goes to the agent, or press `q` to leave copy-mode |
    | `opencode run` (or an OpenCode `glass ab` trial) prints no answer, exit 0 | `opencode --version` must be ≥ 1.17.0 (`glass doctor` shows ✗ below it): `curl -fsSL https://opencode.ai/install \| bash -s -- --no-modify-path` |
    | Under Gas City an agent runs but nothing is recorded | The provider's `command` must be `glass-exec`; a provider not named after its agent needs `GLASS_AGENT` in its `env`; the agent's stderr shows "daemon not reachable" when glass was down at start ([Gas City](gas-city.md)) |
    | No rows for copilot | `copilot --version` must be ≥ 1.0.93, and the npm CLI first on `PATH` |
    | Certificate error in an agent | Try `--no-intercept`, then send the daemon log to the maintainers |
    | No status line | Install tmux, or use Claude Code's status line / `glass watch` |
    | "the upstream proxy … refused the tunnel to … (HTTP 502)", or `K:NO` in the status line | On the corporate network or VPN the local proxy needs a Kerberos ticket: run `klist`; if none is listed, renew it (`kinit`, or the Kerberos SSO menu). On macOS glass asks the Kerberos SSO extension for a ticket as soon as it sees `K:NO` on CN / VPN, so after an overnight expiry it is usually back within ~15 s; if a login dialog appears, that is the extension asking for your password. On Linux and WSL run `kinit` (WSL has its own ticket cache, apart from Windows'); on Windows the logon renews it. Right after joining or leaving VPN the local proxy can also need a restart |
    | Calls fail on VPN although `P:` and `K:` look fine, or work at home only | The daemon uses the proxy settings of the newest `glass <agent>` shell (`glass report net` shows its egress). For the local proxy on `:3128` it corrects them after each network probe: direct at home when that proxy does not forward, through it on CN / VPN when the shell names none. A different proxy is used as the shell sets it, so start the agent from a shell that has the proxy settings of the network you are on |
    | In WSL: `npm install` fails with `ENOENT … \\wsl.localhost\…`, `glass doctor` says `(win32)` or an old version, or an agent stops with `exec: node: not found` | The shell is running Windows' `npm`, `glass` and agents, which WSL puts on its `PATH`. Install Node inside WSL (e.g. nvm) and open a new shell, so that `which node npm` shows Linux paths; then install glass and the agents inside WSL. To keep Windows programs from shadowing them, set `[interop]` `appendWindowsPath=false` in `/etc/wsl.conf` and run `wsl --shutdown` |
    | In WSL a status-line click opens no browser (glass ≥ 0.1.32 says so on the status line) | glass tries the browser you chose (`glass browser`, else `$BROWSER`), then `wslview` (package `wslu`), then Windows' `cmd.exe`. Run `glass browser edge` (or `chrome`), or set `BROWSER` to your Windows browser's path, e.g. `export BROWSER="/mnt/c/Program Files/Google/Chrome/Application/chrome.exe"`; or `sudo apt install wslu` |
    | `glass doctor` warns that claude's base URL is another local proxy | Start glass from a terminal that tool's launcher did not set up — see *glass next to another local LLM proxy* |
    | `glass pi` stops with `Failed to resolve provider "…" header "…" from environment variable: …` | A provider in `~/.pi/agent/models.json` names a variable in a header (`$CODING_PROJECT_ID`) that this shell does not set, and pi refuses the provider. Let the tool that wrote it rewrite the file (coding: start pi once from coding), or delete that header — see *glass next to another local LLM proxy* |

=== "📚 Deep Dive (full)"

    --8<-- "_tiers/troubleshooting.deep.md"
