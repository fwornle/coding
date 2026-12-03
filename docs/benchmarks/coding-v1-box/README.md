# Code-retrieval benchmark in the sealed box: `coding-v1-box`

**Do the code-graph backends earn their keep when the agent can bring nothing with it?**

This is the [`coding-v1`](../coding-v1/README.md) question set, with every agent process
(cells, token baselines, tool discovery) run in coding's sealed agent box (`kgbench --box`).
In the box, the agent sees the run tree and a fresh home that holds only its login. Its
network reaches four things and nothing else: the LLM proxy, graphify's MCP endpoint
(limited to the tools the arm grants), the codegraph relay, and claude's login hosts. None of
the host's session stores, prompt history, memory index or user hooks can reach a cell, and
nothing from one cell survives into the next.

**Run:** `coding-v1-box1` · corpus `a283534a6` (sandboxed export, 36 paths removed) ·
models `claude-sonnet-5`, `rapid-proxy/claude-sonnet-5` · 16 questions × 3 reps ·
claude on 4 arms, opencode on 2 = **288 cells**, 288 scored, 0 tool escapes,
0 host stalls · continuation budget 2 · judge `claude-sonnet-5` on every judged cell.

> **The generated tables live in [`RESULTS.md`](RESULTS.md)** and `report.json`, rendered
> from `.data/kgbench/runs/coding-v1-box1/results.jsonl`. This page is hand-written around
> those numbers. RESULTS.md reports **medians**, and every arm's median correctness is 1.00
> here. The means and judge scores below are what separate the arms.

---

## Bottom line

Read the arm comparison on **claude only**. It is the only agent whose tool surface is
enforced, so its `grep` arm means the agent *could not* reach a graph tool.

| claude | grep | graphify | codegraph | hybrid |
|---|--:|--:|--:|--:|
| Correctness, checklist (mean of 48) | 0.97 | 0.94 | 0.90 | **0.98** |
| Correctness, judge (mean of 39 judged) | **0.96** | 0.92 | 0.81 | 0.91 |
| Content tokens per query (median) | 60.7k | 140.1k | 88.8k | **52.9k** |
| Latency per query (median) | 17.1s | 46.3s | 19.3s | **14.8s** |
| Latency p90 | **38.6s** | 119.4s | 72.5s | 39.7s |
| Cost per query (median) | **$0.054** | $0.122 | $0.116 | $0.069 |
| Tool calls (median) | 4 | 10 | 3 | 2 |
| Hard failures | 0 / 48 | 0 / 48 | 0 / 48 | 0 / 48 |

- **grep is still the arm to beat.** It has the highest judge score and the lowest cost per
  query.
- **The checklist and the judge rank hybrid differently, and the judge is right.** hybrid
  tops the checklist at 0.98 but drops to 0.91 on the judge. Nearly all of that gap is one
  question, B2, where hybrid's answers contradict the key and the checklist passes them
  anyway ([below](#where-the-two-scorers-disagree)).
  - On cost, hybrid uses the fewest content tokens and has the fastest median of any arm, but
    it costs more per query than grep.
- **graphify alone more than doubles grep's tokens (2.3×) and is the slowest arm.** It loses
  on L1, A1, L2 and A4.
- **codegraph alone is the least accurate.** It is weakest on B3, A2 and B2. Three of its cells
  ran past 1M input tokens (one reached 2.1M), which is what its p90 latency reflects.
  graphify had two such cells; grep and hybrid had none.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../../images/coding-v1-box/kgbench-cost-dark.svg">
  <img alt="Cost per query, claude arms: grep 61k content tokens and 17.1s; graphify 140k and 46.3s; codegraph 89k and 19.3s; hybrid 53k and 14.8s" src="../../images/coding-v1-box/kgbench-cost-light.svg">
</picture>

For **opencode**, only grep and hybrid run. graphify and codegraph are defined by withholding
built-in search, which opencode cannot do, so they are refused rather than mislabelled.
grep scores 0.99 on the checklist and 0.98 on the judge; hybrid scores 0.96 and 0.90. opencode
cells are not tool-enforced, so treat these as what the cells did, not as an arm comparison.

## Per question (claude, checklist mean over 3 reps)

| | grep | graphify | codegraph | hybrid |
|---|--:|--:|--:|--:|
| L1 | 1.00 | 0.67 | 1.00 | 1.00 |
| L2 | 1.00 | 0.88 | 1.00 | 1.00 |
| A1 | 1.00 | 0.88 | 1.00 | 1.00 |
| A2 | 1.00 | 1.00 | 0.60 | 1.00 |
| A4 | 0.82 | 0.66 | 0.83 | 0.88 |
| B2 | 1.00 | 1.00 | 0.67 | 1.00 † |
| B3 | 1.00 | 1.00 | 0.33 | 0.83 |
| T4 | 0.67 | 1.00 | 1.00 | 1.00 |
| the other 8 | 1.00 | 1.00 | 1.00 | 1.00 |

† The judge gives hybrid 0.50, 0.50 and 0.00 on these three B2 reps (mean 0.33); see the next section.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../../images/coding-v1-box/kgbench-arch-spread-dark.svg">
  <img alt="Architecture class, every individual run: each arm's median is 1.00 over 12 answers; graphify and codegraph have the most answers below 1.00" src="../../images/coding-v1-box/kgbench-arch-spread-light.svg">
</picture>

## Where the two scorers disagree

The judge and the checklist agree on 218 of 234 judged cells. All 16 disagreements were read,
and each has an identified cause:

- **B2: 8 cells, all with the checklist higher. The checklist key is too loose.** `f2`
  ("kgbench also refuses to start") matches any answer that says "kgbench" or "benchmark",
  and the question itself contains both words. `f1` matches "abort" and "exits" whatever
  they apply to. So answers that say kgbench *continues unrouted* still score 1.00. The judge
  reads the claim and is right in every case checked.
  - The B2 rows in RESULTS.md and in the table above overstate every arm. hybrid is affected
    most: all three of its claude reps contradict the key.
- **A4: 5 cells, all with the checklist higher. Generic needles.** `f3` (index must run with
  stdin closed) matches "prompt", "hang" or "interactive" in any sense. `f2` matches the
  script name without the ownership claim the fact asks for.
- **A2 (codegraph): 1 cell, checklist higher.** The answer says it could not find the concept
  and asks for clarification, but its vocabulary still scores 0.65 on the checklist.
- **A1: 2 cells, one each way.** A codegraph answer names the WAL/SHM risk but not the single
  owner (checklist too loose). A graphify answer states both facts in words the matcher
  misses (checklist too strict).

Fixing B2 and A4 means changing their keys and then re-judging those questions offline
(`kgbench-regrade.mjs --rejudge --only B2,A4`). No re-run is needed.

## How this run differs from `coding-v1`

- **Where the agent runs.** coding-v1's cells ran on the host. Here every agent process runs in
  the box, and the box runs its own build of claude.
- **The deny lists.** The box's claude offers built-in tools the host build did not.
  ToolSearch, which loads MCP tools on demand, only appears when MCP servers are configured.
  kgbench discovers the built-in tool surface with the arms' MCP servers configured and
  always denies ToolSearch and ListAgents, so each arm's grant is exactly what the cell can use.
  - An earlier pass of this run that lacked this was discarded: claude's graphify, codegraph
    and hybrid cells were re-run in full, so every cell of an arm ran under one deny list.
- **Commits.** The corpus is `a283534a6` for every cell. RESULTS.md lists two harness commits
  because the re-run passes ran on a later checkout. The cells kept from the first pass
  (claude grep, opencode grep and hybrid) do not use MCP, so the deny-list change does not
  touch them.
- **The two runs can't be compared directly.** The model build, corpus commit and
  continuation budget differ from `coding-v1-r9`. Compare the arm *orderings*, not the deltas.
  - Both runs agree that grep is cheapest at equal or better correctness, and that graphify
    roughly doubles the token bill.

## Limitations

- 16 questions, 3 reps, one repository. A 0.05 gap in a mean is about two answers.
- Arms other than hybrid are forced onto one retrieval strategy, so read them against hybrid
  rather than against each other.
- The checklist is the primary scorer, and two of its keys are known to be loose (B2 and A4,
  above).
- Indexing cost is excluded from per-query numbers.

## Reproduce it

```bash
# needs Docker, the box image (coding box build) and a login made in the box (coding --claude --box)
node scripts/kgbench-run.mjs --set coding-v1 --preflight-only
scripts/kgbench-supervise.sh --run-id coding-v1-box1 --set coding-v1 --reps 3 \
                             --agents claude,opencode --box --commit a283534a
node scripts/kgbench-report.mjs --run coding-v1-box1 --out docs/benchmarks/coding-v1-box/RESULTS.md
node scripts/kgbench-charts.mjs --run coding-v1-box1 --agent claude --out docs/images/coding-v1-box
```
