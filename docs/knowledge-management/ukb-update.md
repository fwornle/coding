# Update the Knowledge Base

Sessions feed the knowledge base by themselves. The **wave analysis** adds the big picture: it studies
the whole repo in four waves (project, components, details, insights).

## Start it

```bash
semantic workflow run wave-analysis --team coding           # production run
semantic workflow run wave-analysis --team coding --debug   # mock LLM, single-step, writes nothing
```

Or ask in an agent chat: "ukb" starts the production run, "ukb debug" the debug run.

The command returns at once. The run continues in the background, in obs-api (`:12436`), for 45–75
minutes. One analysis runs at a time.

## Follow it

```bash
semantic workflow status
```

The **UKB Workflows** card on the Health tab of the dashboard (`http://localhost:3032`) shows each
step live, the trace of every model call, and past runs.

## Cancel it

Use **Cancel Workflow** in the dashboard, or:

```bash
curl -X POST localhost:12436/api/workflows/cancel
```

The run stops at its next step boundary.

## See the result

```bash
vkb
```

More: [Building the Knowledge](../../docs-content/guides/knowledge-workflows.md) ·
[View the Knowledge Base](vkb-visualize.md)
