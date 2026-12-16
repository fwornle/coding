# Commands & Configuration

Every command, environment variable and setting.

=== "⚡ Quick (~3 min)"

    ## Commands

    | Command | |
    |---|---|
    | `glass claude\|copilot\|opencode\|pi [args…]` | run the agent, measured |
    | `glass-exec [args…]` | for launchers such as Gas City: the agent from `GLASS_AGENT` / `GC_PROVIDER`, measured, in glass's place ([Gas City](gas-city.md)) |
    | `glass ui` | open the dashboards |
    | `glass status` | daemon, live sessions, latest calls |
    | `glass doctor` | check the setup |
    | `glass watch` | live status line for the newest session |
    | `glass job-classes [on\|off\|measure\|join <url>\|pull\|leave]` | [job classes](job-classes.md), opt-in; no argument shows labeller, second pass and student |
    | `glass job-classes publish [--no-push]` | share your gate counts with the team's repo (never a prompt) |
    | `glass ab run\|list\|report` | [A/B experiments](comparing-runs.md): one agent, several models; `--before-trial "<cmd>"` prepares each trial |
    | `glass align <command>` | [source alignment](align.md): `doctor`, `snapshot`, `check`, `report`, `submit`, `ui`, `apply`, `stats`, `config` — the same CLI as the standalone `align` |
    | `glass stop` | stop the daemon |
    | `glass update [--check]` | install the latest release |
    | `glass release-notes [-n N]` | what the last N releases changed (default 5) |
    | `glass uninstall [--yes]` | stop the daemon, delete `~/.glass` |

    Per run: `--no-tmux`, `--no-intercept`. Data: `GLASS_HOME`. Port: `GLASS_PORT`.

=== "📚 Deep Dive (full)"

    --8<-- "_tiers/reference.deep.md"
