The coding infrastructure consists of eight interconnected systems that work together to create a self-improving development experience.

![Complete System Overview](../images/complete-system-overview.png)

---

## System Overview

<div class="grid cards" markdown>

-   :material-file-document-multiple:{ .lg .middle } **Live Session Logging (LSL)**

    ---

    Captures every conversation into `.coding/history/` without being asked. A 5-layer classifier decides which project each piece of content belongs to, so work that spans repositories is filed where it will be found again.

    ![LSL Architecture](../images/lsl-architecture.png)

    - Real-time monitoring with zero data loss
    - Automatic secret redaction before anything is written
    - Multi-project content routing

    [:octicons-arrow-right-24: Learn more](lsl.md)

-   :material-brain:{ .lg .middle } **Knowledge Management (UKB/VKB)**

    ---

    14-agent AI system extracts insights from git history and conversation logs, building a searchable knowledge graph. Persistence is delegated to **@fwornle/km-core**, the shared kernel that backs all three knowledge systems.

    ![UKB Workflow](../images/ukb-workflow-multi-agent-topology.png)

    - Incremental and full analysis modes
    - Graph + vector database storage
    - Interactive web visualization

    [:octicons-arrow-right-24: Learn more](../knowledge-bases/index.md)

-   :material-eye:{ .lg .middle } **Observational Memory (online learning)**

    ---

    Real-time observation capture across all four agents (Claude, Copilot, OpenCode, Pi), consolidated daily into thematic digests and weekly into persistent project insights. Patterns that recur across sessions are fed back into the knowledge base, so repeated friction becomes something the system knows rather than something you re-discover.

    - Three-tier memory hierarchy
    - km-core graph store (the legacy SQLite store was archived in June 2026)
    - Truthfulness verification and coverage tracking

    **Port**: 12436 (observations API, serves km-core at `/api/v1/`)

    [:octicons-arrow-right-24: Learn more](observational-memory.md)

-   :material-database-search:{ .lg .middle } **OKB (Operational Knowledge Base)**

    ---

    Cross-repo knowledge base of root-cause analyses, runbooks, and operational documents. Lives in `_work/rapid-automations/integrations/operational-knowledge-management/`; consumes the same **@fwornle/km-core** library used by the UKB and the online-learning pipeline.

    - LLM-driven ingestion + governance
    - Four-tier ontology (upper + RaaS + KPI-FW + business)
    - VOKB graph viewer (open it with `vkb okb`)

    **Ports**: 8090 (OKB API), 3002 (VOKB viewer)

    [:octicons-arrow-right-24: OKB docs (in rapid-automations)](https://bmw.ghe.com/adpnext-apps/rapid-automations/tree/main/integrations/operational-knowledge-management/docs)

-   :material-shield-check:{ .lg .middle } **Constraint System**

    ---

    20+ configurable constraints enforce code quality via PreToolUse hooks: they see a tool call *before* it runs and can block it. That timing is the whole design — a rule that reports afterwards documents damage instead of preventing it.

    ![Constraint Dashboard](../images/constraint-dashboard.png)

    - Real-time violation detection
    - Web dashboard monitoring
    - Auto-correction suggestions

    [:octicons-arrow-right-24: Learn more](constraints.md)

-   :material-package-variant-closed:{ .lg .middle } **Agent Box**

    ---

    Runs the agent (claude, copilot, opencode, pi) in a container under a guard it cannot edit. The agent cannot approve its own rule bypasses; you approve an override with a factor (fingerprint, face, phone, security key or password) in a host browser page.

    - `coding box`, `coding guard`
    - `coding --no-box` to run on the host

    [:octicons-arrow-right-24: Learn more](agent-box.md)

-   :material-heart-pulse:{ .lg .middle } **Health Monitoring**

    ---

    4-layer watchdog architecture ensures system reliability with automatic recovery.

    ![Health Monitor](../images/health-monitoring-overview.png)

    - Process health monitoring
    - Automatic restart on failure
    - Multi-agent workflow visualization

    [:octicons-arrow-right-24: Learn more](../architecture/health-monitoring.md)

-   :material-information-outline:{ .lg .middle } **Status Line**

    ---

    Real-time feedback in your terminal showing system health, API costs, and development state.

    ![Status Line](../images/status-line-display.png)

    - Service health indicators
    - Cost tracking display
    - LSL status

    [:octicons-arrow-right-24: Learn more](../guides/status-line.md)

</div>

---

## How They Work Together

```mermaid
flowchart TB
    subgraph Input["Claude Session"]
        A[User Prompt]
        B[Tool Calls]
        C[Responses]
    end

    subgraph LSL["Live Session Logging"]
        D[Monitor] --> E[5-Layer Classifier]
        E --> F[Redactor]
        F --> G{Route}
        G -->|Local| H[Project History]
        G -->|Coding| I[Coding History]
    end

    subgraph KB["Knowledge Management"]
        J[UKB Workflow] --> K[14 Agents]
        K --> L[Graph DB]
        K --> M[Vector DB]
        L --> N[VKB Viewer]
    end

    subgraph Constraints["Constraint System"]
        O[PreToolUse Hook] --> P[Validator]
        P --> Q{Compliant?}
        Q -->|No| R[Block + Suggest Fix]
        Q -->|Yes| S[Allow]
    end

    subgraph Feedback["Feedback Systems"]
        T[Status Line]
        U[Health Monitor]
    end

    A --> D
    B --> O
    H --> J
    I --> J
    U --> T
```

A prompt enters the agent. The session monitor records it and everything that follows. Each
tool call passes the constraint hook first, which either blocks it with a suggested fix or lets
it through. The resulting session log becomes input to the next knowledge extraction pass, whose
graph is what the viewer shows and what gets injected back into later sessions. Health
monitoring supervises every service in that chain and reports to the status line.

That is the self-improving loop: today's session is tomorrow's context.

---

## Quick Command Reference

| System | Command | Description |
|--------|---------|-------------|
| **LSL** | Automatic | Runs in background, no commands needed |
| **UKB** | `semantic workflow run wave-analysis --team coding` | Knowledge extraction pass (async, 10–20 min) |
| **UKB** | `semantic workflow run wave-analysis --team coding --debug` | Same pass with a mocked LLM, single-stepped |
| **UKB** | `semantic workflow status` | Progress of the current run |
| **VKB** | `vkb` | Open the knowledge viewer (`127.0.0.1:3032/viewer/coding`) |
| **Constraints** | Dashboard | View at `localhost:3030` |
| **Health** | `coding --health` | Check all service health |
| **Health** | Dashboard | View at `localhost:3032` |

UKB is the name of the extraction workflow, not a shell command (the `ukb` command was removed
in Nov 2025). Saying "ukb" in an agent chat is resolved by the `/semantic` skill to
`semantic workflow run wave-analysis --team coding`. The `--debug` variant runs the same pass
with a mocked LLM, single-stepped — useful for watching the agent workflow without spending
tokens.

---

## Data Flow

The systems meet in a few shared stores (paths under the data home are `~/.coding/data/<tenant>/`):

```mermaid
flowchart LR
    subgraph Storage["Data Storage"]
        A[("&lt;repo&gt;/.coding/history/<br/>LSL files")]
        B[("data home var/knowledge-graph/<br/>km-core graph (LevelDB)")]
        K[("&lt;repo&gt;/.coding/kb/<br/>exports, shared by git")]
        C[("Qdrant :6333<br/>vectors")]
    end

    subgraph Systems
        E[LSL Monitor] --> A
        A --> O[obs-api :12436]
        O --> B
        O --> K
        O --> C
        F[Wave analysis<br/>runs inside obs-api] --> O
        G[Health Coordinator :3034]
    end

    subgraph Viewers
        O --> H[VKB viewer]
        G --> I[Health Dashboard<br/>and status line]
    end
```

obs-api owns the graph and is the only writer into each repo's `.coding/kb/`. Wave analysis
runs inside obs-api too: `semantic workflow run` asks the `coding-services` container, which hands
the run to obs-api over HTTP, because a separate process could not open the single-owner store. Health has no files:
every service POSTs its signals to the coordinator, which keeps the state in memory and serves
it at `/health/state`. The `.health/` directory that remains holds only the transcript monitors'
crash-recovery state.

---

## System States

Each system reports its status to the health coordinator (`:3034`), which the status line and
the dashboards read:

| State | Icon | Meaning |
|-------|------|---------|
| :material-check-circle:{ .green } Healthy | Green | Service running normally |
| :material-alert-circle:{ .yellow } Degraded | Yellow | Service running with issues |
| :material-close-circle:{ .red } Failed | Red | Service not responding |
| :material-progress-clock: Transitioning | Blue | Mode switch in progress |

The dashboards and the status line agree by construction — they read the same coordinator
state. When they disagree, that is itself the diagnosis: a stale status line means the process
writing it has stopped, not that the service it describes is down. Detail on the supervision
layers is in [Health Monitoring](../architecture/health-monitoring.md), and the data path between
the systems is drawn in [Data Flow](../architecture/data-flow.md).

---

## Architecture Diagrams

### LSL 5-Layer Classification

![5-Layer Classification](../images/lsl-5-layer-classification.png)

### UKB Multi-Agent Workflow

![UKB Workflow](../images/ukb-workflow.png)

### Constraint Monitoring Flow

![Constraint Flow](../images/constraint-hooks-flow.png)

### Health Monitoring Architecture

![Health Architecture](../images/4-layer-monitoring-architecture.png)

---

## Related Documentation

- [Architecture Overview](../architecture/index.md) - System design principles
- [Data Flow](../architecture/data-flow.md) - Detailed data flow diagrams
- [Integrations](../integrations/index.md) - MCP server details
