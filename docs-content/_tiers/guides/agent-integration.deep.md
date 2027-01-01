**Adding New Coding Agents to the Coding System**

This guide provides step-by-step instructions for integrating new AI coding assistants into the agent-agnostic Coding system.

!!! success "1-File Integration"
    Adding a new agent requires **only a single config file** (`config/agents/<name>.sh`). No changes to shared code needed.

---

## Overview

The Coding system supports multiple AI coding assistants through a config-driven architecture. All agents share common infrastructure:

- **Tmux Session Wrapping** - Unified status bar rendering via `tmux-session-wrapper.sh`
- **Live Session Logging (LSL)** - Automatic transcript monitoring
- **Knowledge Management** - VKB server and semantic analysis
- **Constraint Monitoring** - Real-time code quality enforcement
- **Health Monitoring** - System status and recovery
- **Browser Automation** - Playwright integration
- **Session Continuity** - Cross-session context
- **Pipe-Pane Capture** - Optional I/O capture for non-native agents (prompt detection, hook firing)

---

## Architecture

### Agent-Agnostic Design

One file is sufficient because everything shared lives in layers the agent does not own: an
agent contributes only what is genuinely specific to it — its binary, how its prompts look on
the wire, and any checks it needs before launching.

![Agent-Agnostic Architecture - Components](../images/agent-agnostic-architecture-components.png)

The system follows a layered architecture:

1. **Agent Layer** - Your AI coding assistant (Claude, CoPilot, OpenCode, Pi, etc.)
2. **Tmux Wrapper Layer** - Shared `tmux-session-wrapper.sh` wraps all agents in tmux with unified status bar
3. **Config Layer** - Agent definitions in `config/agents/<name>.sh`
4. **Orchestration Layer** - `launch-agent-common.sh` handles all shared startup (Docker, services, monitoring)
5. **Common Setup Layer** - Shared initialization (LSL, monitoring, gitignore)
6. **Shared Services Layer** - VKB, Semantic Analysis, Constraints, LSL
7. **Adapter Layer** - Abstract interface + agent implementations (loaded dynamically)

### Integration Flow

![Agent Integration Flow](../images/agent-integration-flow.png)

When a new agent is launched:

1. `bin/coding` validates config exists in `config/agents/<name>.sh`
2. Shared orchestrator (`launch-agent-common.sh`) sources the config
3. **Network detection** — VPN/CN status, proxy auto-configuration
4. Services start (Docker compose brings up the `coding-services` container stack)
5. Agent-specific hooks run (`agent_check_requirements`, `agent_pre_launch`)
6. Agent validates API connectivity (`validate_agent_connectivity`)
7. Agent launches wrapped in tmux session with unified status bar

Network detection runs at step 3, **before** your hooks, so by the time they execute the proxy
environment is already correct for the current network.

### Startup Sequence

![Launcher Startup Sequence](../images/launcher-startup-sequence.png)

### Network-Aware Agent Selection

![Network-Aware Agent Selection](../images/network-aware-agent-selection.png)

The agents are configured the same way on every network; only the LLM proxy's egress changes:

| Scenario | Session proxy | Claude Code | OpenCode · pi | Copilot CLI |
|---|---|---|---|---|
| **Inside VPN / CN** | pinned to proxydetox `:3128` | Claude subscription via LLM proxy → `:3128` → corporate proxy | GitHub Copilot via LLM proxy → `:3128` | GitHub Copilot (BYOK) via LLM proxy → `:3128` |
| **Outside VPN** | pinned to `:3128` (goes DIRECT off-CN) | Claude subscription via LLM proxy, direct | GitHub Copilot via LLM proxy, direct | GitHub Copilot via LLM proxy, direct |
| **Inside VPN, `:3128` dead or no Kerberos ticket** | — | fails until the coordinator heals it / the ticket arrives | same | same |

**Key behaviors:**

- **`detect-network.sh`** runs early in the startup pipeline (before agent hooks)
- Every session is pinned to proxydetox `127.0.0.1:3128` (`HTTP(S)_PROXY`, `NO_PROXY` for loopback and corporate hosts), on every network; only if it cannot be brought up is the session left direct
- `configure_proxy_routing` wires each agent into the LLM proxy `:12435`, and stops the launch if the proxy does not answer
- All agents call `validate_agent_connectivity()` to check API reachability before launch (warning only)
- `CODING_FORCE_CN=true/false` overrides the launcher's detection for testing

See [Connectivity & Recovery](../architecture/connectivity.md) for every path and recovery.

### Launcher Service-Startup Flow

![Launcher Docker Flow](../images/launcher-docker-mode-flow.png)

All agents share identical container-startup logic via `launch-agent-common.sh`:

- Container reuse (health check before starting new containers)
- Docker compose service startup
- Docker MCP config generation

---

## Quick Start (1 File)

Create `config/agents/myagent.sh`:

```bash
#!/bin/bash
# Agent definition: My Agent
# Sourced by launch-agent-common.sh

AGENT_NAME="myagent"
AGENT_DISPLAY_NAME="MyAgent"
AGENT_COMMAND="myagent"
AGENT_SESSION_PREFIX="myagent"
AGENT_SESSION_VAR="MYAGENT_SESSION_ID"
AGENT_TRANSCRIPT_FMT="myagent"
AGENT_ENABLE_PIPE_CAPTURE=true
AGENT_PROMPT_REGEX='>\s+([^\n\r]+)[\n\r]'
AGENT_REQUIRES_COMMANDS="myagent"

# Verify agent CLI is available
agent_check_requirements() {
  if ! command -v myagent &>/dev/null; then
    _agent_log "Error: myagent CLI is not installed or not in PATH"
    exit 1
  fi
  _agent_log "myagent CLI detected"
}
```

**That's it.** Now test:

```bash
# Verify config is discovered
coding --agent myagent --dry-run

# Launch (if myagent binary is installed)
coding --agent myagent
```

!!! info "What You Get Automatically"
    - Docker container startup
    - Monitoring verification
    - LSL transcript monitoring
    - Tmux session with status bar
    - Pipe-pane I/O capture (since `AGENT_ENABLE_PIPE_CAPTURE=true`)
    - Session registration and cleanup
    - All shared infrastructure

---

## Agent Config Reference

### Required Variables

| Variable | Description | Example |
|---|---|---|
| `AGENT_NAME` | Internal identifier (used in env vars) | `"myagent"` |
| `AGENT_COMMAND` | Binary/script to exec inside tmux | `"myagent"` or `"$CODING_REPO/bin/my-wrapper"` |

### Optional Variables

| Variable | Default | Description |
|---|---|---|
| `AGENT_DISPLAY_NAME` | `$AGENT_NAME` | Human-readable name for log messages |
| `AGENT_SESSION_PREFIX` | `$AGENT_NAME` | Prefix for session ID (`{prefix}-{PID}-{timestamp}`) |
| `AGENT_SESSION_VAR` | (none) | Env var to export session ID as (e.g. `CLAUDE_SESSION_ID`) |
| `AGENT_TRANSCRIPT_FMT` | `$AGENT_NAME` | Transcript format identifier |
| `AGENT_ENABLE_PIPE_CAPTURE` | `false` | Enable tmux pipe-pane I/O capture |
| `AGENT_PROMPT_REGEX` | (none) | Regex for prompt detection (required if capture enabled) |
| `AGENT_REQUIRES_COMMANDS` | `$AGENT_COMMAND` | Space-separated list of required CLI binaries |

`AGENT_ENABLE_PIPE_CAPTURE` and `AGENT_PROMPT_REGEX` go together. An agent that writes its own
session transcript does not need them; one that only prints to the terminal does, and the regex
is what turns that captured stream back into discrete prompts.

### Hook Functions

Define these functions in your config to customize behavior. All are optional — an agent whose
binary is simply on the PATH needs none of them:

```bash
# Called after services start, before agent launch
# Use to verify agent-specific dependencies
agent_check_requirements() {
  # Return non-zero or exit 1 to block launch
}

# Called just before tmux wrapping
# Use to start agent-specific services, log info
agent_pre_launch() {
  # Start HTTP adapter, set env vars, etc.
}

# Called on EXIT/INT/TERM (before PSM cleanup)
# Use to stop agent-specific background processes
agent_cleanup() {
  # Kill background servers, etc.
}
```

!!! tip "Hook Environment"
    All hooks have access to `_agent_log` for logging, `$CODING_REPO`, `$TARGET_PROJECT_DIR`, `$SESSION_ID`, and all other env vars set by the orchestrator.

---

## Optional Enhancements

### Agent Adapter (for programmatic API access)

If other components need to interact with your agent programmatically, create `lib/agent-api/adapters/myagent-adapter.js`:

```javascript
import { BaseAdapter } from '../base-adapter.js';

class MyAgentAdapter extends BaseAdapter {
  constructor(config = {}) {
    super(config);
    this.capabilities = ['memory', 'browser', 'logging'];
  }

  async initialize() { this.initialized = true; }
  async cleanup() { /* cleanup resources */ }

  // Implement methods from API Contract below
}

export default MyAgentAdapter;
```

The adapter is loaded automatically by convention: `lib/agent-api/adapters/${agentType}-adapter.js`.

### Agent-Specific Launcher (thin wrapper)

If you need to customize the sourcing order or add pre-config logic, create `scripts/launch-myagent.sh`:

```bash
#!/bin/bash
set -e
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CODING_REPO="$(dirname "$SCRIPT_DIR")"
export CODING_REPO
source "$SCRIPT_DIR/agent-common-setup.sh"
source "$SCRIPT_DIR/launch-agent-common.sh"
launch_agent "$CODING_REPO/config/agents/myagent.sh" "$@"
```

If no `launch-myagent.sh` exists, `bin/coding` automatically falls back to `launch-generic.sh`.

---

## API Contract

### AgentAdapter Interface

**All adapters MUST implement these methods:**

#### Lifecycle Methods

```typescript
async initialize(): Promise<void>
async cleanup(): Promise<void>
```

#### Command Execution

```typescript
async executeCommand(command: string, args: string[]): Promise<any>
```

#### Memory Operations

```typescript
async memoryCreate(entities: Entity[]): Promise<CreateResult>
async memoryCreateRelations(relations: Relation[]): Promise<CreateResult>
async memorySearch(query: string): Promise<Entity[]>
async memoryRead(): Promise<GraphData>
async memoryDelete(entityNames: string[]): Promise<DeleteResult>
```

#### Browser Operations

```typescript
async browserNavigate(url: string): Promise<NavigationResult>
async browserAct(action: string, variables: Record<string, any>): Promise<ActionResult>
async browserExtract(): Promise<string>
async browserScreenshot(options?: ScreenshotOptions): Promise<Buffer>
```

#### Logging Operations

```typescript
async logConversation(data: ConversationEntry): Promise<LogResult>
async readConversationHistory(options?: HistoryOptions): Promise<ConversationEntry[]>
```

#### Utility Methods

```typescript
hasCapability(capability: string): boolean
getCapabilities(): string[]
isInitialized(): boolean
```

### Type Definitions

??? note "Full Type Definitions (click to expand)"
    ```typescript
    interface Entity {
      name: string;
      entityType: string;
      observations: string[];
      significance?: number;
      created?: string;
      lastUpdated?: string;
      metadata?: Record<string, any>;
    }

    interface Relation {
      from: string;
      to: string;
      relationType: string;
      created?: string;
      metadata?: Record<string, any>;
    }

    interface GraphData {
      nodes: Entity[];
      edges: Relation[];
      metadata?: { nodeCount: number; edgeCount: number; lastAccessed: string; };
    }

    interface CreateResult { success: boolean; created?: number; updated?: number; errors?: string[]; }
    interface DeleteResult { success: boolean; deleted: number; notFound: number; }
    interface NavigationResult { success: boolean; url?: string; error?: string; }
    interface ActionResult { success: boolean; result?: any; error?: string; }
    interface ConversationEntry { timestamp: string; type: string; content: any; metadata?: Record<string, any>; }
    interface LogResult { success: boolean; logFile?: string; error?: string; }
    interface HistoryOptions { limit?: number; startDate?: Date; endDate?: Date; type?: string; }
    ```

---

## Testing

### Test Checklist

- [ ] **Config**: `config/agents/<name>.sh` exists with required variables
- [ ] **Dry-run**: `coding --agent <name> --dry-run` succeeds
- [ ] **Detection**: Agent detected by `AgentDetector` (check with `coding --help`)
- [ ] **Launch**: Agent starts via `coding --agent <name>`
- [ ] **Tmux**: Agent launches inside tmux session with status bar
- [ ] **LSL**: Transcripts monitored and classified
- [ ] **Monitoring**: StatusLine health monitoring active
- [ ] **Cleanup**: Graceful shutdown works (`agent_cleanup` called)
- [ ] **E2E**: `tests/integration/launcher-e2e.sh` passes

### Validation Commands

```bash
# Dry-run (safe, no actual launch)
coding --agent myagent --dry-run

# Check detection
coding --help

# Launch agent
coding --agent myagent

# Check LSL status
coding --lsl-status

# Run full E2E test suite
./tests/integration/launcher-e2e.sh
```

---

## Examples

### Claude Code (`config/agents/claude.sh`)

- `AGENT_COMMAND="$CODING_REPO/bin/claude-mcp"` — launches via MCP wrapper
- `AGENT_ENABLE_PIPE_CAPTURE=false` — Claude has native transcript support
- `agent_check_requirements()` — checks MCP sync status
- `agent_pre_launch()` — logs container startup info

### GitHub Copilot CLI (`config/agents/copilot.sh`)

- `AGENT_COMMAND="copilot"` — launches copilot CLI directly
- `AGENT_ENABLE_PIPE_CAPTURE=true` — captures I/O via tmux pipe-pane
- `AGENT_PROMPT_REGEX` — detects submitted prompts via `❯` marker
- `agent_pre_launch()` — starts HTTP adapter server
- `agent_cleanup()` — stops HTTP adapter on exit

![GitHub Copilot CLI running in coding](../images/coding-copilot-cli.png)

### OpenCode (`config/agents/opencode.sh`)

- A 40-line config file (about 20 lines without comments), zero shared code changes
- Demonstrates a minimal integration: `AGENT_NAME` + `AGENT_COMMAND` + `agent_check_requirements()`, plus an `agent_pre_launch()` that wires opencode to the LLM proxy and validates connectivity
- **Native LSL support**: The transcript monitor reads directly from OpenCode's SQLite database (`~/.local/share/opencode/opencode.db`) — no pipe-pane capture needed for session logging

![OpenCode running in coding](../images/coding-opencode.png)

### Pi (`config/agents/pi.sh`)

- `AGENT_COMMAND="pi"` — launches standalone pi TUI
- `AGENT_ENABLE_PIPE_CAPTURE=false` — pi writes its own session JSONL, so there is nothing for the terminal-scraping path to add
- `AGENT_INSTALL_COMMAND="npm install -g --ignore-scripts @earendil-works/pi-coding-agent"` — auto-installs on first launch
- `agent_pre_launch()` — handles first-run OAuth setup, network-adaptive model selection, hooks config
- Transcript capture via `PiSessionReader`, reading pi's NATIVE session JSONL from the directory `pi.sh` pins via `PI_CODING_AGENT_SESSION_DIR` (no hooks to install)
- Observational memory via km-core `GraphKMStore` at `.data/knowledge-graph/` (legacy LibSQL/SQLite `.observations/observations.db` archived 2026-06-05 under Phase 44 Plan 18)

![Pi running in coding](../images/coding-pi.png)

---

## Troubleshooting

### Agent Not Detected

1. Does `config/agents/<name>.sh` exist?
2. Is `AGENT_REQUIRES_COMMANDS` set to the correct binary name?
3. Is the binary in PATH? (`which <binary>`)

### Dry-Run Fails

1. Check `config/agents/<name>.sh` defines `AGENT_NAME` and `AGENT_COMMAND`
2. Check for syntax errors: `bash -n config/agents/<name>.sh`

### Services Not Starting

1. Are required ports available (8080, etc.)?
2. Is Docker running?
3. Does `start-services.sh` complete successfully?

### Agent Missing from the Status Line

Once the agent runs, its sessions should appear in the status line and logs should be written
for the project. An agent absent from the status line has no session monitor, which usually
means `AGENT_TRANSCRIPT_FMT` or pipe capture is not configured correctly.

### Pipe-Pane Capture Not Working

1. Is `AGENT_ENABLE_PIPE_CAPTURE=true` set in config?
2. Is `AGENT_PROMPT_REGEX` a valid regex?
3. Check capture file exists: `ls <data home>/var/logs/capture/`
4. Check capture-monitor.js logs

---

## Related Documentation

- [Architecture Overview](../architecture/index.md)
- [Core Systems](../core-systems/index.md)
- [Status Line Guide](status-line.md)
- [Health Dashboard](health-dashboard.md)
