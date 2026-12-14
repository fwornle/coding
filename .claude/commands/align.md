---
name: align
description: Compare Confluence pages, knowledge-pack documents, MkDocs pages and source code with each other and report where they disagree — verbatim quotes on both sides with links, which side the evidence supports, and a proposed change per source. Use when the user asks whether documentation, a knowledge pack and the code are consistent, wants doc drift or contradictions found, or wants change requests for Confluence, a pack or the code. Works without coding installed (the agent answers the prompts itself).
---

# /align

`align` (`bin/align`, code in `lib/align/`) reads several sources at pinned versions and lists
what disagrees. No source is the master: a pack can be better than its Confluence page, and a
contradiction with the code can be a code bug. Each finding quotes both sides verbatim, says
which side the evidence supports (or "undecided"), and proposes a change to the side that should
move. Plan and decisions: `.planning/source-alignment.md`.

## Commands

| Step | Command |
|---|---|
| Check the config | `align validate -c align.yaml` |
| Fetch every source at a version (Confluence via `confcli`, git sources at a commit) | `align snapshot -c align.yaml` |
| Judge (two readings per finding, sides swapped) | `align check -c align.yaml` |
| Read the result, grouped by the source to change | `align report -c align.yaml [--json]` |
| Put the findings up for review in a KB (held changesets, kind `source-edit`) | `align submit -c align.yaml [--dry-run]` |
| Accepted findings → one change-request file per source | `align export -c align.yaml [--out <dir>]` |

Results land in `<workdir>/runs/<run>/` (`findings.json`, `report.md`). A run compares itself
with the previous one: findings are `new`, `still-open`, or listed as `resolved`.

## Review (when a KB is there)

With `kb.url` set (a km-core API ≥ 0.2.3 with a curation gate: obs-api `:12436`, OKM `:8090`),
`align submit` turns each finding into one held changeset of kind `source-edit`. The viewer's
**Changes** view shows them under **Sources**: both quotes with links and lines, the verdict,
and each proposed edit as a diff with what accepting it will do. A finding is submitted once,
so a rejected one is not raised again. Accepting changes nothing in the graph; `align export`
writes the accepted ones as change requests per source (the appliers that carry them out are A3).

## The config (`align.yaml`)

`sources` (kind `confluence` with `pages`/`roots`, or `pack` / `mkdocs` / `code` with `repo`,
`ref`, `include` globs), `checks` (which source is read against which), `precedence` (which
side a proposal changes when the judge cannot tell — it never hides a finding), `actions` (what
accepting a finding does per source kind: `edit`, `comment`, `change-request`, `pull-request`,
`issue`, `draft-pr`, `none`), `judge` (`process`, `complexity`, `readings: 1|2`). The comment
block at the top of `lib/align/config.mjs` is the reference; `config/align.example.yaml` is a
starting point.

## Without the LLM proxy (no coding on this machine)

`align check` needs rapid-llm-proxy for its model calls. Without it, you are the judge:

1. `align check -c align.yaml --emit-prompts prompts.json` writes the prompts the run needs.
2. Answer each prompt exactly as its system message asks (JSON only) into
   `answers.json` as `{ "<key>": "<your answer>" }`.
3. `align check -c align.yaml --answers answers.json` replays the run with your answers.
   With `readings: 2` this takes two rounds: the second reading's prompts only exist once the
   first reading's answers are in, so repeat steps 1–3 until no prompts are emitted.

## Reading a finding

- `quoteVerified: false` — the quote was not found verbatim in the source: check it by hand.
- `readings.agree: false` — the second reading saw it differently; the side is left undecided.
- `dismissed: true` — the second reading found no real disagreement; it is not in the report.
- `supports.by: precedence` — the judge could not tell; the direction comes from `precedence`.

Do not apply a proposal on your own. Show the user the finding with both quotes and links, and
let them decide.
