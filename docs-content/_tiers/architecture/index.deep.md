System design principles and patterns for the coding infrastructure.

![Complete System Overview](../images/complete-system-overview.png)

## Key Principles

### 1. Agent-Agnostic Design

!!! success "Multi-Agent Support"
    **Claude Code**, **GitHub Copilot CLI**, **OpenCode** and **Pi** all run on identical infrastructure (containerized services + stdio proxies on the host) and a unified launcher. Adding new agents follows a documented adapter pattern.

The architecture supports multiple AI coding assistants through a unified adapter pattern. That is enforced structurally rather than by convention: the shared behaviour lives in layers none of the agents own.

![Agent-Agnostic Architecture](../images/agent-agnostic-architecture-components.png)

![Agent-Agnostic Architecture Sequence](../images/agent-agnostic-architecture-sequence.png)

**Layers**:

1. **Agent Layer** - AI assistants (Claude Code, GitHub Copilot CLI, OpenCode, Pi, future agents)
2. **Tmux Wrapper Layer** - Unified session wrapping via `tmux-session-wrapper.sh` — status bar, nesting guard, env propagation, optional pipe-pane I/O capture
3. **Config Layer** - Agent definitions in `config/agents/<name>.sh` (a few dozen lines for most; pi's, with its first-run setup, is the longest)
4. **Orchestration Layer** - `launch-agent-common.sh` handles all shared startup (Docker detection, service startup, monitoring, session management)
5. **Common Setup Layer** - Shared initialization (`agent-common-setup.sh`)
6. **Shared Services** - VKB, Semantic Analysis, Constraint Monitor, LSL
7. **Adapter Layer** - Abstract interface + agent implementations (dynamic import by convention)

### 2. Knowledge Persistence

Multi-tier storage, each tier chosen for a different failure mode — in memory to be fast enough
to query mid-session, LevelDB to survive restarts, and JSON exports committed to git so that
knowledge changes show up in diffs and can be reverted like anything else:

**Runtime (Fast)**:

- MCP Memory (Claude)
- Graphology Graph (in-memory)

**Persistence (Reliable)**:

- LevelDB (persistent graph storage)
- JSON exports (git-tracked)
- `.coding/history/` (session logs)

### 3. Real-Time Quality Enforcement

PreToolUse hooks intercept tool calls BEFORE execution:

```mermaid
flowchart LR
    A[Agent Tool Call] --> B[PreToolUse Hook]
    B --> C[Constraint Monitor]
    C -->|Violation| D[BLOCK + message]
    C -->|Clean| E[ALLOW]
    E --> F[Tool Execution]
```

### 4. 4-Layer Monitoring

Progressive escalation for reliability:

| Layer | Component | Function |
|-------|-----------|----------|
| 4 | Service Health | UKB, VKB, Semantic Analysis |
| 3 | System Verifier | LSL, Constraints |
| 2 | System Coordinator | Overall health, metrics |
| 1 | System Watchdog | Critical failures, alerts |

Each layer assumes the one below it may be wrong, which is why a wedged process that still
answers `ps` is caught — the layer above notices it has stopped producing work.

## Deployment

MCP servers run as HTTP/SSE services in Docker containers; the host-side Claude/Copilot CLI talks to them via lightweight stdio proxies. Docker Desktop must be installed and running. The stack is launched automatically by `coding --claude`. See the [Docker Deployment Guide](https://github.com/fwornle/coding/blob/main/docker/README.md) for container details.

## Development Patterns

### Constraint-Based Development

Define constraints before implementation:

```yaml
constraints:
  - id: no-parallel-versions
    pattern: /(v\d+|enhanced|improved|new|fixed)_/
    severity: CRITICAL
    message: Never create parallel versions - edit originals
```

Constraints are declarative — an id, a pattern, a severity and the message shown when they
fire. A blocked call is not overridden by rewording around the rule or by a keyword in the
prompt: a legitimate exception or a false positive goes to the user through the approval link
in the block message, approved with a factor (Touch ID, phone, security key or password) in the
host guard. That keeps the escape hatch explicit and auditable.

### Agent Detection

```javascript
const detector = new AgentDetector();
const available = await detector.detectAll();
// { claude: true, copilot: true }

const best = await detector.getBest();
// 'claude'
```

### Knowledge Capture

```bash
# Auto-analysis from git commits and session logs
semantic workflow run wave-analysis --team coding

# Progress of the run it started
semantic workflow status

# Visualization
vkb
```

## Adding New Agents

Adding a new agent requires **only a single config file** — zero changes to shared code.

![Agent Integration Flow](../images/agent-integration-flow.png)

Create `config/agents/<name>.sh` defining `AGENT_NAME`, `AGENT_COMMAND`, and optional hook functions. Agent detection, launcher routing, and tmux wrapping all happen automatically.

**Proof:** The OpenCode agent (`config/agents/opencode.sh`) is about 20 lines of shell, plus comments, providing full integration.

See the [Agent Integration Guide](../guides/agent-integration.md) for the complete walkthrough, config reference, and API contract.

## Related Documentation

- [Health Monitoring](health-monitoring.md) - 4-layer architecture details
- [Data Flow](data-flow.md) - System data flow diagrams
- [Integrations](../integrations/index.md) - MCP server architectures
