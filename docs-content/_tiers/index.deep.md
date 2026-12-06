**A self-learning experience layer for AI coding assistants**

Coding wraps around your AI coding assistant to capture conversations, build knowledge, prevent mistakes, and track progress - creating a continuously improving development environment.

![VKB Knowledge Graph](images/vkb-hero.png)

---

## What is Coding?

Coding is infrastructure that sits around an AI coding assistant rather than inside it. It does four things, and they compound:

- **Capturing everything** - Automatic session logging of all prompts, tool calls, and responses
- **Learning from experience** - Build a knowledge base from your coding history and conversations
- **Preventing mistakes** - Constraint system stops errors before they happen
- **Measuring the work** - What each session and task costs, in tokens and time

![System Architecture](images/coding-system-architecture.png)

---

## Key Features

### Live Session Logging (LSL)

Every conversation is captured automatically into the repo's `.coding/history/`, with intelligent 5-layer classification that routes content between projects. Nothing is asked of you.

![LSL Sample Output](images/lsl-sample-output.png)

- Real-time monitoring with zero data loss
- Automatic redaction of secrets and credentials
- Multi-project support with foreign session tracking
- Configurable time-based slots (hourly files)

[Learn more about LSL](core-systems/lsl.md){ .md-button }

---

### Knowledge Management (UKB/VKB)

A 14-agent AI system extracts insights from your git history and conversation logs, building a searchable knowledge graph.

![VKB Viewer — interactive knowledge graph with 281 entities across Project, Component, SubComponent, and Detail hierarchy](images/viewer.png)

**Update Knowledge Base (UKB)**:
```bash
semantic workflow run wave-analysis --team coding           # production pass
semantic workflow run wave-analysis --team coding --debug   # mock LLM, single-step
semantic workflow status                                    # progress of the current run
```

The pass is asynchronous — the command returns a workflow id and leaves the run going, so
watch it on the dashboard or poll `semantic workflow status` rather than waiting on it.

**View Knowledge Base (VKB)**:
```bash
vkb           # Opens http://127.0.0.1:3032/viewer/coding
```

[Learn more about the Knowledge Bases](knowledge-bases/index.md){ .md-button }

---

### Constraint System

20+ configurable constraints enforce code quality via PreToolUse hooks - a violating call is stopped *before* execution rather than reported afterwards. The constraint dashboard at `localhost:3030` shows what fired and why.

![Constraint Dashboard](images/constraint-dashboard.png)

- Real-time violation detection and blocking
- Web dashboard for monitoring and configuration
- Per-project constraint configuration
- Auto-correction suggestions

[Learn more about Constraints](core-systems/constraints.md){ .md-button }

---

### Health Monitoring

3-layer supervision architecture ensures system reliability with automatic recovery. The result surfaces both on the health dashboard at `localhost:3032` and in the tmux status bar.

![Health Dashboard](images/health-mon.png)

- Process health monitoring with automatic restart
- Service lifecycle management
- Multi-agent workflow visualization
- LLM call tracing (tokens, duration, costs)

[Learn more about Health Monitoring](architecture/health-monitoring.md){ .md-button }

---

### Status Line

Real-time feedback via the unified tmux status bar showing system health, costs, and development state. All coding agents (Claude, Copilot, OpenCode, Pi) are wrapped in tmux sessions with a shared status line rendered by `combined-status-line.js`.

![Coding Environment — Tmux Status Bar](images/status-line.png)

| Indicator | Meaning |
|-----------|---------|
| Health icons | Service status (green/red) |
| Cost display | API usage tracking |
| LSL status | Logging window and routing |

[Learn more about Status Line](guides/status-line.md){ .md-button }

---

### Multi-Agent Support

While Claude Code is the primary and default agent, **coding** is fully agent-agnostic. Any coding assistant can be integrated with a single config file — no changes to shared code needed.

| Agent | Launch | Status |
|-------|--------|--------|
| **Claude Code** (default) | `coding` or `coding claude` | Full MCP integration |
| **GitHub Copilot CLI** | `coding copilot` | Session logging from `events.jsonl` |
| **OpenCode** | `coding opencode` | Session logging from its SQLite store (host + box copy) |
| **Pi** | `coding pi` | Session logging from its session JSONL |

The agent is the first word after `coding`; the flag form (`--claude`, `--copilot`, `--opencode`, `--pi`) works the same. Plain `coding` starts Claude Code — or, if your `agents:` setting leaves Claude out, the first agent it offers.

All agents share the same infrastructure: tmux session wrapping, status line, health monitoring, LSL session logging, knowledge management, and constraint enforcement. Missing agent CLIs are auto-installed on first launch. Adding another agent is a single config file in `config/agents/`.

Always launch through `coding`. A bare `claude` session still works, but it is invisible to token accounting, because the adapters that capture it are installed per launch.

![GitHub Copilot CLI running in coding](images/coding-copilot-cli.png)

![OpenCode running in coding](images/coding-opencode.png)

![Pi running in coding](images/coding-pi.png)

[Agent Integration Guide](guides/agent-integration.md){ .md-button }

---

## Quick Start

```bash
# Install the latest release (installer options pass through: | bash -s -- --features=learning)
curl -fsSL https://github.com/fwornle/coding/releases/latest/download/coding-install.sh | bash

# Reload shell
source ~/.bashrc  # or ~/.zshrc

# Start coding with the features of your tier
coding

# Later: install the newest release (the status line shows [⬆ x.y.z] when one is out)
coding update

# What your tier switched on, and why
coding-features status

# View your knowledge graph (learning tier and up)
vkb
```

Developing `coding` itself? Clone it and run the installer from the checkout:

```bash
git clone --recurse-submodules https://github.com/fwornle/coding ~/Agentic/coding
cd ~/Agentic/coding && ./install.sh
```

![Coding Startup](images/coding-startup-dockerized.png)

[Full Installation Guide](getting-started/index.md){ .md-button .md-button--primary }

---

## Design Principles

| Principle | Description |
|-----------|-------------|
| **Agent-Agnostic** | Designed for any AI assistant — add a new agent with [a single config file](guides/agent-integration.md). Claude, CoPilot, OpenCode, and Pi integrated |
| **Non-Intrusive** | Docker deployment keeps your system clean |
| **Provider Flexible** | Works with Anthropic, OpenAI, Groq, and local LLMs (DMR/llama.cpp) |
| **Multi-Project** | Handle multiple projects with automatic context routing |
| **Multi-Developer** | Session logs tagged per user for collaboration |
| **Self-Healing** | 3-layer supervision with automatic recovery |

---

## Feature Status

| Feature | Status | Description |
|---------|--------|-------------|
| Live Session Logging | :material-check-circle:{ .green } Production | Full session capture with 5-layer classification |
| Knowledge Base (UKB) | :material-check-circle:{ .green } Production | 14-agent knowledge extraction system |
| Knowledge Viewer (VKB) | :material-check-circle:{ .green } Production | Graph visualization and exploration |
| Constraint System | :material-check-circle:{ .green } Production | 20+ constraints with web dashboard |
| Health Monitoring | :material-check-circle:{ .green } Production | 3-layer supervision architecture |
| Status Line | :material-check-circle:{ .green } Production | Real-time terminal feedback |
| Online Learning | :material-progress-clock:{ .yellow } Beta | Continuous learning without manual UKB |

---

## MCP Integrations

Coding provides several MCP (Model Context Protocol) servers:

| Integration | Purpose |
|-------------|---------|
| [Semantic Analysis](integrations/semantic-analysis.md) | 14-agent AI-powered code analysis |
| [Constraint Monitor](integrations/constraint-monitor.md) | Real-time violation detection |
| [Graphify](integrations/graphify.md) | tree-sitter static code graph (file-based, no database) |

---

## Documentation

<div class="grid cards" markdown>

-   :material-rocket-launch:{ .lg .middle } **Getting Started**

    ---

    Installation, configuration, and first steps

    [:octicons-arrow-right-24: Get started](getting-started/index.md)

-   :material-cog:{ .lg .middle } **Core Systems**

    ---

    LSL, UKB/VKB, Constraints, Observational Memory

    [:octicons-arrow-right-24: Explore](core-systems/index.md)

-   :material-puzzle:{ .lg .middle } **Integrations**

    ---

    MCP servers and external tools

    [:octicons-arrow-right-24: View integrations](integrations/index.md)

-   :material-book-open-variant:{ .lg .middle } **Guides**

    ---

    Deep-dive tutorials and workflows

    [:octicons-arrow-right-24: Read guides](guides/index.md)

</div>
