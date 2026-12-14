# Source Alignment

`glass align` compares Confluence pages, knowledge-pack documents, MkDocs pages and source code,
and reports where they disagree. No source counts as the master: a pack can be better than its
Confluence page, and a disagreement with the code can be a bug in the code. Each finding gives:

- a verbatim quote from both sides, with links;
- which side the evidence supports, or "undecided";
- the change it proposes.

It is the same tool as the standalone `align` package; in glass it runs as `glass align …`.

## Steps

```sh
glass align doctor -c align.yaml     # what this config needs: git, confcli, gh logins, the LLM proxy
glass align snapshot -c align.yaml   # every source at a pinned version
glass align check -c align.yaml      # judge: two readings per finding; only what changed since the last run
glass align submit -c align.yaml     # put the findings up for review
glass align ui -c align.yaml         # review them in the browser
glass align apply -c align.yaml --dry-run   # what accepting them will do
glass align apply -c align.yaml      # do it: pull requests, issues, Confluence comments or edits
```

Without `kb.url` in the config, the review is stored next to the runs in `review.json`, and
`glass align ui` serves it. Accepting a finding only records the decision. `glass align apply`
carries it out, on your machine, with your credentials.

## Judging without a model proxy

`glass align check` calls the model through an LLM proxy when one answers. Without one,
`--emit-prompts prompts.json` writes the prompts the run needs, and the agent you run answers
them. `--answers answers.json` then replays the run with those answers.

## How good the findings are

`glass align stats` reports precision: the share of decided findings that reviewers accepted.
It is broken down by kind, by whether the two readings agreed, and by what the verdict rests on.
