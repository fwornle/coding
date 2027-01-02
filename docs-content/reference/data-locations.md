# Where Your Data Lives

Everything `coding` keeps is in one of three places. Which one tells you whether it is shared,
backed up by git, or safe to lose.

| Place | Holds | Shared? |
|---|---|---|
| `<project>/.coding/` | what was learned in that project | yes, through private git repos, when you choose to |
| `~/.coding/data/<scope>/` | this machine's databases, logs, state and caches | never |
| `config/` in the coding checkout | what ships with coding: ontologies, rules, test definitions | public, with the code |

![Where learned data lives](../images/learned-data-layout.png)

## In each project: `.coding/`

It is a git checkout of its own. Your project ignores it, so nothing here can slip into your
project's commits.

| Folder | Holds |
|---|---|
| `history/YYYY/MM/` | session transcripts |
| `kb/knowledge-graph/` | insights and the knowledge graph; observations and digests, one file per month |
| `kb/insights/` | insight documents and diagrams |
| `kb/usage/` | token usage, one file per person |
| `knowledge/` | replaces `kb/` once the project's knowledge is shared through a repo of its own ([Teams](../guides/teams.md)) |

## On this machine: `~/.coding/data/<scope>/var/`

| Folder | Holds | If you delete it |
|---|---|---|
| `dolt/` | the live knowledge store | rebuilt from the projects' `.coding/` folders; its change history is lost |
| `llm-proxy/` | token usage and routing settings | usage is rebuilt from the hourly exports; settings are lost |
| `measurements/`, `experiments/`, `kgbench/`, `run-snapshots/` | experiments and benchmarks | lost |
| `pi-sessions/` | pi's own transcripts | lost |
| `shared/` | read-only copies of teammates' repos and team repos | fetched again, except what was not uploaded |
| `share-backups/` | the state before you joined or left something | lost |
| `state/` | small state files, and what each launch generates | rebuilt, mostly at the next launch |
| `logs/` | logs, trimmed automatically | nothing |
| `cache/` | code index, embedding model | rebuilt, slowly |

Beside `data/`, `~/.coding/` holds your settings: `features.yaml`, `teams.yaml`, `repos.yaml` and
`scope`, and the guard's keys in `guard/`.

Print the exact folder with `bin/coding-data-home`.

## What to back up

- Each project's `.coding/`: run `coding sync --push`, and git is the backup.
- `~/.coding/data/<scope>/var/` only if you care about experiments and measurements.

## Coming from an older version

Until the end of 2026 much of this was spread over the coding checkout. An update moves it.

| Was | Is |
|---|---|
| `.data/` | `var/` in the data home; shipped files in `config/` |
| `.logs/`, `logs/` | `var/logs/` |
| `.health/`, `.pids/`, `.mcp-sync/` | `var/state/` |
| `.observations/` | the knowledge store; pi's sessions in `var/pi-sessions/` |
| `.specstory/history/` | `.coding/history/` in the project |
| `.coding/runtime/`, `.coding/claude-plugin/`, `.coding/session-state.json` | `var/state/` |

A folder from the first column that is still there can be deleted once nothing writes to it. On a
machine where the old data was quarantined, it holds only read-only markers that reveal a forgotten
user: `node scripts/quarantine.mjs status`.
