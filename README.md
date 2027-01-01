# Coding - AI Development Toolkit

A comprehensive AI-powered development toolkit featuring live session logging, real-time constraint monitoring, semantic knowledge management, and multi-agent analysis — supporting Claude Code, GitHub Copilot CLI, OpenCode, and Pi. **Zero-cost LLM routing** via existing Claude Code and GitHub Copilot subscriptions.

View the published online documentation [here](https://fwornle.github.io/coding/).

---

## 🚀 Quick Start

```bash
# Install the latest release (prompts before any system changes; options such as
# --features=learning pass through to the installer)
curl -fsSL https://github.com/fwornle/coding/releases/latest/download/coding-install.sh | bash

# Keep it current: `coding update` (the status line shows ⬆ when a release is out)
coding update
# What the last releases changed (-n N for more or fewer)
coding release-notes

# Developing coding itself instead: clone it and run the installer from the checkout
#   git clone --recurse-submodules https://github.com/fwornle/coding && cd coding && ./install.sh

# Start Claude Code with the features of your tier
coding

# Or name the agent (bare word or flag: `coding pi` = `coding --pi`)
coding claude
coding copilot
coding opencode
coding pi

# Clean start (kills all orphaned processes, frees ports)
coding --force

# Query local LLM from command line (Docker Model Runner)
llm "Explain this error message"
cat file.js | llm "Review this code"
```

### 🐳 Docker Deployment

Whether Docker is needed depends on your tier. The default `harness` tier (launcher,
status line, health monitoring, LLM proxy) runs entirely on the host and never asks for
Docker. Only `knowledge`, `codegraph` and `constraints` need the `coding-services`
container, so the `learning`, `learning-perf` and `everything` tiers do.

```bash
# Start Claude or CoPilot — when your tier needs it, Docker services start automatically
coding claude
coding copilot
```

**Benefits**: Persistent MCP servers, shared browser automation across sessions, isolated database containers, no duplicate containers when switching agents.

**MCP Configuration**: `claude-mcp-launcher.sh` wires the stdio-proxy → SSE bridge so the agent talks to the containerized MCP servers.

**Unified Agent Launching**: All agents are wrapped in tmux sessions via the shared `scripts/tmux-session-wrapper.sh`, providing a consistent status bar across Claude, CoPilot, OpenCode, and Pi. The shared orchestrator (`scripts/launch-agent-common.sh`) handles service startup, monitoring, session management, and **auto-installation of missing agent CLIs** — adding a new agent requires only a single config file in `config/agents/`. The service orchestrator (`start-services-robust.js`) treats Redis and Qdrant as stack containers and graphify (the file-based code knowledge graph) as a built-in of the coding-services container, so it never spawns duplicates.

![Coding Environment — Tmux Status Bar](docs/images/status-line.png)

**Multi-Agent Support**: While Claude Code is the primary and default agent (`coding`, `coding claude` or `coding --claude`), the system is fully agent-agnostic. Any coding agent can be integrated with a single config file in `config/agents/`. Currently supported:

| Agent | Launch Command | Session source |
|-------|---------------|----------------|
| **Claude Code** (default) | `coding` or `coding claude` | Session transcript (`~/.claude/projects/…/<session>.jsonl`) |
| **GitHub Copilot CLI** | `coding copilot` | Session events (`~/.copilot/session-state/<id>/events.jsonl`) |
| **OpenCode** | `coding opencode` | SQLite store — the host's own, plus the agent box's exported copy |
| **Pi** | `coding pi` | Session JSONL (`<data home>/var/pi-sessions/<project>/`) |

Where they run is the `run:` setting (`coding-features run auto|box|strict-box|host`). The default, `auto`, runs them in the agent box while `constraints` is on and on the host otherwise; `--box` / `--no-box` override it for one launch. See [Session logs from the box](docs-content/core-systems/agent-box.md#session-logs-from-the-box).

The agent is the first word after `coding`; the flag form (`coding --claude`, `--copilot`, `--opencode`, `--pi`) works the same. Plain `coding` always starts Claude Code.

All agents get the same infrastructure: tmux session wrapping, status line, health monitoring, LSL session logging, knowledge management, constraint enforcement, and **shared skills** (see [Skills System](docs/skills-system.md)). Missing agent CLIs are auto-installed on first launch (with user confirmation).

![GitHub Copilot CLI running in coding](docs/images/coding-copilot-cli.png)

![OpenCode running in coding](docs/images/coding-opencode.png)

![Pi running in coding](docs/images/coding-pi.png)

See [Agent Integration Guide](docs/agent-integration-guide.md) for adding new agents.

**Health System**: The health verifier reads cached commit info from `cache-metadata.json` (no `.git` inside the container) and uses supervisorctl for service restarts.

The Docker stack runs 3 containers (coding-services, Qdrant, Redis) with 10 internal services managed by supervisord, using ~1.75 GB memory total. Code-graph analysis is provided by graphify, which runs inside `coding-services` and serves a static, file-based `graph.json` (no separate database container). Several services run on the host rather than in the container, each gated by its feature: the LLM CLI Proxy (port 12435, `llm-proxy`), which bridges to host-local CLI tools like Claude Code and GitHub Copilot; the health coordinator and the dashboard servers (`health`); and the Observations API (`obs-api`, `observations`). Under the `harness` tier these host services are all that runs — the proxy, the coordinator and the dashboard.

![Docker Container Architecture](docs/images/dockerized-system-architecture.png)

See [Architecture Report](docs/architecture-report.md) for full system overview, and the [Docker Deployment Guide](docker/README.md) for container configuration.

### Environment Resilience

The launcher automatically adapts to your network environment:
- **Corporate network detection** — 3-layer detection (environment variable, SSH probe, HTTPS fallback) with 5-second timeouts
- **Proxy auto-configuration** — Detects local proxy services (proxydetox) and configures environment variables automatically
- **Docker auto-start** — Launches Docker Desktop on demand with hung-process recovery and 45-second timeout
- **Tested in all combinations** — CN/public network, with/without proxy, Claude/CoPilot — validated by 17 end-to-end tests

No manual network configuration needed for most environments. See [Getting Started - Network Setup](docs/getting-started.md#network-setup-corporateproxy) for details.

### Installation Safety

The installer follows a **non-intrusive policy** - it will NEVER modify system tools without explicit consent:

- **Confirmation prompts** before installing any system packages (Node.js, Python, jq)
- **Skip options**: `y` (approve), `N` (skip), `skip-all` (skip all system changes)
- **Shell config backup** with timestamped files before any modifications
- **Syntax verification** after shell config changes

![Installation Flow](docs/images/installation-flow.png)

**Next Steps**: [Getting Started Guide](docs/getting-started.md)

---

## Configurations Owned

The `coding` system (this repo) is one of three sibling consumers of the shared [`@fwornle/km-core`](lib/km-core/README.md) core. The four standard configuration slots are owned here as follows:

- **Ontology:** `config/ontologies/coding-ontology.json` — coding-domain class declarations (`Component`, `SubComponent`, `Detail`, `LiveLoggingSystem`-attached SubComponents, etc.). This ontology is also READ by `semantic-analysis` for wave-analysis classification, but it is OWNED here.
- **LLM providers:** `_work/rapid-llm-proxy/bin/start-llm-proxy.sh` (host-side launchd-managed proxy on port 12435 routing through Claude Code, GitHub Copilot, Groq, Anthropic, OpenAI, Gemini, GitHub Models, DMR, Ollama) + `scripts/configure-wave-analysis-routing.sh` (per-process `processOverrides` — routes `wave-analysis-*` through `copilot`, keeps `health-coordinator` / `observation-writer` on `claude-code`).
- **Ingest adapters:** `src/live-logging/` — `ObservationWriter`, ETM (spawned per project by the health coordinator), the in-process `LslObservationResolver` (30-min sweep inside obs-api), `sub-agent-live-{claude,copilot,opencode}`. All host-side observation writers ingest into the obs-api at `http://localhost:12436` (km-core REST router).
- **Domain dedup:** `src/live-logging/ObservationWriter.js` — Jaccard text similarity at 0.45, containment threshold 0.7, 4-keyword floor (per the dedup rules in `MEMORY.md > ObservationWriter`).
- **Redaction:** `config/redaction/redaction-patterns.json` — PII redaction patterns applied at ingest before any observation is persisted (the 98.3% security-effectiveness surface).

The `coding` system does NOT own per-agent prompts (that's `semantic-analysis`'s `config/agents/*.json`) and does NOT own RaaS / KPI-FW / business lower ontologies (those are owned by [`operational-knowledge-management`](https://bmw.ghe.com/adpnext-apps/operational-knowledge-management)).

## Architecture

![Coding system architecture](docs/images/coding-system-architecture.png)

The `coding` host runtime is anchored on a set of launchd-managed daemons (`com.coding.obs-api`, `com.coding.health-coordinator`, `com.coding.llm-cli-proxy`, `com.coding.sub-agent-live-{claude,copilot,opencode}`, `com.coding.sub-agent-sweep`) plus a three-container Docker stack (`coding-services`, Qdrant, Redis) supervised by supervisord — code-graph analysis is served by graphify, a file-based `graph.json` inside `coding-services`. Live conversations land in `.coding/history/` and flow through the ETM + sub-agent-live writers into `ObservationWriter`, which dedups locally and POSTs to the obs-api at `localhost:12436`. The wave-analysis workflow runs in `semantic-analysis` over SSE on port `3848` and writes the materialized knowledge graph back through the same km-core REST contract. Persistence is Graphology in memory over a Dolt database (`knowledge`, served by `dolt sql-server` on port 3850) with debounced per-domain JSON exports in the repo's `.coding/kb/`. The unified viewer serves the graph at `http://localhost:3032/viewer/coding` against the same REST endpoints.

## Where to Edit

| To add… | Edit… | Verify |
|---------|-------|--------|
| A new ontology class (or class property) | `config/ontologies/coding-ontology.json` (`classes` block) | `curl http://localhost:12436/api/v1/ontology/classes \| jq '.data \| keys'` |
| A new LLM provider | `_work/rapid-llm-proxy/bin/start-llm-proxy.sh` (env exports for the provider's API key + provider list) + restart the host daemon | `launchctl kickstart -k gui/$(id -u)/com.coding.llm-cli-proxy && launchctl list \| grep com.coding.llm-cli-proxy` |
| A per-process LLM routing override | `scripts/configure-wave-analysis-routing.sh` (or call `POST /api/process-overrides` directly) | `bash scripts/configure-wave-analysis-routing.sh --show` |
| A new ingest source (writer) | New writer under `src/live-logging/<Writer>.js` + test in `tests/live-logging/*.test.js` | `npm test -- tests/live-logging` |
| A domain dedup rule change | `src/live-logging/ObservationWriter.js` (Jaccard / containment / keyword constants) | `npm test -- tests/live-logging/observation-writer.test.js` |
| A new redaction pattern | `config/redaction/redaction-patterns.json` | `npm test -- tests/live-logging/redaction` |

Every row gives a path AND a verification command — this table is the SC-1 (5-minute-discoverability) enforcement surface for the coding system.

## Related Systems

- [KM-Core](lib/km-core/README.md) — shared `Entity` / `Relation` / `Layer` / `ProvenanceStamp` types, `GraphKMStore`, ontology registry, ingest pipeline, REST router (`/api/v1/`), git-tag snapshot manager. The `coding` system consumes km-core as the canonical persistence + REST contract.
- [semantic-analysis](integrations/semantic-analysis/README.md) — sister consumer; drives the 14-agent wave-analysis workflow on SSE port `3848`, writing into the same km-core core. Submodule under `integrations/`.
- [operational-knowledge-management](https://bmw.ghe.com/adpnext-apps/operational-knowledge-management) — sister consumer (external BMW GHE repo, "OKM" for short); owns RaaS / KPI-FW / business lower ontologies and the operational-incident ingest adapters. Consumes the same km-core core for storage + REST.

## Tests / Verify

```bash
npm test
curl 'http://localhost:12436/api/v1/entities' | jq '.data | length'
```

For a guided contributor onboarding walkthrough — clone → run KM-Core tests → register a new SubComponent → ingest a sample entity → verify in the unified viewer → cleanup — see [`lib/km-core/docs/ONBOARDING.md`](lib/km-core/docs/ONBOARDING.md).

---

## 🎯 What It Provides

### Core Capabilities

- **🏥 Health System** - Real-time monitoring, auto-healing, and status line indicators
- **📋 Live Session Logging** - Real-time conversation classification and routing
- **🔒 Constraint Monitoring** - PreToolUse hook enforcement for code quality
- **🧠 Knowledge Management** - Capture, visualize, and share development insights
- **👁️ Observational Memory** - Per-exchange LLM observations from live sessions, browsable dashboard
- **🤖 Multi-Agent Analysis** - 11 specialized AI agents for comprehensive code analysis

### LLM Providers (Zero-Cost Routing)

The unified LLM layer (`lib/llm/`) intelligently routes requests to maximize cost savings:

- **Subscription-First**: Claude Code → GitHub Copilot → Groq → Anthropic → OpenAI
- **10 Providers**: 2 subscription (CLI), 5 cloud API, 2 local, 1 mock
- **Automatic Fallback**: Quota exhausted? Seamlessly fall back to paid APIs
- **Quota Tracking**: Persistent usage tracking with exponential backoff
- **Cost Savings**: ~$50-100/month for active development (all UKB/LSL analysis is $0)

**Provider Status**:
- ✅ Claude Code (sonnet/opus) - **Zero cost** via subscription
- ✅ GitHub Copilot (gpt-4o-mini/gpt-4o) - **Zero cost** via subscription
- ✅ Groq (llama-3.1/3.3) - Fast, low-cost API fallback
- ✅ Anthropic, OpenAI, Gemini, GitHub Models - Cloud API fallback
- ✅ DMR, Ollama - Local fallback (no API costs)

See [LLM Architecture](docs-content/architecture/llm-architecture.md) for details.

### Integration Support

- **Claude Code** - Full MCP server integration (default agent)
- **GitHub Copilot CLI** - Session logging from its `events.jsonl`
- **OpenCode** - Session logging from its SQLite store
- **Pi** - Session logging from its session JSONL
- **Agent Abstraction API** - Unified adapter system for any coding agent
- **Docker Support** - Containerized deployment with HTTP/SSE transport for MCP servers

### Agent Abstraction Architecture

The system uses a unified Agent Abstraction API (`lib/agent-api/`) that enables consistent features across different coding agents:

- **BaseAdapter** - Common interface for all agent adapters
- **StatuslineProvider** - Unified status display (rendered via tmux status bar)
- **HooksManager** - Bridge between native hook systems and unified hooks
- **TranscriptAdapter** - Unified session log format (LSL)

![Agent Abstraction Architecture](docs/images/agent-abstraction-architecture.png)

See [Agent Abstraction API](docs/architecture/agent-abstraction-api.md) for details.

---

## 📚 Documentation

### Core Systems

#### [🏥 Health System](docs/health-system/)
Automatic health monitoring and self-healing with real-time dashboard
- Pre-prompt health verification with 3-layer resilience
- Auto-healing failed services (Docker-aware)
- Dashboard at `http://localhost:3032`
- Service supervision hierarchy ensures services stay running
- **[📊 Status Line System](docs/health-system/status-line.md)** - Real-time indicators via unified tmux status bar (all agents)

![Health Supervision Hierarchy](docs/images/supervisor-restart-hierarchy.png)

#### [📋 Live Session Logging (LSL)](docs/lsl/)
Real-time conversation classification and routing with security redaction
- 5-layer classification system
- Multi-project support with foreign session tracking
- 98.3% security effectiveness
- Zero data loss architecture

#### [📈 Trajectories](docs/trajectories/)
Real-time development state tracking and comprehensive project analysis
- AI-powered activity classification (exploring, implementing, verifying, etc.)
- Status line integration
- Automated project capability documentation

#### [🔒 Constraints](docs/constraints/)
Real-time code quality enforcement through PreToolUse hooks
- 18 active constraints (security, architecture, code quality, PlantUML, documentation)
- Severity-based enforcement (CRITICAL/ERROR blocks, WARNING/INFO allows)
- Dashboard monitoring at `http://localhost:3030`
- Compliance scoring (0-10 scale)

#### [🧠 Knowledge Management](docs/knowledge-management/)
**Two Complementary Approaches** for knowledge capture and retrieval:
- **On demand (UKB)**: `semantic workflow run wave-analysis --team coding` studies the whole repo in four waves
- **Online (Continuous Learning)**: Real-time session learning with semantic search
- **Visualization (VKB)**: Web-based graph visualization — `vkb` opens it (served by the coding-services container at `http://127.0.0.1:3032/viewer/coding`)
- **Ontology Classification**: 4-layer classification pipeline

#### [👁️ Observational Memory](docs/observations/)
Real-time per-exchange observations from live coding sessions, inspired by the observational memory concepts in the Mastra codebase:
- **Structured LLM summaries**: Each exchange summarized into Intent/Approach/Artifacts/Result via subscription providers
- **Multi-agent capture**: All four agents (Claude, Copilot, OpenCode, Pi) generate observations
- **Dashboard**: Browsable at `http://localhost:3032/observations` with filters, search, compact view
- **Auto-fallback**: LLM proxy automatically tries the next provider on failure (health tracking with cooldowns)
- **Transcript converters**: Batch-convert historical Claude JSONL, Copilot events, and .specstory files
- **Zero-cost summarization**: Routes through subscription providers (Claude Max, Copilot Enterprise)

![Observation Viewer -- browsable dashboard with agent/project filters](docs/images/observation-viewer.png)

![Observation Viewer -- expanded observation with structured summary](docs/images/observation-viewer-item.png)

![Pi in VS Code](docs/images/coding-pi-vscode.png)

### Integration Components

- **[System Health Dashboard](integrations/system-health-dashboard/)** - Real-time health visualization
- **[Constraint Monitor](integrations/constraint-monitor/)** - PreToolUse hook enforcement
- **[Semantic Analysis](integrations/mcp-semantic-analysis/)** - 11-agent AI analysis system
- **[Unified Viewer](integrations/unified-viewer/)** - Knowledge graph visualization, opened by `vkb`
- **[All Integrations](integrations/)** - Complete integration list

### Skills & Commands

#### [Skills System](docs/skills-system.md)
Reusable workflow instructions shared across all agents — drop a `.md` into `.claude/commands/` and it propagates to Claude, Copilot, and OpenCode automatically.

![Skills System](docs/images/skills-system.png)

### Getting Started

- **[Installation & Setup](docs/getting-started.md)** - Complete installation guide
- **[Provider Configuration](docs/provider-configuration.md)** - LLM provider setup
- **[Troubleshooting](docs/troubleshooting.md)** - Common issues and solutions

---

## 🔧 Core Features

### Live Session Logging (LSL)

Real-time conversation classification and routing with enterprise-grade security:

- **3-Layer Classification**: Path analysis → Keyword matching → Semantic analysis
- **98.3% Security Effectiveness**: Enhanced redaction with bypass protection
- **Multi-User Support**: Secure user isolation with SHA-256 hash generation
- **Zero Data Loss**: Every exchange properly classified and preserved
- **200x Performance**: Optimized bulk processing with sub-millisecond tracking

**Status**: ✅ Production Ready

### Constraint Monitoring

PreToolUse hook integration for real-time code quality enforcement:

- **18 Active Constraints**: Security, architecture, code quality, PlantUML, documentation
- **Severity-Based**: CRITICAL/ERROR blocks, WARNING/INFO allows with feedback
- **Dashboard Monitoring**: Live violation feed (port 3030)
- **REST API**: Programmatic access (port 3031)
- **Testing Framework**: Automated and interactive constraint testing

**Status**: ✅ Production Ready

### Knowledge Management

Capture, organize, and visualize development insights with git-based team collaboration:

- **UKB (Update Knowledge Base)**: `semantic workflow run wave-analysis --team coding`, or say "ukb" in an agent chat
- **VKB (Visualize Knowledge Base)**: Web-based graph visualization, opened by `vkb`
- **Graph Database**: Agent-agnostic persistent storage (Graphology + Level)
- **Git-Tracked JSON**: Team collaboration via pretty JSON exports
- **Auto-Sync**: Import on startup, export on changes (5s debounce)
- **Team Isolation**: Multi-team support with conflict resolution
- **Domain-Specific**: Automatic domain knowledge bases per team

**Status**: ✅ Production Ready

### Multi-Agent Semantic Analysis

11 specialized agents for comprehensive code analysis:

1. **WaveController** - Workflow orchestration
2. **GitHistoryAgent** - Git commits and architectural decisions
3. **VibeHistoryAgent** - Conversation file processing
4. **SemanticAnalysisAgent** - Deep code analysis (uses LLM)
5. **WebSearchAgent** - External pattern research
6. **InsightGenerationAgent** - Insight generation with PlantUML (uses LLM)
7. **ObservationGenerationAgent** - Structured UKB-compatible observations
8. **QualityAssuranceAgent** - Output validation with auto-correction (uses LLM)
9. **ContentValidationAgent** - Stale entity detection and knowledge refresh
10. **PersistenceAgent** - Knowledge base persistence
11. **DeduplicationAgent** - Semantic duplicate detection

**Debug Mode**: Full debugging support with single-step execution, substep inspection, and mock LLM mode for cost-free testing. See [UKB Workflow System](docs/health-system/ukb-workflow-system.md).

**Status**: ✅ Production Ready

---

## ⚡ Usage Examples

### Knowledge Management

```bash
# Update the knowledge base (runs in the background)
semantic workflow run wave-analysis --team coding

# Open the knowledge graph: http://127.0.0.1:3032/viewer/coding
vkb
```

### Constraint Monitoring

```bash
# Start dashboard (automatic with install)
cd integrations/constraint-monitor
npm run dashboard  # http://localhost:3030

# API access
curl http://localhost:3031/api/status
curl http://localhost:3031/api/violations
```

### Live Session Logging

```bash
# Automatic during Claude Code sessions
# Session files in .coding/history/

# Status line shows:
📋🟠2130-2230(3min) →coding
# 📋 = logging, 🟠 = window closing, →coding = activity detected
```

### Semantic Analysis Workflows

**Claude Code:**
```
# Repository analysis workflow
start_workflow {
  "workflowType": "repository-analysis",
  "parameters": {
    "repository": ".",
    "depth": 25,
    "significanceThreshold": 6
  }
}
```

---

## 🛠️ Configuration

### Choosing what runs

`coding` is composable. Twelve features can be switched on and off independently —
and the parts you switch off do not install, do not start, do not appear in the
dashboard and do not appear in the status line.

| feature | what it is |
|---------|------------|
| `lsl` | verbatim session logging (`.coding/history/`, `.jsonl`) |
| `lsl-redirect` | file toolchain turns from other projects into the tools repo (developer only) |
| `observations` | the observation → digest → insight pipeline |
| `knowledge` | semantic analysis, UKB workflows, knowledge graph, VKB |
| `codegraph` | the graphify code knowledge graph |
| `constraints` | guardrail rules checked before every tool call |
| `llm-proxy` | provider routing, fallback and token accounting |
| `performance` | measurement, experiments, benchmarks |
| `teams` | share learning with a team: Teams tab, teammates' repos, team-wide injection |
| `cluster` | the on-prem GPU cluster tab (nodes, models, jobs, routing) |
| `health` | health coordinator and the monitoring dashboard |
| `statusline` | the tmux / agent status line |

`llm-proxy` carries one sub-switch, **job-class labelling** (label each turn with its
job class), which is stored on the proxy rather than in `features.yaml`. Two settings
sit beside the features: `run:` — where agents run (`auto`, `box`, `strict-box`,
`host`; `auto` = the agent box while `constraints` is on, else the host) — and
`agents:`, which agents `coding` offers.

```bash
coding-features status                 # what is on, and why
coding-features profile harness        # launcher, health, LLM proxy — no Docker needed
coding-features set constraints off    # turn one thing off
coding-features explain knowledge      # why is this off?
coding-features run                    # where agents run (auto | box | strict-box | host)
coding-features agents set claude,pi   # offer only these agents
```

Or use the dashboard: **http://localhost:3032 → Features**.

The installer offers four tiers, each including the one before:
`harness` (launcher, status line, health, LLM proxy — no Docker; the default),
`learning` (+ session logging, online + UKB learning, viewer, team sharing),
`learning-perf` (+ performance measurement) and `everything` (+ constraints,
code graph, cluster tab). Pick
one at install time with `./install.sh --features=learning` (or, with the
one-liner, `curl -fsSL https://github.com/fwornle/coding/releases/latest/download/coding-install.sh | bash -s -- --features=learning`), or change your
mind later — a feature enabled after install is set up by
`coding-features repair`. `full` (everything + `lsl-redirect`) is the
developer profile and is never offered.

With no configuration at all the resolved set is everything (`full`); the
installer always writes the tier you chose, so that only applies to a checkout
that was never installed.

Configuration is layered, last wins:

1. built-in defaults (all on)
2. `config/features.yaml` — committed, a team or project default
3. `~/.coding/features.yaml` — this machine (what the dashboard writes)
4. `CODING_FEATURE_<ID>=on|off` — environment, for CI

See [Feature Modularity](docs/architecture/features.md) for the full map of
which feature owns which daemon, container program, port, hook, tab and badge.

### Quick Configuration

```bash
# Set API keys
export ANTHROPIC_API_KEY="your-key-here"
export OPENAI_API_KEY="optional-fallback"

# Configure preferred agent
export CODING_AGENT="claude"  # or "copilot"
```

### Detailed Configuration

See [Getting Started](docs/getting-started.md) for:
- API key setup
- MCP configuration
- Network setup (proxies/firewalls)
- Verification steps

---

## 📊 System Status

### Quick Health Check

```bash
# Test all components (check-only mode - safe, no modifications)
./scripts/test-coding.sh

# Interactive mode - prompts before each repair
./scripts/test-coding.sh --interactive

# Auto-repair mode - fixes coding-internal issues only
./scripts/test-coding.sh --auto-repair

# Check MCP servers
cd integrations/semantic-analysis && npm test

# Check constraint monitor
cd integrations/constraint-monitor && npm test
```

**Note**: The test script defaults to `--check-only` mode and will NEVER auto-install system packages.

### Current Status

✅ **Health System** - 4-layer monitoring with auto-healing
✅ **Live Session Logging** - Real-time classification with 98.3% security
✅ **Constraint Monitoring** - 18 active constraints with PreToolUse hooks
✅ **Knowledge Management** - UKB/VKB with MCP integration
✅ **Multi-Agent Analysis** - 11 agents with workflow orchestration
✅ **Observational Memory** - Per-exchange LLM observations with dashboard
✅ **Status Line System** - Real-time indicators via unified tmux status bar
✅ **Cross-Platform** - macOS, Linux, Windows support

---

## 🤝 Contributing

This is a personal development toolkit. For issues or suggestions:

1. Check [Troubleshooting](docs/troubleshooting.md)
2. Review [Architecture Documentation](docs/architecture/README.md)
3. Create an issue with detailed information

---

## 📄 License

This project is licensed under the MIT License - see the [LICENSE](LICENSE) file for details.

Copyright © 2025 Frank Wornle

---

## 🔗 Quick Links

- **Documentation Hub**: [docs/README.md](docs/README.md)
- **Installation Guide**: [docs/getting-started.md](docs/getting-started.md)
- **LLM Providers & Local Models**: [docs/provider-configuration.md](docs/provider-configuration.md)
- **Agent Abstraction API**: [docs/architecture/agent-abstraction-api.md](docs/architecture/agent-abstraction-api.md)
- **Observational Memory**: [docs-content/core-systems/observational-memory.md](docs-content/core-systems/observational-memory.md)
- **Skills System**: [docs/skills-system.md](docs/skills-system.md)
- **Adding Agents**: [docs/agent-integration-guide.md](docs/agent-integration-guide.md)
- **Docker Architecture**: [docs/architecture-report.md](docs/architecture-report.md)
- **Docker Deployment**: [docker/README.md](docker/README.md)
- **System Overview**: [docs/system-overview.md](docs/system-overview.md)
- **Core Systems**: [docs/core-systems/](docs/core-systems/)
- **Integrations**: [docs/integrations/](docs/integrations/)
- **Knowledge Management**: [docs/knowledge-management/](docs/knowledge-management/)
