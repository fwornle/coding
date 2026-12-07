# {{SITE_NAME}}

{{SITE_DESCRIPTION}}

## Working on the docs

```bash
make serve        # creates .venv on first run; http://127.0.0.1:8000 with live reload
make check        # structure tests + Mermaid parse + strict build
```

- **Tiered pages**: the page under `docs/` holds the Quick tab; its Deep Dive tab is a
  one-line include of `docs/_tiers/<same path>.deep.md`. Labels must be exactly
  `⚡ Quick (~3 min)` and `📚 Deep Dive (full)`; no heading text may appear in both
  tiers of one page. `tests/test_docs_tiers.py` enforces it.
- **Collapsible insets**: `??? background "Background: X"` (what a tool is) and
  `??? excursion "Excursion: X (about N minutes)"` (how a mechanism works).
- **Hover glossary**: `includes/abbreviations.md`, appended to every page.
- **Deck**: `docs/presentation.html`, linked from the header. Slides marked
  `data-short` form the *Essential* view; the button toggles Essential / Full.

Generated from the `doc-site` scaffold in the `coding` repo.
