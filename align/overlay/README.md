# align

Compares Confluence pages, knowledge packs, MkDocs pages and source code with each other and
reports where they disagree. Each finding gives:

- a verbatim quote from both sides, with links;
- which side the evidence supports;
- the change it proposes.

Accepted findings are carried out as configured: a pull request, an issue, a Confluence comment
or edit, or a change request for the owner.

No source is the master. A pack can be better than its Confluence page, and a disagreement with
the code can be a bug in the code.

This package is generated from the coding repo (`scripts/align/extract.mjs`, `align/manifest.yaml`).
Do not edit it by hand: `EXTRACTED.json` names the commit it came from.

## Install

Needs Node 18 or newer and no npm dependencies.

```bash
npm install -g ./align-<version>.tgz      # or: npm install -g <path to this directory>
align doctor                              # the install check
```

What else is needed depends on the config. `align doctor -c align.yaml` checks it:

| For | Needs |
|---|---|
| Confluence sources, and the `comment` / `edit` actions | `confcli` (rapid-toolkit, `tools/confcli`) with `CONFLUENCE_URL` and a token; `comment` needs a confcli that has the `comment` command |
| Pack, MkDocs and code sources | `git`, and a checkout of each repo |
| The `pull-request`, `draft-pr` and `issue` actions | `gh`, logged in to the repo's host (`gh auth login --hostname <host>`) |
| `align check` with a model | rapid-llm-proxy (`RAPID_LLM_PROXY_URL`, default `http://localhost:12435`). Without it, the agent running the skill does the judging (`--emit-prompts` / `--answers`) |
| Reviewing in a shared KB instead of the local store | a knowledge base on km-core 0.2.3 or newer (0.2.4 for outcomes and the config button, 0.2.5 for withdrawing resolved findings), as `kb.url` |

## The skill

`skills/align/SKILL.md` tells an agent how to use `align`. In rapid-toolkit the skill sits with
the others, at `.agents/skills/align/`, in the `source-alignment` plugin. For Claude Code, link it
into your skills:

```bash
mkdir -p ~/.claude/skills && ln -s "$(npm root -g)/align/skills/align" ~/.claude/skills/align
```

## Use

```bash
cp "$(npm root -g)/align/config/align.example.yaml" align.yaml   # then edit it
align validate -c align.yaml
align snapshot -c align.yaml      # every source at a pinned version
align check -c align.yaml         # judge; only what changed since the last run
align report -c align.yaml        # findings grouped by the source to change
```

To review, run `align submit` and then `align ui`. The page opens in your browser.

Without a KB, the review is stored in `<workdir>/review.json`. If you have a KB:

1. `align submit` sends the findings to the KB.
2. Review them in its viewer (Changes → Sources).
3. Run `align apply --dry-run` to see what accepting them will do.
4. Run `align apply` to carry it out.

Accepting a finding in the viewer only records the decision. The pull request, issue or comment
comes from `align apply`, on the machine that has the credentials.

The skill file covers every command.

## Tests

```bash
npm test
```
