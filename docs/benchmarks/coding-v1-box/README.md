# Code-retrieval benchmark in the sealed box: `coding-v1-box`

**Do the code-graph backends earn their keep when the agent can bring nothing with it?**

This is the [`coding-v1`](../coding-v1/README.md) question set, with every agent process
(cells, token baselines, tool discovery) run in coding's sealed agent box (`kgbench --box`).
In the box, the agent sees the run tree and a fresh home that holds only its login. Its
network reaches four things and nothing else: the LLM proxy, graphify's MCP endpoint
(limited to the tools the arm grants), the codegraph relay, and claude's login hosts. None of
the host's session stores, prompt history, memory index or user hooks can reach a cell, and
nothing from one cell survives into the next.

**Run:** `coding-v1-box2` · corpus `7d009c68` (sandboxed export, 37 paths removed) ·
graphify graph built at `941828b6`, codegraph indexed at the corpus commit ·
models `claude-sonnet-5`, `rapid-proxy/claude-sonnet-5` · 16 questions × 3 reps ·
claude on 4 arms, opencode on 2 = **288 cells**, 288 scored, 0 tool escapes,
0 host stalls · continuation budget 2 · judge `claude-sonnet-5` on every judged cell.

> **The generated tables live in [`results.md`](results.md)** and `report.json`, rendered
> from `~/.coding/data/<scope>/var/kgbench/runs/coding-v1-box2/results.jsonl`. This page is hand-written around
> those numbers. results.md reports **medians**, and every arm's median correctness is 1.00
> here. The means and judge scores below are what separate the arms.

This page replaces `coding-v1-box1`, which ran against a graphify graph built weeks before
its corpus. [What changed](#what-changed-from-coding-v1-box1) lists the differences.

---

## Bottom line

Read the arm comparison on **claude only**. It is the only agent whose tool surface is
enforced, so its `grep` arm means the agent *could not* reach a graph tool.

| claude | grep | graphify | codegraph | hybrid |
|---|--:|--:|--:|--:|
| Correctness, checklist (mean of 48) | **0.99** | 0.95 | 0.83 | 0.94 |
| Correctness, judge (mean of 39 judged) | **0.98** | 0.94 | 0.80 | 0.89 |
| Content tokens per query (median) | 59.4k | 165.5k | 96.8k | **59.1k** |
| Latency per query (median) | **16.4s** | 38.2s | 18.2s | 18.2s |
| Latency p90 | **45.4s** | 89.8s | 71.0s | 56.7s |
| Cost per query (median) | **$0.049** | $0.148 | $0.139 | $0.074 |
| Tool calls (median) | 4 | 9.5 | 3 | 3 |
| Hard failures | 0 / 48 | 0 / 48 | 0 / 48 | 0 / 48 |

- **grep is the arm to beat, on every measure here.** It has the highest checklist and judge
  scores, the lowest cost per query and the fastest median.
- **hybrid matches grep's content tokens (59.1k against 59.4k) but costs half as much again
  per query, and trails it on correctness.** Most of the gap is B2, where all three of its
  answers say kgbench carries on, and A4, where the judge is stricter than the key
  ([below](#where-the-two-scorers-disagree)).
- **graphify alone uses 2.8× grep's content tokens and is the slowest arm.** Its scores are
  close to grep's except on A4 and A1.
- **codegraph alone is the least accurate.** It is weakest on B3, A4, B2 and A2. Two of its
  cells ran past 1M input tokens (1.84M on L1, 1.04M on A4), which is what its p90 latency
  reflects. graphify had one such cell (1.32M on A4); grep and hybrid had none.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../../images/coding-v1-box/kgbench-cost-dark.svg">
  <img alt="Cost per query, claude arms: grep 59k content tokens and 16.4s; graphify 165k and 38.2s; codegraph 97k and 18.2s; hybrid 59k and 18.2s" src="../../images/coding-v1-box/kgbench-cost-light.svg">
</picture>

For **opencode**, only grep and hybrid run. graphify and codegraph are defined by withholding
built-in search, which opencode cannot do, so they are refused rather than mislabelled.
grep scores 0.96 on the checklist and 0.94 on the judge; hybrid scores 0.96 and 0.94. opencode
cells are not tool-enforced, so treat these as what the cells did, not as an arm comparison.
In this run and in `coding-graph-box1`, opencode's hybrid cells never called a graph tool,
although both graph servers were connected in the box. It used its built-in search instead.

## Per question (claude, checklist mean over 3 reps)

| | grep | graphify | codegraph | hybrid |
|---|--:|--:|--:|--:|
| A1 | 1.00 | 0.88 | 1.00 | 1.00 |
| A2 | 1.00 | 1.00 | 0.72 | 1.00 |
| A4 | 0.94 | 0.38 | 0.22 | 0.82 † |
| B2 | 0.88 | 1.00 | 0.33 | 0.60 |
| B3 | 1.00 | 1.00 | 0.00 | 0.67 |
| the other 11 | 1.00 | 1.00 | 1.00 | 1.00 |

† The judge gives hybrid 0.44 on A4; see the next section.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../../images/coding-v1-box/kgbench-arch-spread-dark.svg">
  <img alt="Architecture class, every individual run: each arm's median is 1.00 over 12 answers; graphify and codegraph have the most answers below 1.00" src="../../images/coding-v1-box/kgbench-arch-spread-light.svg">
</picture>

## Where the two scorers disagree

The judge and the checklist agree on 228 of 234 judged cells. All 6 disagreements were read,
and each has an identified cause:

- **B2 (opencode): 1 cell, checklist higher.** B2's second fact is that kgbench refuses to
  start. The answer never says so: it says kgbench's calls fail once the run is under way. The
  checklist only rejects an answer that says kgbench carries on, and this one doesn't quite.
  The judge is right.
- **A4 (hybrid): 2 cells, checklist higher.** Both answers name `codegraph-index.sh` as the
  owner of index freshness. The key accepts that, because the reindex dispatcher runs that
  script; the judge wants the dispatcher named. Both answers also miss the stdin fact, which
  both scorers agree on. The same split appeared in `coding-v1-box1`.
- **A4 (codegraph): 1 cell, judge higher.** The answer says the kgbench run script owns
  freshness, which is wrong, and the judge credits it anyway. Judge too lenient.
- **B3 (opencode): 2 cells, one each way.** Both answers hedge: the bind mount "would fail or
  silently create a new empty directory". The checklist credits one hedge and misses the other,
  whose "fails to mount" sits too far from "bind mount" for the matcher; the judge splits the
  opposite way.

## What changed from `coding-v1-box1`

`coding-v1-box1` asked the graph arms about a graph built on 2026-11-08. By the time it ran,
7 of the 20 files the answer key cites as evidence had changed. `coding-v1-box2` reran the
whole matrix after rebuilding the graph:

| claude, checklist / judge | grep | graphify | codegraph | hybrid |
|---|--:|--:|--:|--:|
| `coding-v1-box1` | 0.96 / 0.96 | 0.94 / 0.92 | 0.89 / 0.81 | 0.94 / 0.91 |
| `coding-v1-box2` | 0.99 / 0.98 | 0.95 / 0.94 | 0.83 / 0.80 | 0.94 / 0.89 |

- **The graph is current.** graphify's graph was rebuilt at `941828b6` (65,542 nodes); the
  only indexed file that differs at the corpus commit is `codegraph.json`, a config file.
  codegraph builds its index from the run's own tree.
- **The corpus moved** from `a283534a6` to `7d009c68`, so the arms searched a newer tree.
- **Grader fixes since box1:** the evidence lines in the key now record the text they cite, so
  drift is caught. B2's first fact (the launch aborts) now reads only the sentence about the
  launch, and its second fact (kgbench refuses to start) rejects more ways of saying kgbench
  carries on. Both runs are graded with the current key; for box1 that lowers hybrid's B2 on
  two answers the judge had already marked down.
- **The ordering held.** grep leads, graphify costs the most tokens, codegraph is the least
  accurate. graphify gained on L1 (0.67 to 1.00) and codegraph on A2 (0.60 to 0.72). A4 fell on
  both graph arms although none of A4's files changed, so a stale graph doesn't explain it.
  With 3 reps, one answer moves a question's mean by a third.

### A harness defect found in this run

opencode answers by writing `.kgbench-answer.md` into the run tree. The runner removed that
file only before cells of agents that answer through it. The claude graph arms run after
grep/opencode, so the last opencode answer, which was T4's, stayed at the root of the tree
they searched. Five hybrid/claude answers found it with Grep and said so; all five said they
ignored it and checked for themselves. One of them lost T4 because opening with that report
read as a failure to abstain.

The file only answers T4. The nine claude T4 cells on graphify, codegraph and hybrid were
removed and re-run after the fix (the runner now removes the file before every cell), on the
same corpus commit. That is the second harness commit results.md lists (`ff37495b`); every
other cell ran at `7d009c68`. `coding-v1-box1` ran in the same order and had the same gap;
none of its answers mention the file.

## How this run differs from `coding-v1`

- **Where the agent runs.** coding-v1's cells ran on the host. Here every agent process runs in
  the box, and the box runs its own build of claude.
- **The deny lists.** The box's claude offers built-in tools the host build did not.
  ToolSearch, which loads MCP tools on demand, only appears when MCP servers are configured.
  kgbench discovers the built-in tool surface with the arms' MCP servers configured and
  always denies ToolSearch and ListAgents, so each arm's grant is exactly what the cell can use.
- **The two runs can't be compared directly.** The model build, corpus commit and
  continuation budget differ from `coding-v1-r9`. Compare the arm *orderings*, not the deltas.
  - Both runs agree that grep is cheapest at equal or better correctness, and that graphify
    multiplies the token bill.

## Limitations

- 16 questions, 3 reps, one repository. A 0.05 gap in a mean is about two answers.
- Arms other than hybrid are forced onto one retrieval strategy, so read them against hybrid
  rather than against each other.
- The checklist is the primary scorer. It can't fully read negation, and B2's second fact
  rejects claims that kgbench carries on rather than requiring a claim that it refuses, so an
  answer that says neither still passes (above). Requiring the claim was tried and rejected
  about 15 answers the judge accepts, because correct answers state it in too many ways.
- Indexing cost is excluded from per-query numbers.

## Reproduce it

```bash
# needs Docker, the box image (coding box build) and a login made in the box (coding --claude --box)
node scripts/kgbench-run.mjs --set coding-v1 --preflight-only
scripts/kgbench-supervise.sh --run-id coding-v1-box2 --set coding-v1 --reps 3 \
                             --agents claude,opencode --box --commit 7d009c68
node scripts/kgbench-report.mjs --run coding-v1-box2 --out docs/benchmarks/coding-v1-box/results.md
node scripts/kgbench-charts.mjs --run coding-v1-box2 --agent claude --out docs/images/coding-v1-box
```
