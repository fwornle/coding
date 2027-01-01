# View the Knowledge Base

```bash
vkb              # the coding knowledge:      http://127.0.0.1:3032/viewer/coding
vkb okb          # the operational knowledge: http://127.0.0.1:3032/viewer/okb
vkb --no-open    # print the URL only
```

The `coding-services` container serves the viewer; obs-api (`:12436`) on your machine serves the
data. `vkb` needs the `knowledge` feature (`coding-features status`).

## If it does not open

```bash
curl -sI http://localhost:3032/viewer/coding | head -1   # does the container serve the viewer?
curl -s http://localhost:12436/health                    # does obs-api answer?
```

More: [every panel, with screenshots](../../docs-content/guides/vkb-visualization.md) ·
[reading the graph](../../docs-content/guides/viewer-detail-levels.md) ·
[the operational knowledge base](../../docs-content/knowledge-bases/vokb.md)
