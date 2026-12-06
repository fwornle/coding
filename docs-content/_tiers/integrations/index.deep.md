MCP servers, CLIs and services that extend the coding infrastructure. The containerised ones
run in `coding-services` and are started for you by `coding`; the LLM proxy and the
observations API run on the host.

![Integration Architecture](../images/integration-architecture.png)

---

## MCP Servers

<div class="grid cards" markdown>

-   :material-brain:{ .lg .middle } **Semantic Analysis**

    ---

    14-agent AI system for code understanding and knowledge extraction.

    ![Semantic Analysis](../images/semantic-analysis-system-overview.png)

    - Knowledge workflow orchestration — the extraction pass that builds the knowledge graph
    - Ontology management and entity refresh
    - Pattern recognition

    Speaks HTTP/SSE on 3848, which is also what feeds the dashboard's live workflow view.
    Reach it with the `semantic` CLI (`/semantic` skill) rather than by hand.

    **Port**: 3848 (Docker)

    [:octicons-arrow-right-24: Details](semantic-analysis.md)

-   :material-shield:{ .lg .middle } **Constraint Monitor**

    ---

    Real-time code quality enforcement via PreToolUse hooks.

    ![Constraint Monitor](../images/constraint-monitor-components.png)

    - 20+ configurable constraints
    - Web dashboard (3030) and API (3031)
    - Violation tracking

    The `constraints` CLI works even when the container is down, because it runs the check
    in-process on the host.

    **Port**: 3849 (SSE), 3030 / 3031 (dashboard / API) (Docker)

    [:octicons-arrow-right-24: Details](constraint-monitor.md)

-   :material-graph:{ .lg .middle } **Graphify**

    ---

    tree-sitter static code graph (file-based `graph.json`, no database).

    - Call graph analysis
    - Structural / natural language queries
    - Shortest-path finding

    Answers structural questions — what calls this, where is that defined — without a database
    and without guessing. It is a snapshot, not a live index: rebuild it with `graphify update`
    when it goes stale.

    **Port**: 3851 (HTTP MCP, in `coding-services`)

    [:octicons-arrow-right-24: Details](graphify.md)

-   :material-view-dashboard:{ .lg .middle } **Dashboard**

    ---

    The single front-end for health, token usage, routing, measurement, benchmarks and
    knowledge visualization.

    ![Health Dashboard](../images/health-mon.png)

    - Knowledge viewer under `/viewer/` (opened by `vkb`)
    - Health monitoring
    - Workflow visualization

    **Port**: 3032 (dashboard and viewer), 3033 (health API behind it)

    [:octicons-arrow-right-24: Details](dashboard.md)

-   :material-swap-horizontal:{ .lg .middle } **LLM Proxy Bridge**

    ---

    HTTP bridge exposing [`@rapid/llm-proxy`](https://github.com/fwornle/rapid-llm-proxy) to Docker containers.

    - Direct HTTP to Copilot API, CLI for Claude Code
    - Zero-cost subscription routing
    - Automatic provider fallback

    The one path every LLM call takes, which is what makes routing, fallback and token
    accounting possible at all. Its endpoint is `POST /api/complete` — not the OpenAI-shaped
    `/v1/chat/completions`.

    **Port**: 12435 (Host)

    [:octicons-arrow-right-24: Details](llm-cli-proxy.md)

-   :material-eye-outline:{ .lg .middle } **Observations API**

    ---

    Host-side single-owner API for observations / digests / insights. Also mounts the shared **`@fwornle/km-core` REST router** at `/api/km/`.

    - Runtime store: km-core `GraphKMStore` (`.data/knowledge-graph/`). Legacy `.observations/observations.db` (SQLite, WAL mode) was archived 2026-06-05 (Phase 44 Plan 18).
    - In-process consolidator + retrieval
    - Forwarded into the container by the Health Dashboard

    **Port**: 12436 (Host)

    [:octicons-arrow-right-24: Details](../core-systems/observational-memory.md)

-   :material-database-search:{ .lg .middle } **OKB (Operational Knowledge Base)**

    ---

    Cross-repo operational knowledge — RCAs, runbooks, design docs. Lives in [`rapid-automations/integrations/operational-knowledge-management`](https://bmw.ghe.com/adpnext-apps/rapid-automations/tree/main/integrations/operational-knowledge-management). Consumes the same **`@fwornle/km-core`** library as the UKB and the observations API.

    - LLM-driven extraction + governance
    - Four-tier ontology (upper + RaaS + KPI-FW + business)
    - VOKB graph viewer

    **Ports**: 8090 (API), 3002 (VOKB viewer)

    [:octicons-arrow-right-24: OKB docs](https://bmw.ghe.com/adpnext-apps/rapid-automations/tree/main/integrations/operational-knowledge-management/docs)

</div>

---

## Service Ports

| Service | Port | Protocol | Health Check |
|---------|------|----------|--------------|
| Semantic Analysis | 3848 | HTTP/SSE | `/health` |
| Constraint dashboard / API | 3030 / 3031 | HTTP | `/health` |
| Constraint Monitor SSE | 3849 | HTTP/SSE | `/health` |
| Graphify | 3851 | HTTP MCP | N/A |
| Health Dashboard (and knowledge viewer, `/viewer/`) | 3032 | HTTP | `/health` |
| Health API | 3033 | HTTP | `/health` |
| Health coordinator (host) | 3034 | HTTP | `/health` |
| Qdrant | 6333/6334 | HTTP/gRPC | `/health` |
| LLM Proxy Bridge | 12435 | HTTP | `/health` |
| Observations API (mounts km-core `/api/km/`) | 12436 | HTTP | `/health` |
| OKB API (cross-repo) | 8090 | HTTP | `/health` |
| VOKB viewer (cross-repo) | 3002 | HTTP | N/A |

The former VKB server on 8080 is retired; the viewer is served by the dashboard on 3032.

Two pairs are easy to confuse and worth committing to memory: **3848 runs workflows, 3033
reports health**; and **12435 is the proxy, 12436 is observations**. Both mistakes fail as a
404 rather than an error that names the problem.

---

## Architecture

```mermaid
flowchart TB
    CC[Agent session] --> MCP{MCP over HTTP}
    CC --> CLI{CLIs: semantic, constraints}
    MCP --> CGR[Graphify]
    CLI --> SA[Semantic Analysis]
    CLI --> CM[Constraint Monitor]

    SA --> GDB[(GraphDB)]
    SA --> QD[(Qdrant)]
    CGR --> GJ[graph.json]
    CM --> CMDB[(Violations DB)]

    GDB --> VKB[VKB Dashboard]
    CMDB --> CMD[Constraint Dashboard]
```

---

## MCP Configuration

The only MCP server an agent sees is the code graph (Graphify, HTTP MCP at
`localhost:3851/mcp`, present while the `codegraph` feature is on). Semantic Analysis and the
Constraint Monitor used to be exposed as stdio-proxied MCP servers too; their tool schemas cost
~3,500 tokens in every context window for tools that are only invoked deliberately, so they are
now the `semantic` and `constraints` CLIs, reached through the `/semantic` and `/constraints`
skills. Both services keep running in the container; only the agent-facing surface moved.

### Configuration Location

`coding` generates the MCP configuration (`claude-code-mcp-docker.json` in the coding install,
by `scripts/generate-docker-mcp-config.sh`) and supplies it per launch. Your global agent
config files are written only if you installed with `--global-agents`.

!!! note "Nothing to start by hand"
    The containers are brought up by `coding`, so in normal use there is nothing to start or
    configure by hand — if a tool is missing from the agent, check the container is running
    before suspecting the config.

---

## Available Tools

Graphify's tools are MCP tools inside the agent session; the other two services are reached
through their CLIs (`semantic tools` lists every semantic-analysis tool).

### Semantic Analysis Tools

| Tool | Purpose |
|------|---------|
| `determine_insights` | AI-powered content analysis |
| `execute_workflow` | Run multi-agent workflows |
| `analyze_code` | Code pattern analysis |
| `analyze_repository` | Repository-wide analysis |
| `create_ukb_entity_with_insight` | Create knowledge entities |
| `refresh_entity` | Update stale entities |

### Constraint Monitor Tools

| Tool | Purpose |
|------|---------|
| `constraints check` | Validate code against constraints |
| `constraints violations` | View past violations |
| `constraints status` | Current compliance metrics |
| `constraints update` | Modify constraint rules |

### Graphify Tools

| Tool | Purpose |
|------|---------|
| `query_graph` | Structural / natural language queries |
| `get_node` | Retrieve a single node by id |
| `get_neighbors` | List a node's neighbours |
| `shortest_path` | Shortest path between two nodes |
| `graph_stats` | Graph size and shape statistics |
| `god_nodes` | Most-connected hub nodes |

---

## Health Checks

```bash
# Check all health endpoints
for port in 3848 3849 3032 3033 3034; do
  echo "Port $port: $(curl -s http://localhost:$port/health | jq -r '.status // "N/A"')"
done

# Which containers are actually up
docker compose -f docker/docker-compose.yml ps

# Which MCP servers coding supplies to the agent
jq '.mcpServers | keys' claude-code-mcp-docker.json
```

A service that is up but not answering its health check is usually mid-restart; one that is
absent from `docker ps` never started, which is a Docker problem rather than a coding one.

---

## Submodule Management

Integration components are git submodules:

```bash
# Update all submodules
git submodule update --remote

# Initialize missing submodules
git submodule update --init --recursive

# Update specific submodule
git submodule update --remote integrations/semantic-analysis
```

---

## Related Documentation

- [Configuration](../getting-started/configuration.md) - API keys and settings
- [Data Flow](../architecture/data-flow.md) - Integration data flow
