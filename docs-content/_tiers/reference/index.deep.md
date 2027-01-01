Quick reference for commands, ports, paths, environment variables and configuration files.

## The three reference pages

| Section | Description |
|---------|-------------|
| [Commands](commands.md) | Every CLI command with its flags |
| [API](api.md) | MCP tools and REST endpoints |
| [Troubleshooting](troubleshooting.md) | Common issues, indexed by symptom |

## Commands

```bash
coding                   # launch the default agent (Claude Code)
coding copilot           # or opencode / pi / claude (--copilot etc. work too)
coding --project ~/p     # run against another directory
coding-features status   # which features are on, and why any are off
curl -s localhost:3034/health   # the health coordinator

vkb                      # knowledge viewer (127.0.0.1:3032/viewer/coding)
semantic workflow run wave-analysis --team coding    # knowledge extraction pass
semantic workflow status                             # progress of that pass
constraints status       # constraint compliance; `constraints violations` for the history

./scripts/test-coding.sh                 # verify the installation
./scripts/test-coding.sh --interactive   # guided: prompts before each repair
```

## Ports and where they lead

| Port | Service | Notes |
|------|---------|-------|
| 3030 | Constraint dashboard | Rules, violations, compliance |
| 3031 | Constraint API | |
| 3032 | Health dashboard | Health, tokens, measurement, benchmarks; the knowledge viewer under `/viewer/` (what `vkb` opens) |
| 3033 | Health API | Backs the dashboard — **not** workflows |
| 3034 | Health coordinator | Runs on the host |
| 3848 | Semantic Analysis | Workflow execution over HTTP/SSE |
| 3849 | Constraint Monitor SSE | |
| 3851 | Graphify | Code graph over HTTP MCP |
| 6333 | Qdrant | Vector store |
| 6379 | Redis | |
| 12435 | LLM proxy | Every LLM call goes through here |
| 12436 | Observations API | |

The former VKB server on 8080 is retired; the viewer is served by the dashboard on 3032.

## Environment Variables

| Variable | Purpose |
|----------|---------|
| `CODING_REPO` | Path to the coding install (release folder or checkout) |
| `CODING_TOOLS_PATH` | Alias of the above |
| `TRANSCRIPT_SOURCE_PROJECT` | The project a session belongs to (its path) |

## Key Directories

| Path | Holds |
|------|-------|
| `<repo>/.coding/history/` | Session logs, `YYYY/MM/` |
| `<repo>/.coding/kb/` | The repo's learned knowledge (knowledge-graph JSON per project, insights) — shared by git; see [Per-Repo Tenancy](../architecture/tenancy.md) |
| `~/.coding/data/<scope>/var/` | Machine-local runtime: the live knowledge store (Dolt), the token-usage DB, measurements |
| `<data home>/var/state/` | State of the host services: heartbeats, cursors, status-line caches |
| `<data home>/var/cache/` | Code indexes and the embedding model |
| `<data home>/var/logs/` | Per-service logs |

## Configuration Files

| File | Configures |
|------|------------|
| `.env` | API keys and secrets |
| `.env.ports` | Port assignments |
| `config/live-logging-config.json` | Session logging |
| `config/constraints/constraint-monitor.yaml` | Constraint rules |
| `~/.coding/features.yaml` | The installed tier and single features |
| `~/.coding/teams.yaml` | Your teams |

Agent hooks and MCP servers are supplied per launch by `coding`; the agents' global config
files (e.g. `~/.claude/settings.json`) are written only when installed with `--global-agents`.
