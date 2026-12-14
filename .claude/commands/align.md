---
name: align
description: Compare Confluence pages, knowledge-pack documents, MkDocs pages and source code with each other and report where they disagree — verbatim quotes on both sides with links, which side the evidence supports, and a proposed change per source. Use when the user asks whether documentation, a knowledge pack and the code are consistent, wants doc drift or contradictions found, or wants change requests for Confluence, a pack or the code. Works without coding installed (the agent answers the prompts itself).
---

# /align

`align` (`bin/align`, code in `lib/align/`) reads several sources at pinned versions and lists
what disagrees. No source is the master: a pack can be better than its Confluence page, and a
contradiction with the code can be a code bug. Each finding quotes both sides verbatim, says
which side the evidence supports (or "undecided"), and proposes a change to the side that should
move. Plan and decisions: `.planning/source-alignment.md` in the coding repo. Without coding,
`align` is the standalone package (extracted from coding by `scripts/align/extract.mjs`; its
README says how to install it and this skill).
In glass, every `align …` command below is `glass align …`; `glass skills install` makes this
skill visible to claude, copilot, opencode and pi.

## Commands

| Step | Command |
|---|---|
| Install check: tools, logins, sources up to date, LLM proxy, KB version | `align doctor [-c align.yaml]` |
| Check the config | `align validate -c align.yaml` |
| Fetch every source at a version (Confluence via `confcli`, git sources at a commit) | `align snapshot -c align.yaml` |
| Judge (two readings per finding, sides swapped); only what changed since the last run | `align check -c align.yaml [--full]` |
| Read the result, grouped by the source to change | `align report -c align.yaml [--json]` |
| Put the findings up for review (held changesets, kind `source-edit`): in the KB, or in the local review store without one | `align submit -c align.yaml [--dry-run]` |
| Review in the browser: the Changes view, opened on Sources | `align ui -c align.yaml [--local] [--no-open]` |
| Carry out accepted findings as configured (PR, issue, Confluence comment/edit, change request) | `align apply -c align.yaml [--dry-run] [--source <id>] [--retry]` |
| The actions in force; sync them with the KB's config button | `align config -c align.yaml [--pull \| --push]` |
| Precision from the reviewers' accept/reject | `align stats -c align.yaml [--json]` |
| Accepted findings → one change-request file per source | `align export -c align.yaml [--out <dir>]` |

Results land in `<workdir>/runs/<run>/` (`findings.json`, `report.md`). A run compares itself
with the previous one: findings are `new`, `still-open`, or listed as `resolved`.

A finding keeps its id across runs, even when the judge words it differently:
- A finding whose quotes hash the same as before (`rawId`) carries the earlier id.
- Otherwise the judge is asked whether it covers an open earlier finding of the same kind on the
  same pair of items. If so, it takes that id; further earlier findings it covers are listed in
  `covers`.

`align submit` withdraws held findings that the run reports as resolved or covered (km-core
≥ 0.2.5). They become `discarded` with the reason, which is not a rejection, so precision is
unaffected. `--previous <run>` compares with a run other than the latest, for example the one
whose findings the KB holds.

`align check` is incremental. Each target is judged together with the context retrieved for it,
and that pair has a key. The key covers both texts (content hashes), which context items were
picked, the judge settings and the prompt code. A target whose key matches the last run is not
sent to the model again: the stored answers are parsed anew, so `precedence` and `actions`
changes still apply. Targets with a failed call are always asked again. Each finding records
what it depends on in `dependsOn`: the unit key and the hashes of both sides. `--full`
re-judges everything, for example to sample the judge's stability again.

## Review without a KB (`align ui`)

Without `kb.url`, `submit`, `apply`, `stats` and `config` use a local review store,
`<workdir>/review.json`. It has the same changesets API as a KB, and every finding is held.
`align ui` serves the viewer's Changes view on this machine and opens it in the browser:
- with `kb.url`, against that KB, so you see the same queue as its viewer;
- otherwise, or with `--local`, against the local store.

A second `align ui` for the same workdir finds the running page (`<workdir>/ui.json`) and only
opens the browser.

## Review (when a KB is there)

With `kb.url` set (a km-core API ≥ 0.2.3 with a curation gate: obs-api `:12436`, OKM `:8090`),
`align submit` turns each finding into one held changeset of kind `source-edit`. The viewer's
**Changes** view shows them under **Sources**: both quotes with links and lines, the verdict,
and each proposed edit as a diff with what accepting it will do. A finding is submitted once,
so a rejected one is not raised again. Accepting changes nothing in the graph.

## Carrying out accepted findings (`align apply`)

`align apply` runs where the credentials are (confcli's token, git push rights, `gh` login),
never in the KB. Per accepted edit it runs the action configured **now**:

| Action | What happens |
|---|---|
| `comment` | footer comment on the Confluence page with both quotes (`confcli comment`) |
| `edit` | the text replaced in the page's storage XHTML (`confcli update`); fails if formatting runs through the text |
| `pull-request` / `draft-pr` | one branch per source from `base` (default origin's HEAD), the edits applied, one PR |
| `issue` | one issue per finding in the source's repo (`gh issue create`) |
| `change-request` | appended to `<workdir>/exports/<date>/<source>.md` for the owner |
| `none` | recorded as skipped |

An edit that cannot be placed (the quote is no longer in the file or page) is recorded as
**failed** with the reason, and listed in the PR body for doing by hand. The applier never
switches to another action on its own. Each outcome is recorded on the changeset (km-core
≥ 0.2.4), so the viewer shows the link or the error, and in `<workdir>/applied.json`. Done and
skipped edits never run again; failed ones only with `--retry`.

**Always run `align apply --dry-run` first and show the user the list.** Opening PRs, issues and
Confluence comments is visible to other people: run it for real only when the user says so.

## How good are the findings (`align stats`)

Precision = accepted / (accepted + rejected). Held findings aren't counted yet; discarded ones
never are. `align stats` breaks it down:
- by kind;
- by whether the two readings agreed;
- by the verdict's basis (judge, one reading, precedence);
- by whether both quotes were found verbatim.

It also counts accepted edits by outcome (done / failed / skipped / waiting for `align apply`).
With coding, the health dashboard's **Align N** chip shows how many findings are held in the coding KB, with
precision in its tooltip. It turns amber when an accepted edit failed, and links to the Changes
view opened on Sources (`?mode=changes&scope=sources`). When a group's precision is low, for
example findings whose readings differ, that is the group to read more sceptically.

## Which action (the config button)

`actions` in align.yaml is the default. The cogwheel (⚙) in the viewer's Changes view, at the right of the toolbar beside Select all,
saves the same map in the KB, and the KB's copy wins while it exists (km-core ≥ 0.2.4).
`align config` shows which is in force; `--pull` writes the KB's into align.yaml (only the
`actions:` block changes), `--push` sends align.yaml's to the KB. `align export` still writes
every accepted finding as change requests, whatever its action.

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
