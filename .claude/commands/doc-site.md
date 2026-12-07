---
name: doc-site
description: Produce an online documentation / concept study / design site in our house style — MkDocs Material with System/Light/Dark toggle, Quick (~3 min) / Deep Dive tabs on every long page, collapsible Background and Excursion insets for technology background that would bloat the main text, hover glossary, and an HTML overview presentation in the header with an Essential/Full switch. Use whenever the user asks for "an online documentation", "a docs site", "a concept study", "a design/architecture write-up as a site", "MkDocs docs in our style", or "docs like the on-prem LLM cluster site".
argument-hint: <topic or source material> [target dir] [--repo owner/name] [--private]
---

# doc-site — online documentation in our house style

The reference implementation is the on-prem LLM cluster site
(`~/Agentic/_work/onprem-llm-cluster`, published at
datapro-onprem-llm-cluster.pages.bmw.ghe.com). When in doubt about tone, depth or
layout, read a page there (`docs/index.md`, `docs/architecture.md` +
`docs/_tiers/architecture.deep.md`, `docs/presentation.html`).

The scaffold lives in this repo: `$CODING_REPO/templates/doc-site/`, instantiated by
`$CODING_REPO/scripts/doc-site-init.sh`. Improve the scaffold there — never fork a
copy of it with a new name.

## 1. What the reader gets (the style contract)

| Element | How it is built | Rule |
| --- | --- | --- |
| **Theme toggle** System → Light → Dark | Material palette with three entries (in the scaffold's `mkdocs.yml`) | Every custom colour is a CSS token redefined under `[data-md-color-scheme="slate"]` |
| **Quick / Deep Dive tabs** | Page holds `=== "⚡ Quick (~3 min)"` (indented content) and `=== "📚 Deep Dive (full)"` whose body is ONE line: `--8<-- "_tiers/<path>.deep.md"` | Labels byte-identical everywhere (`content.tabs.link` syncs by label). No heading text in both tiers of a page. The partial is NOT indented |
| **Background inset** | `??? background "Background: <tool/technique>"` | What a thing *is*, for a newcomer: 1–3 short paragraphs + optionally a table. Collapsed |
| **Excursion inset** | `??? excursion "Excursion: <mechanism> (about N minutes)"` | How something *works*, worked through. Collapsed. Says its reading time |
| **Hover glossary** | `includes/abbreviations.md` (`*[TERM]: one sentence`) auto-appended to every page | Every acronym used anywhere gets an entry; long form in `docs/basics/glossary.md` |
| **Overview deck** | `docs/presentation.html` + `docs/deck/{deck.css,deck.js}`, header button via `docs/javascripts/header-links.js` | Slides with `data-short` form the **Essential** view; button toggles Essential / Full; own System/Light/Dark; keys ←/→, `f` fullscreen |
| **Diagrams** | ` ```mermaid ` fences (`flowchart TD` preferred); proportions as HTML figures (`.ds-fig`, `.ds-row/.ds-strip/.ds-seg`, `.ds-kpis`, `.ds-stack/.ds-layer`) from `stylesheets/site.css` | No `;` inside Mermaid labels. No ASCII art. Invoke the `documentation-style` skill before diagram work |

## 2. Workflow

1. **Understand the source.** Read the material (PDF → `pdftotext -layout`, URLs, repos).
   Write down: audience, the decision/question the site answers, constraints, numbers.
2. **Scaffold.**
   ```bash
   $CODING_REPO/scripts/doc-site-init.sh <dir> --name "<Site name>" \
     --description "<one sentence: what this site answers>" \
     [--repo-url https://github.com/<owner>/<repo>] [--mark <2-4 letters>] [--primary indigo]
   cd <dir> && git init -b main
   ```
   It refuses a non-empty target. Delete `docs/example.md` + `docs/_tiers/example.deep.md`
   and their nav entry once real pages exist.
3. **Design the nav before writing.** Sections in reading order, each with a comment
   in `mkdocs.yml` saying *why it is here*. Typical shape:
   `Home` → `Start here` (basics for a newcomer, who-does-what, glossary) →
   domain sections (architecture, components, options compared) →
   `Delivery` / `Organisation` (roadmap, rollout, KPIs) → `Open items`.
   Every page MUST be in the nav (a test enforces it; MkDocs only logs it at INFO).
4. **Write Home first** (`docs/index.md`), in this order:
   H1 + one paragraph of scope · `!!! tip` boxes pointing newcomers to Start here ·
   **"The setup in one table"** · **"The answer in five sentences"** (numbered, each
   ending with a link to the page that proves it) · **"The target picture"** (one
   Mermaid diagram) · **"How to read this site"** (table: *If you want to know… | Read*) ·
   `!!! info "Status and method"` (date, sources, which figures are estimates).
5. **Write each long page as a tiered shell** (`docs/<page>.md`): H1, one or two
   sentences of shared context, then the two tabs. The Quick tier must stand alone:
   the decision, the picture, a "Decision | Because" table, a short numbered flow.
   The Deep Dive partial (`docs/_tiers/<page>.deep.md`, unindented) has numbered H2s
   (`## 1. Context`, `## 2. …`), the mechanism, the numbers, alternatives considered,
   sources. Short pages (glossary, open items) need no tiers.
6. **Push technology background into insets.** Whenever a paragraph would explain
   what Kubernetes/Slurm/LoRA/… *is*, it goes in a `??? background` box right after
   the sentence that needs it. Mechanism walk-throughs go in `??? excursion`. A box
   reused on several pages goes in `docs/_tiers/excursions/<name>.md` and is included
   with `--8<--` (indent the include line to the box's position).
7. **Build the deck** (`docs/presentation.html`): 8–14 slides, 5–7 marked `data-short`
   (title, problem, target picture, key decisions, roadmap, asks). Slide titles state
   the conclusion. Diagrams as inline SVG using the classes in `deck.css`
   (`.box.blue/.teal/.sand/.green/.red`, `.ln`, markers `#a-line/#a-blue/...`);
   keep one colour meaning per deck and say it in a comment. The slide counter
   and the Essential count are computed by `deck.js`; do not hand-maintain them.
8. **Glossary pass.** `grep -ohE '\b[A-Z][A-Z0-9/]{1,7}\b' docs -r | sort | uniq -c | sort -rn`
   and add every real acronym to `includes/abbreviations.md` and `docs/basics/glossary.md`.

## 3. Writing rules

- Plain, declarative, short sentences. State the answer first, then the reason.
- Numbers carry units and a source or the label **estimate**. Never invent a measurement.
- Tables for comparisons and decisions; prose for arguments; lists for sequences.
- Each page links to the pages that prove its claims; no orphan claims.
- No marketing words ("seamless", "cutting-edge"). No emojis outside the tier labels.
- Headings are statements or nouns, never "Introduction"/"Overview" twice on one page.
- Mermaid: `<br/>` for line breaks, `<i>…</i>` for sub-labels, quote every label, no `;` —
  and that includes HTML entities: `&gt;` / `&amp;` contain a `;`. Write "over 80 %", not `&gt;80 %`.
  Avoid back-edges into an earlier subgraph (e.g. vehicle → fleet); they make the layout sprawl.
  Say "triggers feed the next loop" in a label instead.
- **Links inside a `_tiers/` partial resolve relative to the SHELL page**, not the partial:
  in `docs/_tiers/architecture.deep.md` (shell `docs/architecture.md`) write `compute.md`,
  not `../compute.md`. `--strict` catches it; get it right first time.

## 4. Verify (mandatory before reporting done)

```bash
make check            # pytest tier/nav rules + Mermaid parser + mkdocs build --strict
make serve PORT=8000  # live reload; run in the background for the user (needs Python ≥ 3.10; the Makefile picks one)
```

Then check the rendered site with **gsd-browser** (never infer from source):

```bash
$CODING_REPO/bin/gsd-browser navigate "http://127.0.0.1:8000/"
gsd-browser eval 'document.querySelectorAll(".mermaid svg").length'          # diagrams rendered
gsd-browser eval 'document.querySelectorAll("details.background, details.excursion").length'
gsd-browser eval 'document.querySelector("#ds-presentation-link")?.href'      # deck button present
gsd-browser navigate "http://127.0.0.1:8000/presentation.html"
gsd-browser eval '(()=>{document.getElementById("mode").click();return document.getElementById("count").textContent})()'  # Essential count
gsd-browser screenshot --output /tmp/<site>-home.png --format png
```

Material renders Mermaid into a **closed shadow root**: `.mermaid svg` is always 0. Measure
`[...document.querySelectorAll(".mermaid")].map(e=>e.offsetHeight)` instead (0 = hidden tab or
not rendered) and look at a screenshot. Check at least: a tiered page in both tabs, one inset opened, dark mode
(`document.body.setAttribute("data-md-color-scheme","slate")`), the deck in Essential and Full.

## 5. Publishing

- **Private repo, local serving** (default for personal/confidential studies):
  `gh repo create <owner>/<name> --private --source . --push`. No GitHub Actions and no
  Pages — a Pages site on a personal github.com account is public even for a private repo.
  Serve with `make serve` (background) and give the user the URL.
- **Org GHE with Pages**: copy the workflow from the reference repo
  (`.github/workflows/docs.yml`: pytest + Mermaid check + strict build + deploy).
- Commit with conventional messages (`docs: …`). Never commit `site/`, `.venv/`, `node_modules/`.
