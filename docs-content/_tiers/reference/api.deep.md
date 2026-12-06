MCP tools and REST API endpoints.

## Tools

Only **Graphify** is still an MCP server. The semantic-analysis and constraint-monitor tools
were retired as MCP servers in favour of CLIs — the tools themselves still exist and do the
same work, but the agent reaches them by running a command rather than over MCP.

The reason is cost. Every tool an MCP server exposes costs tool-schema tokens in **every** context
window, whether or not it is used: nineteen semantic-analysis tools and four constraint-monitor
tools came to roughly 14 KB per window, permanently, for capabilities used occasionally. Neither
lost functionality in the move. The `semantic` CLI posts to the running workflow server, so it
drives the same state machine that feeds the dashboard's live view; the `constraints` CLI
evaluates in-process, which makes it strictly more available than the MCP server was — it works
when the container is down. Graphify stays on MCP because structural code queries are genuinely
per-turn work, where the schema cost buys something on most turns.

| Surface | Reached by |
|---|---|
| Semantic analysis | `semantic <command>` — `semantic tools` lists them all |
| Constraint monitor | `constraints <command>` — works even when the container is down |
| Graphify | MCP, at `http://localhost:3851/mcp` |

### Semantic analysis — via the `semantic` CLI

| Tool | Description |
|------|-------------|
| `heartbeat` | Connection health monitoring |
| `test_connection` | Server connectivity verification |
| `determine_insights` | AI-powered content analysis |
| `analyze_code` | Code pattern and quality analysis |
| `analyze_repository` | Repository-wide architecture analysis |
| `extract_patterns` | Design pattern identification |
| `create_ukb_entity_with_insight` | Knowledge base entity creation |
| `execute_workflow` | Multi-agent workflows |
| `generate_documentation` | Automated documentation |
| `create_insight_report` | Detailed analysis reports |
| `generate_plantuml_diagrams` | Architecture diagrams |
| `reset_analysis_checkpoint` | Reset checkpoints |
| `refresh_entity` | Refresh knowledge entity |
| `analyze_code_graph` | AST-based code analysis |

Any tool without a dedicated subcommand is reachable generically:

```bash
semantic tools                              # names + descriptions of all of them
semantic tool <name> '{"key":"value"}'      # invoke one directly
```

### Constraint monitor — via the `constraints` CLI

| Tool | Description |
|------|-------------|
| `check_constraints` | Validate against constraints |
| `get_constraint_status` | Current compliance metrics |
| `get_violation_history` | Past violations |
| `update_constraints` | Modify constraint rules |

### Graphify — the one remaining MCP server

HTTP MCP endpoint at `http://localhost:3851/mcp` (served from inside `coding-services`), backed by the static `graph.json`.

| Tool | Description |
|------|-------------|
| `query_graph` | Structural / natural-language query over the graph |
| `get_node` | Retrieve a single node by id |
| `get_neighbors` | List a node's neighbours |
| `shortest_path` | Shortest path between two nodes |
| `graph_stats` | Graph size and shape statistics |
| `god_nodes` | Most-connected hub nodes |

## Ports

| Port | Service | Notes |
|------|---------|-------|
| 3030 / 3031 | Constraint dashboard / API | |
| 3032 / 3033 | Health dashboard / API | 3033 is the dashboard's backend, **not** workflows; 3032 also serves the knowledge viewer at `/viewer/coding` (what `vkb` opens) |
| 3034 | Health coordinator | `/health/state` — the single source of truth |
| 3848 | Semantic analysis | Workflow execution over HTTP/SSE |
| 3851 | Graphify | MCP |
| 12435 | LLM proxy | `POST /api/complete` |
| 12436 | Observations API | Also serves km-core's REST surface under `/api/v1/` — the viewer's data |

Two pairs cause nearly all the confusion here, and both fail as a bare 404 that names nothing:
**12435 versus 12436**, and **3848 versus 3033**.

## Health state

`GET http://localhost:3034/health/state` returns the whole document: container state, per-service
status, per-project session logging, database sub-checks, network location and proxy state.
Everything else — the dashboards, the status line, the prompt hooks — renders that one document,
which is why they agree, and why a disagreement means something is reading a stale copy rather
than that two things are broken. The document's fields are described in
[Health Monitoring](../architecture/health-monitoring.md).

```bash
curl -s localhost:3034/health/state | jq .
```

## LLM proxy

```bash
curl -s localhost:12435/health | jq .
curl -s localhost:12435/api/complete \
  -H 'content-type: application/json' \
  -d '{"process":"my-service","messages":[{"role":"user","content":"hi"}],"complexity":"small"}'
```

`POST /api/complete` is not the OpenAI-shaped `/v1/chat/completions` path. `process` is what makes
token accounting attributable, and `complexity` is the band that decides cost — a `taskType` field
is read by nothing.

## REST APIs

### Constraint Monitor API (Port 3031)

#### List Violations

```bash
GET /api/violations?project=coding
```

Response:

```json
{
  "violations": [
    {
      "id": "uuid",
      "constraintId": "no-logging-statements",
      "severity": "warning",
      "message": "Avoid logging statements",
      "timestamp": "2025-01-15T10:30:00Z"
    }
  ],
  "total": 1
}
```

#### Log Violation

```bash
POST /api/violations
Content-Type: application/json

{
  "constraintId": "no-logging-statements",
  "severity": "warning",
  "message": "Logging statement found in file.js",
  "project": "coding"
}
```

#### Get Compliance

```bash
GET /api/compliance/coding
```

Response:

```json
{
  "score": 9.5,
  "violations": 1,
  "trend": "improving"
}
```

#### List Constraints

```bash
GET /api/constraints
```

#### Health Check

```bash
GET /api/health
```

### Health Dashboard API (Port 3033)

#### Overall Health

```bash
GET /api/health
```

Response:

```json
{
  "status": "healthy",
  "services": {
    "lsl": "healthy",
    "ukb": "healthy",
    "constraints": "healthy"
  },
  "uptime": 3600
}
```

#### Service Status

```bash
GET /api/services
```

#### Metrics History

```bash
GET /api/metrics?range=24h
```

#### Alerts

```bash
GET /api/alerts?limit=10
```

### Knowledge Graph API (Port 12436)

The knowledge viewer (`vkb`, served at `:3032/viewer/coding`) reads its data from km-core's REST
surface on the observations API. There is no separate VKB server on `:8080` any more.

#### List Entities

```bash
GET /api/v1/entities?limit=50
```

#### Get or Update Entity

```bash
GET /api/v1/entities/:id
PUT /api/v1/entities/:id
```

#### Statistics

```bash
GET /api/v1/stats
```

## Agent Integration

### AgentAdapter Interface

```typescript
interface AgentAdapter {
  // Identification
  getName(): string;
  getVersion(): string;

  // Capabilities
  supportsMemory(): boolean;
  supportsBrowser(): boolean;
  supportsHooks(): boolean;

  // Operations
  initialize(config: AgentConfig): Promise<void>;
  createMemory(key: string, value: any): Promise<void>;
  searchMemory(query: string): Promise<Memory[]>;
  readMemory(key: string): Promise<any>;
}
```

### Required APIs for New Agents

| API | Purpose |
|-----|---------|
| Transcript generation | JSONL format session logs |
| Memory operations | create/search/read |
| Browser automation | navigate/act/extract |
| Hook support | PreToolUse/PostToolUse |

### Integration Steps

1. Implement `AgentAdapter` interface
2. Register in `agent-registry.js`
3. Add detection in `agent-detector.js`
4. Create launcher script `launch-{agent}.sh`
5. Update `bin/coding` routing
6. Test with validation commands

## Webhook Events

### Constraint Violations

```json
{
  "event": "constraint.violation",
  "data": {
    "constraintId": "no-hardcoded-secrets",
    "severity": "critical",
    "project": "coding",
    "blocked": true
  }
}
```

### Health Alerts

```json
{
  "event": "health.alert",
  "data": {
    "service": "lsl",
    "status": "degraded",
    "message": "High memory usage"
  }
}
```
