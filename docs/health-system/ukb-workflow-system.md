# UKB Workflow System Architecture

This document describes the comprehensive architecture of the UKB (Update Knowledge Base) workflow system, covering both the backend execution engine and the frontend visualization/control dashboard.

## Overview

The UKB workflow system consists of:

1. **Backend (Semantic Analysis Server)** - Executes multi-agent workflows
2. **Frontend (System Health Dashboard)** - Visualizes and controls workflow execution
3. **Progress File** - Central coordination point between frontend and backend

![System Architecture](../images/ukb-workflow-system-architecture.png)

## Architecture Components

### Backend Components

| Component | Location | Purpose |
|-----------|----------|---------|
| Workflow host | `scripts/observations-api-server.mjs` | Runs the workflow inside obs-api, which owns the knowledge store |
| Wave Controller | `semantic-analysis/src/agents/wave-controller.ts` | Runs the four waves, persists after each analysis wave |
| SSE Server | `semantic-analysis/src/sse-server.ts` | Real-time update streaming |

### Frontend Components

| Component | Location | Purpose |
|-----------|----------|---------|
| API Server | `system-health-dashboard/server.js` | REST endpoints for workflow control |
| Redux Store | `system-health-dashboard/src/store/slices/ukbSlice.ts` | Workflow state management |
| Workflow Modal | `system-health-dashboard/src/components/ukb-workflow-modal.tsx` | Main UI component |
| Multi-Agent Graph | `system-health-dashboard/src/components/workflow/multi-agent-graph.tsx` | Visualization |
| SSE Middleware | `system-health-dashboard/src/store/middleware/healthRefreshMiddleware.ts` | Real-time sync |

## Multi-Agent Topology

The workflow uses a **hub-and-spoke topology** with the Coordinator at the center:

![Multi-Agent Topology](../images/ukb-workflow-multi-agent-topology.png)

### Specialized Agents

| Agent | Phase | Description |
|-------|-------|-------------|
| Git History | Batch | Extracts commits for analysis |
| Vibe History | Batch | Extracts LSL session logs |
| Semantic | Batch | LLM-powered pattern analysis |
| Observations | Batch | Generates structured observations |
| Ontology | Batch | Classifies entities against ontology |
| KG-Ops | Batch | Tree-KG operators (6 substeps) |
| QA | Batch | Quality assurance with retry |
| Checkpoint | Batch | Saves resumable state |
| Code (Graphify) | Finalization | Indexes current codebase |
| Docs | Finalization | Links documentation |
| Insights | Finalization | Synthesizes insights |
| Persist | Finalization | Final persistence |
| Dedup | Finalization | Removes duplicates |
| Validate | Finalization | Content validation |

## Wave Analysis Workflow

`wave-analysis` is the analysis workflow. It walks the component hierarchy from the top down:

1. **Project and components**: surveys the project and its top-level components
2. **Subcomponents**: expands each component
3. **Details**: extracts the details below the subcomponents
4. **Insight documents**: writes the insight documents and their diagrams

Entities are classified against the ontology and persisted after each of the first three waves.
One run is active at a time. See `docs-content/guides/knowledge-workflows.md` for how to start,
watch and cancel it.

## Data Flow

![Data Flow](../images/ukb-workflow-data-flow.png)

### Key Data Paths

1. **User → Dashboard → API → Progress File**: Control commands
2. **Progress File → API → SSE → Redux → UI**: State updates
3. **Coordinator → Progress File**: Workflow state writes
4. **Coordinator → Knowledge Graph**: Entity persistence

## Single-Step Debugging

The system supports step-by-step workflow debugging:

![Single-Step Sequence](../images/ukb-workflow-single-step-sequence.png)

### Debugging Controls

| Control | API Endpoint | Description |
|---------|--------------|-------------|
| Single-step mode | `POST /api/ukb/single-step-mode` | Toggle pause at step boundaries |
| Step advance | `POST /api/ukb/step-advance` | Advance to next step/substep |
| Step into | `POST /api/ukb/step-advance { stepInto: true }` | Enter substeps |
| Mock LLM | `POST /api/ukb/mock-llm` | Use mock LLM responses |

### Full Debug Mode

For comprehensive debugging, start workflows with all debug flags enabled:

```bash
# Via the CLI (--debug implies mockLLM + singleStepMode + stepIntoSubsteps)
semantic workflow run wave-analysis --team coding --debug

# Equivalent long form, if you need to vary one of the debug flags:
semantic tool execute_workflow '{
  "workflow_name": "wave-analysis",
  "async_mode": true,
  "debug": true,
  "parameters": {
    "team": "coding",
    "singleStepMode": true,
    "mockLLM": true,
    "stepIntoSubsteps": true
  }
}'
```

![Debug Mode Architecture](../images/ukb-workflow-debug-mode.png)

### Mock LLM Mode

When `mockLLM: true` is enabled:

1. **No real API calls** - All LLM calls use canned responses from `llm-mock-service.ts`
2. **Token metrics still tracked** - Tokens are estimated as `(prompt.length + response.length) / 4`
3. **Fast execution** - Mock responses return immediately (configurable delay)
4. **Dashboard visibility** - LLM calls and tokens appear in trace view for debugging

The mock service generates realistic but synthetic responses for:
- Semantic analysis (entity/relation extraction)
- Observation generation
- Ontology classification
- Quality assurance checks

**Note**: Mock LLM is recommended for debugging to avoid API costs and latency.

### Substep Support

Some agents have substeps (e.g., Semantic Analysis):
- `sem_data_prep` - Content Parsing
- `sem_llm_analysis` - LLM Analysis
- `sem_observation_gen` - Observation Generation
- `sem_entity_transform` - Entity Transform

When `stepIntoSubsteps` is enabled, the workflow pauses at each substep boundary.

## Progress File Synchronization

![Progress Sync](../images/ukb-workflow-progress-sync.png)

### Progress File Format

```json
{
  "workflowId": "wf_123456",
  "workflowName": "wave-analysis",
  "status": "running",
  "currentStep": "batch_semantic_analysis",
  "stepsCompleted": 5,
  "totalSteps": 24,
  "batchProgress": {
    "currentBatch": 3,
    "totalBatches": 10
  },
  "batchIterations": [...],
  "stepsDetail": [...],
  "singleStepMode": true,
  "stepPaused": true,
  "pausedAtStep": "sem_llm_analysis",
  "mockLLM": false,
  "lastUpdate": "2026-01-28T10:00:00Z"
}
```

### Debug State Preservation

The Coordinator preserves debug state fields across progress updates:
- `singleStepMode`
- `stepPaused`
- `pausedAtStep`
- `stepIntoSubsteps`
- `mockLLM`
- `mockLLMDelay`

This prevents race conditions where workflow updates could overwrite user-controlled debug state.

## API Reference

### UKB Endpoints (Port 3033)

| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/api/ukb/status` | Summary of running workflows |
| GET | `/api/ukb/processes` | Detailed process list with steps |
| POST | `/api/ukb/start` | Start new workflow |
| POST | `/api/ukb/cancel` | Cancel running workflow |
| POST | `/api/ukb/single-step-mode` | Toggle single-step mode |
| POST | `/api/ukb/step-advance` | Advance to next step |
| POST | `/api/ukb/mock-llm` | Toggle mock LLM mode |
| GET | `/api/ukb/stream` | SSE endpoint for real-time updates |
| GET | `/api/ukb/history` | List completed workflows |
| GET | `/api/workflows/definitions` | Get workflow YAML definitions |

## Error Handling & Recovery

### Crash Recovery

The Workflow Runner handles:
- SIGTERM, SIGINT signals
- Unhandled rejections and exceptions
- Watchdog timer (max duration)
- Heartbeat mechanism (30s interval)

### Retry Logic

The Smart Orchestrator implements:
- Max 3 retries per step
- Confidence threshold: 0.5
- Progressive tightening on QA failures
- Partial result acceptance after max retries

### Stale Detection

| State | Heartbeat Age | Description |
|-------|---------------|-------------|
| Healthy | < 2 min | Normal operation |
| Stale | 2-5 min | May need attention |
| Frozen | > 5 min | Likely stuck |
| Dead | > 5 min + failures | Process terminated |

## Performance Optimization

### Learned Progress Estimation

After workflow completion, timing statistics are updated:
- Average batch duration
- Per-step durations
- Finalization time

These enable more accurate ETA predictions on subsequent runs.

### Parallelization

- Graphify code graph: 5 concurrent LLM calls
- Persistence: 10 concurrent entity writes
- Content Validation: 3+ concurrent calls

## File Locations

### Backend
```
integrations/semantic-analysis/
├── src/
│   ├── agents/wave-controller.ts          # Runs the four waves
│   ├── agents/wave1-project-agent.ts      # Project and components
│   ├── agents/wave2-component-agent.ts    # Subcomponents
│   ├── agents/wave3-detail-agent.ts       # Details
│   └── agents/insight-generation-agent.ts # Insight documents and diagrams
└── config/
    └── component-manifest.yaml            # Component hierarchy
```

### Frontend
```
integrations/system-health-dashboard/
├── server.js                    # API endpoints
└── src/
    ├── store/slices/ukbSlice.ts
    ├── store/middleware/healthRefreshMiddleware.ts
    └── components/
        ├── ukb-workflow-modal.tsx
        └── workflow/
            ├── multi-agent-graph.tsx
            ├── constants.ts
            └── trace-modal.tsx
```

### Runtime Data
```
~/.coding/data/<scope>/var/workflow/
├── workflow-progress.json       # Active workflow state
├── workflow-abort.json          # Abort signal
├── batch-checkpoints.json       # Batch progress
└── workflow-<id>.pid            # Process ID tracking
```

## See Also

- [Getting Started](../getting-started.md) - Initial setup guide
- [Troubleshooting](../troubleshooting.md) - Common issues and solutions
- [System Overview](../system-overview.md) - High-level architecture
