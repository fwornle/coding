# Knowledge Management

coding keeps what it learns about a project in a knowledge graph, and puts the most relevant parts
into your next prompt.

## How knowledge gets in

| Path | When | What it adds |
|---|---|---|
| **Online learning** | automatically, in every session | observations, distilled into digests and insights |
| **Wave analysis** | on demand, 45–75 minutes in the background | the structure of the repo (project, components, details) and an insight document for each |

```bash
semantic workflow run wave-analysis --team coding
```

See [Update the Knowledge Base](ukb-update.md).

## How to read it

```bash
vkb                                  # open the graph in the browser
kb search "authentication pattern"   # search from the shell
kb get <id>                          # one entity, with provenance and relations
```

See [View the Knowledge Base](vkb-visualize.md).

## Where it lives

obs-api (`:12436`, on your machine) holds the live store and is its only writer. The knowledge of
each project is exported to that project's own learning checkout, `<repo>/.coding/kb/`, and shared
with git: commits are local and automatic, and `coding sync --push` sends them.

## More

- [The Knowledge Bases](../../docs-content/knowledge-bases/index.md): what they hold, in detail
- [Building the Knowledge](../../docs-content/guides/knowledge-workflows.md): the four waves
- [Ontology](ontology.md): the classes of the graph
- [Knowledge sharing](../architecture/knowledge-sharing.md): what travels between machines
