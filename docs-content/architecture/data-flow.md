# Data Flow

System data flow patterns and integration points.

## Overall System Flow

![Integration Architecture](../images/integration-architecture.png)

```mermaid
flowchart TB
    subgraph "User Layer"
        U[User] --> CC[Claude Code]
    end

    subgraph "Tool Layer"
        CC -->|PreToolUse| CM[Constraint Monitor]
        CM -->|Block/Allow| CC
        CC -->|Tool Call| MCP[MCP Servers]
        CC -->|Transcript| LSL[LSL Monitor]
    end

    subgraph "Analysis Layer"
        MCP --> SA[Semantic Analysis]
        MCP --> CGR[Graphify]
    end

    subgraph "Storage Layer"
        LSL --> FS[.coding/history/]
        SA --> KMC[("@fwornle/km-core<br/>GraphKMStore<br/>shared by A/B/C")]
        CGR --> MG[graph.json]
        SA --> QD[Qdrant]
    end

    subgraph "Visualization"
        KMC --> VKB[VKB Server]
        FS --> VKB
    end
```

## LSL Data Flow

![LSL Classification Flow](../images/lsl-classification-flow.png)

**Exchange Processing**:

1. **Capture**: Transcript monitor detects new exchange
2. **Classify**: 5-layer classifier determines routing
3. **Redact**: Security patterns sanitized
4. **Route**: Content written to LOCAL or CODING history
5. **Log**: Classification decision logged

**Classification Decision Tree**:

```mermaid
flowchart TD
    E[Exchange] --> L0{Layer 0: Session Filter}
    L0 -->|Confident| D[Decision]
    L0 -->|Uncertain| L1{Layer 1: PathAnalyzer}
    L1 -->|Confident| D
    L1 -->|Uncertain| L2{Layer 2: KeywordMatcher}
    L2 -->|Confident| D
    L2 -->|Uncertain| L3{Layer 3: EmbeddingClassifier}
    L3 -->|Confident| D
    L3 -->|Uncertain| L4{Layer 4: SemanticAnalyzer}
    L4 --> D
    D -->|LOCAL| LP[Project History]
    D -->|CODING| CP[Coding History]
```

## Knowledge Flow

![km-core Unified Architecture](../images/km-core-unified-architecture.png)

All three knowledge streams persist through the same **`@fwornle/km-core`** library — identical `GraphKMStore`, `OntologyRegistry`, `LayeredDeduplicator` (Jaccard → Cosine → LLM), and v7-strict ID minting.

**System A — Online learning (observations/digests/insights)**:

1. **Capture**: ETM detects a completed prompt set; `ObservationApiClient` fires HTTP to the host obs-api (port 12436)
2. **Summarize**: `ObservationWriter` calls the LLM proxy (Intent/Approach/Artifacts/Result)
3. **Dedup**: content-hash + semantic keyword similarity (4h sliding window)
4. **Store**: km-core `GraphKMStore`, persisted in Dolt (data home `var/dolt/knowledge`). It keeps the full observation/digest history (nothing is pruned) and loads it progressively at launch: the last 14 days first, older history in the background
5. **REST**: obs-api (`:12436`) serves km-core's router at `/api/v1/` for entities / observations / digests / insights queries
6. **Consolidate**: digests (daily) + insights (≥5 unsynthesized digests) via in-process LLM passes
7. **Export**: git-tracked JSON to each repo's `.coding/kb/knowledge-graph/` — `<project>.json` plus `history/<project>/<YYYY-MM>.json` for observations and digests

**System B — UKB / semantic-analysis Flow**:

1. **Trigger**: `semantic workflow run wave-analysis --team coding` (saying "ukb" in an agent chat runs it)
2. **Extract**: four waves plus six graph operators — see [Building the Knowledge](../guides/knowledge-workflows.md)
3. **Classify**: 4-layer ontology pipeline via km-core's `OntologyRegistry`
4. **Persist**: `persistWithKmCore()` writes to the same km-core graph; the run executes inside obs-api, the store's only writer
5. **Merge**: km-core `mergeEntities()` + `LayeredDeduplicator`
6. **Export**: each repo's `.coding/kb/knowledge-graph/<project>.json` and insight documents in `.coding/kb/insights/`

**System C — OKB / OKM Flow** (cross-repo, `_work/rapid-automations/.../operational-knowledge-management`):

1. **Ingest**: extractor reads markdown, Confluence, CodeBeamer, RCA docs
2. **Dedup**: km-core `LayeredDeduplicator`
3. **Resolve**: km-core `resolveEntities` against `@fwornle/km-core/ontology`
4. **Store**: that repo's `.data/leveldb/` GraphKMStore, exported to `.data/exports/<domain>.json`
5. **Serve**: OKM API (port 8090) + VOKB in the unified viewer (`:3032/viewer/okb`)

## Constraint Flow

![Constraint Dataflow](../images/constraint-monitor-dataflow.png)

**PreToolUse Hook Flow**:

1. **Intercept**: Hook fires before tool execution
2. **Check**: ConstraintEnforcer evaluates parameters
3. **Match**: PatternMatcher runs regex against 20 constraints
4. **Score**: ComplianceCalculator updates score
5. **Decide**: Block (CRITICAL/ERROR) or Allow (WARNING/INFO)
6. **Log**: Violation logged to dashboard API

## MCP Server Communication

```
Claude CLI <--stdio--> Proxy <--HTTP/SSE--> Container Server
```

The host-side Claude CLI talks to lightweight stdio proxies, which forward to the containerized MCP servers over HTTP/SSE.

## Storage Locations

Paths marked *data home* are under `~/.coding/data/<tenant>/` (inside the container,
`/coding/data`).

| System | Storage | Format |
|--------|---------|--------|
| LSL | `<repo>/.coding/history/YYYY/MM/` | JSONL (pi session format; older files Markdown) |
| Classification | `<repo>/.coding/history/logs/classification/` | JSONL + MD |
| Knowledge graph (observations, digests, insights, wave-analysis entities) | data home `var/dolt/knowledge`, owned by obs-api (`:12436`), which also runs the workflows | km-core GraphKMStore (Dolt), full history, rebuildable from the exports |
| Knowledge exports | `<repo>/.coding/kb/knowledge-graph/<project>.json` (obs-api); data home `kb/knowledge-graph/exports/general.json` (container) | JSON, git-tracked |
| Observation/digest history | `<repo>/.coding/kb/knowledge-graph/history/<project>/<YYYY-MM>.json` | JSON, one file per month, git-tracked |
| Observation export (derived) | data home `kb/observation-export/` | JSON copy of the store, for scripts |
| Insight documents | `<repo>/.coding/kb/insights/` | Markdown + PlantUML/PNG |
| Vectors | Qdrant (`coding-qdrant`, `:6333`) | embeddings |
| OKB | `.data/leveldb/` and `.data/exports/*.json` (in `operational-knowledge-management`) | km-core GraphKMStore (LevelDB) + JSON per domain |
| Health | none — in the coordinator's memory (`:3034`, `/health/state`) | signals POSTed by each service |

## Cross-System Integration

### LSL + Knowledge

LSL data feeds both Observational Memory (in-flight) and the UKB (manual / batch):

```
LSL Exchange  --> ETM observation tap --> obs-api (port 12436)
              --> ObservationWriter (km-core GraphKMStore + SQLite)
LSL History   --> UKB git analysis    --> km-core GraphKMStore (canonical)
```

OKB ingestion does not consume LSL — it pulls from documentation sources directly. All three streams converge on `@fwornle/km-core`'s `GraphKMStore`.

### Constraints + LSL

The transcript monitor logs every tool call from the session transcript:

```
Tool Execution --> Session Transcript --> Transcript Monitor --> .coding/history/
```

### Health + All Systems

Health monitoring spans all components:

```
All Services --> Health Files --> Coordinator --> Dashboard
```
