---
type: tool
tags: [confluence, knowledge-pack, documentation, consistency, cli, review]
sources: [tools/align/]
last_updated: {{date}}
confidence: high
---

# align

Node CLI (no npm dependencies) that compares Confluence pages, knowledge-pack documents, MkDocs
pages and source code, and reports where they disagree. Each finding gives:
- a verbatim quote from both sides, with links;
- which side the evidence supports;
- a proposed change.

`align ui` opens a review page in the browser. Accepted findings are carried out by
`align apply`: a pull request, an issue, a Confluence comment or edit, or a change request.

**Generated, not edited here.** `tools/align/` and `.agents/skills/align/` are extracted from the
coding repo (`scripts/align/extract.mjs`). `tools/align/EXTRACTED.json` names the commit. Send
changes there; a hand edit here is overwritten by the next publish. This page is generated too.

## Commands

| Command | What |
|---|---|
| `align doctor [-c align.yaml]` | install check: node, git, confcli, gh logins, sources up to date, LLM proxy, KB |
| `align snapshot` / `check` / `report` | fetch the sources at a version, judge (two readings, incremental), read the findings |
| `align submit` / `ui` | put the findings up for review (a KB, or `<workdir>/review.json`) and open the review page |
| `align apply [--dry-run]` | carry out accepted findings as configured |
| `align stats` / `config` | precision from accept/reject; the actions in force |

## Key Gotchas

- **Accepting only records the decision.** The PR, issue or comment comes from `align apply`, on
  the machine with the credentials. Run `--dry-run` first: what it does is visible to others.
- **Not a Python tool.** Install it with `npm install -g ./tools/align`; `bash tools/setup.sh`
  does this when Node is there.
- **Without rapid-llm-proxy**, `align check --emit-prompts` / `--answers` lets the agent that
  runs the skill do the judging.
- **A source checkout behind its origin** is judged as it is: `align doctor` warns, and
  `ref: origin/main` avoids it.

## Relationships

- used_by::`align`
- depends_on::[[tools/confcli]]

## Sources

- `integrations/rapid-toolkit/tools/align/README.md`
- `integrations/rapid-toolkit/.agents/skills/align/SKILL.md`

<!-- align {{version}} -->
