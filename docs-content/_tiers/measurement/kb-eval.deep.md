This page explains every number on the **Knowledge-base evaluation gate** card
(**[http://localhost:3032](http://localhost:3032) → Performance → Benchmarks**), assuming no prior
knowledge. Each screenshot shows the card with the tooltip for the number being explained; the
tooltip text is the same as the prose here.

![The Knowledge-base evaluation gate card — Coding KB and OKB side by side](../images/measurement-kb-eval-card.png)

The card has a header and two panels, **Coding KB** (the coding knowledge, served by obs-api) and
**OKB** (the operational knowledge, served by the OKM server). Each panel has a one-line summary
of its scenario set, a table of runs, and a list of gate verdicts.

---

## What is being tested

An agent that asks the KB a question needs specific facts back — a file name, a root cause, a
setting. The evaluation checks that those facts *come back*, and that they keep coming back after
the KB changes.

### A scenario

Each test case is a **scenario** with three parts. A real one from the OKB set:

| Part | Value |
|------|-------|
| **Question** | *"Since we moved the PROD cluster to Karpenter, our nodes are sitting mostly empty and costs have gone up. Why is utilisation so low and what can we do to pack workloads more tightly?"* |
| **Checklist** — facts a correct answer needs | `favours spreading pods for availability` · `Custom kube-scheduler` · `MostAllocated strategy` · `spec.schedulerName` |
| **Targets** — the KB entries holding those facts | two entity ids (a Decision and its incident) |

A checklist item is a plain-text or regular-expression match; a coding-KB item looks like
`{ "match": { "type": "regex", "value": "docker-compose\\.yml" }, "must": true }`.

### How one scenario is graded

1. **Search** the KB with the question, through the same access layer an agent's `kb_retrieve`
   uses (`lib/kb/access.mjs`), with a **3000-token budget**.
2. **Look** at what came back — in three different ways (the **Pass**, **Pack** and **Inject**
   columns below).
3. **Check** that every required checklist item matches. All found → the scenario passes that
   view. One missing → it fails.

No language model answers the question, and search runs **without its LLM relevance judge**:
with the judge on, two runs over the same KB disagreed on 5 of 60 scenarios. The gate often runs
with nobody at the keyboard and has to give the same verdict twice, so the score measures what
the KB holds and how hybrid search ranks it — nothing else.

Scenario sets live in `config/kb-eval/coding.json` and `config/kb-eval/okb.json`.

---

## The summary line: scenarios and "passing drafts discriminate"

![Hover on "84.5 % of passing drafts discriminate"](../images/measurement-kb-eval-discriminate.png)

**60 scenarios / 45 scenarios** — the size of each set.

**84.5 % / 97.8 % of passing drafts discriminate** — how the set was *chosen*, not how the KB is
doing. `kb-eval.mjs build` has an LLM draft candidate scenarios from KB entries, then filters
them:

| Step | Coding KB | OKB |
|------|----------:|----:|
| Drafted | 80 | 72 |
| − fail even with the full KB (unusable) | 8 | 26 |
| − answered by one `grep` of a question word (too easy) | 1 | 0 |
| **= passing drafts** | **71** | **46** |
| − pass even with their targets removed (*redundant*) | 11 | 1 |
| **= kept: they discriminate** | **60** | **45** |
| **kept ÷ passing drafts** | **60 / 71 = 84.5 %** | **45 / 46 = 97.8 %** |

A scenario **discriminates** when it passes with its targets and fails once they are removed —
the facts really come from those entries. A redundant scenario finds its facts somewhere else
too, so it could never notice those entries being damaged or deleted; it is not kept. Every
scenario in the set discriminates, which is what lets the gate see a regression at all.

---

## The table rows

![Hover on "Baseline"](../images/measurement-kb-eval-baseline.png)

**Baseline · *date*** — the committed reference run (`config/kb-eval/baselines/<kb>.json`,
written by `kb-eval.mjs baseline`). A baseline run also re-runs every scenario with its targets
removed, to prove it still discriminates. It is rewritten on purpose — when gating starts, when
the set is rebuilt, or when retrieval itself changes.

**Latest · *date*** — the most recent run of any kind (gate, weekly or manual), from
`~/.coding/data/<scope>/var/kb-eval/runs/`. The row is hidden while the baseline is itself the latest run — as on the
card above.

---

## Column by column

Every percentage is *the share of scenarios* for which something holds. Hover any percentage to
see its count:

![Hover on OKB Pack "93.3 %" — 42 of 45 scenarios](../images/measurement-kb-eval-count.png)

### Pass — the gate score

![Hover on "Pass"](../images/measurement-kb-eval-pass.png)

Search with the question, then **open every hit in full** (what an agent has after `kb_get` on
each) and check the checklist against that full text. **100 %** means every scenario found all of
its facts. This is the only number the gate acts on.

### Pack — the search result as returned

![Hover on "Pack"](../images/measurement-kb-eval-pack.png)

The same check, but only against `kb_retrieve`'s **evidence pack** as returned — what an agent
sees if it never opens a hit. The pack admits each match with a short text, then extends matches
toward their full text in equal shares up to a per-KB share of the budget (**coding 1.0, OKB
0.5**), adds one-hop neighbours of the top hits, and spends the rest evenly. Items that were cut
carry `truncated` and are complete in `kb_get`.

- **Coding 100 %** — 60 of 60: the facts are already in the returned text.
- **OKB 93.3 %** — 42 of 45: in three root-cause scenarios the entry holding the missing facts
  comes back `truncated` (about 400–800 of its 1500–1700 characters) and the facts sit past the
  cut, because OKB gives only half its budget to full text. Opened in full, it has them — so Pass
  is still 100 %.

Pack is diagnostic: a low Pack with a high Pass means agents must open hits to find the answer.

### Inject — what the prompt hook injects

![Hover on "Inject" (OKB panel: "–")](../images/measurement-kb-eval-inject.png)

The same check against the block the prompt hook injects into an agent's context (the
*"Insights"* block, `/api/retrieve`). It compares the two ways knowledge reaches an agent: the
agent searching, or the hook injecting.

- **Coding KB only** — the hook does not inject OKB, so the OKB column is always **–**.
- **Only when asked** (`--inject`) — the coding baseline asks for it; gate and weekly runs do
  not, so a Latest row shows **–** there.

### Target hit — was the right entry found?

![Hover on "Target hit"](../images/measurement-kb-eval-target.png)

The share of scenarios where at least one of the scenario's **target entries** is among the
search hits. 100 % means search finds the entry the facts belong to, not merely another entry
that happens to contain the same words.

### Tokens — how big the result is

![Hover on "Tokens"](../images/measurement-kb-eval-tokens.png)

The mean size of the search result per question, in tokens, against the **3000-token** budget
(coding 2976.4, OKB 2909.5 — the budget is nearly always filled). It tracks what each lookup
costs an agent's context.

---

## Gate verdicts

![Hover on "Gate verdicts"](../images/measurement-kb-eval-gates.png)

The health coordinator runs `kb-eval.mjs auto` every 15 minutes. It looks for **units** — the KB
changes it judges as a whole:

- one **wave-analysis run** (applied changesets sharing a `wave-analysis-<jobId>` group), or
- one **bulk accept of more than 50 changesets**.

A unit is graded once it has been quiet for 15 minutes (so a run still writing is not judged
half-done). The run is compared, scenario by scenario, with the **last passing run** — the state
just before the change — or with the baseline if there is none:

```text
drop (points) = (scenarios that passed before − scenarios that pass now)
                ÷ scenarios graded in both runs × 100
```

| Verdict | When | What happens |
|---------|------|--------------|
| **PASS** | drop ≤ 3 points | The run becomes the new "last passing run" |
| **HOLD** | drop > 3 points (2 of 60 coding / 2 of 45 OKB scenarios newly failing) | A coding-KB unit is reverted to **held** for review, with the newly failing scenarios in its note; it waits in the viewer's Changes view. OKB units are only reported — the OKB has no undo yet |
| **HOLD** (no verdict) | more than half the scenarios errored, or nothing to compare with | Nothing is reverted; the run could not judge |

Each verdict line shows the badge, the time, the unit (a group or bulk-accept id, or
**scheduled run** for the weekly check of both sets, which only records), the reason, and when
relevant *"N reverted to held"* and *"now failing: …"* with the scenario ids.

*"pass rate up 0 points, within the 3-point limit"* reads: 100 % before, 100 % now, a change of 0.

---

## Running it yourself

```bash
node scripts/kb-eval.mjs report                    # latest run and baseline per KB
node scripts/kb-eval.mjs run coding --ablate --inject   # all views, with discrimination
node scripts/kb-eval.mjs run okb --only <id>,<id>  # selected scenarios
node scripts/kb-eval.mjs gate coding --no-revert   # gate verdict without reverting
node scripts/kb-eval.mjs baseline coding           # rewrite the reference run
node scripts/kb-eval.mjs build okb --dry-run       # redraft the set, show the selection counts
```

`gate` exits 0 on PASS, 3 on HOLD and 2 when it cannot reach a verdict.

| Data | Where |
|------|-------|
| Scenario sets | `config/kb-eval/<kb>.json` |
| Baselines (committed) | `config/kb-eval/baselines/<kb>.json` |
| Runs, gate verdicts, state (machine-local) | `runs/`, `gate/` and `state.json` in `~/.coding/data/<scope>/var/kb-eval/` |
| Card data | `GET /api/kb-eval/summary` (obs-api, proxied by the dashboard) |
