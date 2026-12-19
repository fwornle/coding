## The config (`align.yaml`)

| Key | What |
|---|---|
| `sources` | kind `confluence` (`pages` / `roots`, read through `confcli`), or `pack` / `mkdocs` / `code` (`repo`, `ref`, `include` globs). Use `ref: origin/main`: a local branch behind its origin is judged as it is, and `align doctor` warns about it |
| `checks` | which source is read against which (`target`, `against`) |
| `precedence` | which side a proposal changes when the judge cannot tell; it never hides a finding |
| `actions` | what accepting a finding does, per source kind and finding kind: `edit`, `comment`, `change-request`, `pull-request`, `draft-pr`, `issue`, `none` |
| `judge` | `process` (the proxy route, `bg-source-alignment`), `complexity`, `readings: 1 \| 2` |
| `kb` | `url`: a km-core KB (obs-api `:12436`, OKM `:8090`); without it, the local review store |

`config/align.example.yaml` is a starting point; the comment block in `lib/align/config.mjs` is
the reference.

## A finding

Each finding names:
- its kind: `contradiction`, `outdated`, `missing-here`, `only-here` or `code-finding`;
- its topic;
- both sides, each with a locator (page id and version, or repo@commit:path:lines), a link and a
  verbatim quote. `quoteVerified: false` means the quote was not found word for word.
- the verdict: which side, why, and on what it rests (`judge`, `one-reading`, `precedence`);
- the second reading, and whether it agrees;
- one proposal per side that should change.

A second reading that finds no real disagreement dismisses the finding.

## Runs are incremental, and findings keep their identity

- **Incremental.** Each target is judged together with the context retrieved for it, and that
  pair has a key. The key covers both texts' content hashes, the context picked, the judge
  settings and the prompt code. A pair whose key has not changed reuses its stored answers
  (re-parsed, so `precedence` and `actions` changes still apply). `--full` asks everything again.
- **Identity.** A fresh judgment words its quotes differently, so a finding's raw id
  (`rawId`, a hash of the quotes) changes from run to run. A finding whose `rawId` was seen
  before keeps its earlier id. Otherwise the judge is asked whether it covers an open earlier
  finding of the same kind on the same pair of items. If so, it takes that id, and further
  earlier findings it covers are listed in `covers`.
- **Resolved findings leave the review.** Earlier findings that are neither found again nor
  covered are resolved. `align submit` withdraws them from the review queue (`discarded`, with
  the reason; km-core ≥ 0.2.5), which is not a rejection. `--previous <run>` compares with a
  run other than the latest.

## Review and apply

`align submit` turns each live finding into a held changeset of kind `source-edit`, once: a
rejected finding is not raised again. Review it in the viewer's Changes view → **Sources**, or
with `align ui`. Accepting records the decision only.

`align apply` carries out accepted findings with the action configured **now**: the ⚙ in the
Changes view saves it in the KB, where it wins over `align.yaml`. `align config --pull` writes the
KB's actions into `align.yaml`. The actions:

| Action | What happens |
|---|---|
| `comment` | a footer comment on the Confluence page, with both quotes (`confcli comment`) |
| `edit` | the text replaced in the page's storage XHTML (`confcli update`); fails if formatting runs through it |
| `pull-request` / `draft-pr` | one branch per source from `origin/<base>`, the edits placed, one PR |
| `issue` | one issue per finding (`gh issue create`) |
| `change-request` | appended to `<workdir>/exports/<date>/<source>.md` for the owner |
| `none` | recorded as skipped |

An edit that cannot be placed fails with the reason and is listed in the PR body for doing by
hand; it never switches to another action. An addition with nothing to anchor to (a
`missing-here` finding) goes at the end of the file. Each outcome is recorded on the changeset and
in `<workdir>/applied.json`. Done and skipped edits never run again; failed ones only with
`--retry`. **Run `--dry-run` first**: what `apply` does is visible to other people.

## Without the LLM proxy

`align check --emit-prompts prompts.json` writes the prompts the run needs. The agent running the
`/align` skill answers them into `answers.json`, and `align check --answers answers.json` replays
the run. With `readings: 2` this takes two rounds.

## How good are the findings

`align stats` reports precision = accepted / (accepted + rejected). Held findings aren't
counted yet, and withdrawn ones never are. It is broken down by kind, by whether the two readings
agreed, by the verdict's basis, and by whether both quotes were found verbatim. The **Align N**
count in the dashboard's Health header shows the same per KB.

## Deployments

The source is coding (`lib/align/`). The other deployments are generated from it, so a fix goes
into coding:

| Where | How |
|---|---|
| Standalone package | `node scripts/align/extract.mjs --out <dir> [--pack]` (`align/manifest.yaml`). The build checks that imports are closed and that nothing imports an npm package. It then runs the install check: the shipped tests, `npm pack`, a global install, and `align help` and `align doctor` from the installed command. `--check <dir>` reports drift |
| rapid-toolkit | `extract.mjs --target rapid-toolkit --publish <checkout>` opens a PR with `tools/align/`, `.agents/skills/align/SKILL.md` (rapid-toolkit's frontmatter) and `.wiki/tools/align.md`. The plugin `source-alignment` was created once and belongs to rapid-toolkit |
| glass | the align files and the review page are listed in `glass/manifest.yaml`; `glass align …` runs the same CLI |
| coding | `bin/align`; `install.sh` builds the review page (`integrations/unified-viewer/dist-align`) |

Plan and decisions: `.planning/source-alignment.md`.
