# Semantic Analysis

14-agent AI-powered code analysis via MCP.

![Semantic Analysis Overview](../images/semantic-analysis-system-overview.png)

## Overview

| Property | Value |
|----------|-------|
| Component | `semantic-analysis` |
| Type | MCP Server (Node.js) |
| Port (Docker) | 3848 |
| Startup Time | ~2s |
| Memory | ~200MB |

## 14 Intelligent Agents

### Orchestration (1)

| Agent | Function |
|-------|----------|
| CoordinatorAgent | Orchestrates all agents via workflow definitions |

### LLM-Powered (10)

| Agent | Function |
|-------|----------|
| SemanticAnalysisAgent | Deep code analysis using 3-tier LLM chain |
| InsightGenerationAgent | Generates insights with PlantUML diagrams |
| QualityAssuranceAgent | LLM-powered validation with feedback loops |
| VibeHistoryAgent | Processes conversation files for context |
| ObservationGenerationAgent | Creates UKB-compatible observations |
| ContentValidationAgent | Staleness detection and entity refresh |
| GitHistoryAgent | Commit pattern analysis and theme extraction |
| WebSearchAgent | External research via DuckDuckGo |
| OntologyClassificationAgent | Semantic ontology classification |
| DocumentationLinkerAgent | Links docs to code with semantic matching |

### Embedding/External (2)

| Agent | Function |
|-------|----------|
| DeduplicationAgent | Duplicate detection using embeddings |
| CodeGraphAgent | reads graphify `graph.json` |

### Non-LLM (1)

| Agent | Function |
|-------|----------|
| PersistenceAgent | Writes directly to `@fwornle/km-core`'s `GraphKMStore` (see [Storage](#storage)) |

## MCP Tools

| Tool | Description |
|------|-------------|
| `heartbeat` | Connection health monitoring |
| `test_connection` | Server connectivity verification |
| `determine_insights` | AI-powered content analysis |
| `analyze_code` | Code pattern and quality analysis |
| `analyze_repository` | Repository-wide architecture analysis |
| `extract_patterns` | Design pattern identification |
| `create_ukb_entity_with_insight` | Knowledge base entity creation |
| `execute_workflow` | Coordinated multi-agent workflows |
| `generate_documentation` | Automated documentation generation |
| `create_insight_report` | Detailed analysis reports |
| `generate_plantuml_diagrams` | Architecture diagram generation |
| `reset_analysis_checkpoint` | Reset analysis checkpoints |
| `refresh_entity` | Refresh specific knowledge entity |
| `analyze_code_graph` | AST-based code analysis |

## Workflows

### Complete Analysis

```
execute_workflow { "workflow_name": "complete-analysis" }
```

Steps:

1. GitHistory.analyze()
2. VibeHistory.analyze()
3. Semantic.analyze()
4. WebSearch.research()
5. Insights.generate()
6. Observations.generate()
7. Ontology.classify()
8. CodeGraph.index()
9. DocLinker.analyze()
10. QA.validate()
11. Persistence.save() — `persistWithKmCore()` writes through the shared `@fwornle/km-core` `GraphKMStore`
12. Deduplication.merge() — km-core `LayeredDeduplicator` (Jaccard → Cosine → LLM) + `mergeEntities()`
13. ContentValidation.refresh()

### Incremental Analysis

```
execute_workflow { "workflow_name": "incremental-analysis" }
```

Faster analysis focusing on recent changes.

## Quality Assurance

The QA agent implements feedback loops:

1. **Iteration 1**: Standard parameters, initial quality check
2. **Iteration 2**: Stricter requirements, rejects generic patterns
3. **Iteration 3**: Maximum threshold, requires concrete evidence

**Entity Evaluation Criteria**:

- Specificity
- Actionability
- Evidence
- Uniqueness
- Naming

## Configuration

The host-side Claude/Copilot CLI talks to the containerized semantic-analysis server via a lightweight stdio proxy:

```json
{
  "mcpServers": {
    "semantic-analysis": {
      "command": "node",
      "args": ["/path/to/semantic-analysis/dist/stdio-proxy.js"],
      "env": {
        "SEMANTIC_ANALYSIS_SSE_URL": "http://localhost:3848"
      }
    }
  }
}
```

## Usage Examples

```
# Analyze repository
determine_insights {
  "repository": ".",
  "conversationContext": "Current refactoring work",
  "depth": 10
}

# Execute complete analysis
execute_workflow {
  "workflow_name": "complete-analysis"
}

# Extract patterns
extract_patterns {
  "source": "authentication module",
  "pattern_types": ["design", "security"]
}
```

## Storage

There are two processes and one graph:

- **Workflows run inside obs-api** (`:12436`, on the host). `semantic workflow run …` reaches the
  semantic-analysis server in the `coding-services` container, which hands the run to obs-api
  (`POST /api/workflows/<name>/run`): km-core's LevelDB is single-owner, and obs-api holds it.
  One workflow runs at a time.
- **The container's tool server** (`:3848`) answers the other `semantic` tools and keeps its own
  export.

Both resolve their directories through the repo's `lib/paths`, under the data home
(`~/.coding/data/<tenant>/` on the host, mounted as `/coding/data` in the container):

| What | Where | Tracked |
|------|-------|---------|
| Live graph | data home `var/knowledge-graph/leveldb/` — km-core `GraphKMStore` (Graphology + LevelDB) | no — rebuilt from the exports |
| Each project's knowledge | `<repo>/.coding/kb/knowledge-graph/<project>.json`, written by obs-api | yes, in the repo's learning checkout |
| The container's export | data home `kb/knowledge-graph/exports/general.json` | yes |
| Insight documents | `knowledge-management/insights/`, a symlink into `<repo>/.coding/kb/insights/` | yes |

- **Reads merge everything.** On open, km-core unions the LevelDB with every project's export,
  so a run sees what a teammate pushed and the deletions obs-api recorded.
- **Ontology**: loaded through km-core's `OntologyRegistry` (`LegacyOntologyAdapter`), the same
  upper layer the observations API and the OKB use; definitions are in `.data/ontologies/`.

`.data/knowledge-graph-migrated/` and `.data/knowledge-export/{team}.json`, which older pages
name, are gone.

It builds on the same km-core library as the observations API and the operational knowledge base; see [Knowledge Bases](../knowledge-bases/index.md).

## Health Check

```bash
curl http://localhost:3848/health

# View logs
docker compose -f docker/docker-compose.yml logs -f coding-services | grep semantic
```
