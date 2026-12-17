---
title: Overview
hide:
  - navigation
  - toc
---

<div class="overview-deck" id="glass-overview" role="region" aria-label="Glass overview presentation" markdown="1">

<div class="overview-toolbar" hidden>
  <span class="overview-label">glass / overview</span>
  <span class="overview-counter" role="status" aria-live="polite" aria-atomic="true"></span>
  <button type="button" data-fullscreen>Fullscreen</button>
</div>

<div class="overview-stage" markdown="1">

<section class="overview-slide overview-cover" id="slide-1" aria-labelledby="overview-title" markdown="1">
<div class="overview-copy" markdown="1">

<p class="overview-kicker">Your agent, made visible</p>

# See where your agent's tokens go {#overview-title}

Your coding agent does the work. **glass shows what it took**: tokens, model calls,
and what filled the context window.

<div class="overview-benefits" markdown="1">

**Measure**  
Which agent and model used the tokens?

**Understand**  
What's taking up the context window?

**Compare**  
Did a different setup need fewer tokens?

</div>

Use the agent you already know: **Copilot CLI, Claude Code, OpenCode or pi**.

</div>
<figure class="overview-figure" markdown="1">

![Glass connects your measured coding session to token usage, context insight and run comparisons.](images/glass-value-map.png)

<figcaption>One measured run. Three ways to understand it.</figcaption>
</figure>
<p class="overview-takeaway">Keep your workflow. Add visibility.</p>
</section>

<section class="overview-slide" id="slide-2" aria-labelledby="overview-flow" markdown="1">
<div class="overview-copy" markdown="1">

<p class="overview-kicker">How it works</p>

## A local meter, not another agent {#overview-flow}

Put `glass` in front of your normal agent command.

```sh
glass copilot
```

glass starts a local background service, measures the model calls, and shows the
results in your terminal and browser.

**Same agent. Same login. Same model provider.** Wiring applies to this run only,
not to your system settings.

Measurements stay on your machine. Your model requests still go to the provider
you already use.

</div>
<figure class="overview-figure" markdown="1">

![Your agent calls its usual model provider through glass. Glass records measurements locally for the status line and browser dashboards.](images/glass-measurement-flow.png)

<figcaption>glass measures the traffic; it does not choose your model or do the task.</figcaption>
</figure>
<p class="overview-takeaway" markdown="1">
Default measurement uses local TLS interception for Copilot CLI, OpenCode and pi.
If policy disallows it, use `--no-intercept` for fewer details.
[Privacy & data](privacy.md)
</p>
</section>

<section class="overview-slide" id="slide-3" aria-labelledby="overview-start" markdown="1">
<div class="overview-copy" markdown="1">

<p class="overview-kicker">Your first run</p>

## Install. Prefix. Work as usual. {#overview-start}

Needs **Node.js 22.13+**, a supported agent already logged in, and access to the
Glass repository. Copilot CLI needs **1.0.93+**.

```sh
gh release download --repo bmw.ghe.com/AIMAAD/glass --pattern 'glass-*.tgz'
npm install -g ./glass-*.tgz
glass doctor
```

Then, from your project:

```sh
glass copilot           # or claude, opencode, pi
glass ui                # in another terminal
```

`glass doctor` tells you what to fix if your setup isn't ready.

</div>
<figure class="overview-figure" markdown="1">

[![Claude Code running through glass in tmux after two prompts: the status bar at the bottom — health, context gauge, tokens, this month's GitHub Copilot cost, network — and the context popup a click on its ctx field opens: bytes per part of the latest turn and every turn's prompt size and cache hit.](images/terminal-statusline-tmux.png)](images/terminal-statusline-tmux.png){: target="_blank" rel="noopener" title="Open full-size screenshot" }

<figcaption>The status bar gives live context, token counts and this month's Copilot cost (<strong>GH €</strong>). With tmux, click a field for details (here: <strong>ctx</strong>). Without it, use <code>glass watch</code> in a split pane; Claude Code also has its own status line.</figcaption>
</figure>
<p class="overview-takeaway" markdown="1">
No Docker or build tools. [Installation and platform details](getting-started.md)
</p>
</section>

<section class="overview-slide" id="slide-4" aria-labelledby="overview-gascity" markdown="1">
<div class="overview-copy" markdown="1">

<p class="overview-kicker">Agents someone else starts</p>

## Gas City agents, measured too {#overview-gascity}

[Gas City](https://docs.gascity.com/) starts each agent of a city itself and
watches its process. Point the provider's command at `glass-exec`:

```toml
[providers.claude]
base = "builtin:claude"
command = "glass-exec"
```

`glass-exec` opens a glass session for its own process, then **becomes the
agent**. Gas City sees the agent it expects; glass measures every call and
ends the session when the agent exits. Sessions are filed under the city's name.

No glass status bar here (Gas City owns the terminal): use `glass watch` or
`glass ui`.

</div>
<figure class="overview-figure" markdown="1">

[![Gas City starts glass-exec; glass-exec opens a glass session bound to its own process, then replaces itself with the agent, whose model calls pass through the glass daemon.](images/glass-exec-launch.png)](images/glass-exec-launch.png){: target="_blank" rel="noopener" title="Open full-size diagram" }

<figcaption>Same process, same arguments: the launcher cannot tell glass is there.</figcaption>
</figure>
<p class="overview-takeaway" markdown="1">
Daemon down? The agent still starts, unmeasured.
[Gas City & Other Launchers](gas-city.md)
</p>
</section>

<section class="overview-slide" id="slide-5" aria-labelledby="overview-tokens" markdown="1">
<div class="overview-copy" markdown="1">

<p class="overview-kicker">Question 1 / Where did the tokens go?</p>

## Start with the big picture {#overview-tokens}

Run `glass ui` and open **Token Usage**.

**Overview**  
See usage by agent, provider and model. A larger area means more tokens.

**Evolution**  
See when usage grew over time.

**Recent Calls**  
Find individual calls, their tokens and latency.

Pick a time range to focus on the work you want to understand.

</div>
<figure class="overview-figure" markdown="1">

[![Token Usage dashboard with total tokens, call count, average latency, a usage treemap and provider breakdown.](images/ui-token-usage-overview.png)](images/ui-token-usage-overview.png){: target="_blank" rel="noopener" title="Open full-size screenshot" }

<figcaption>Example runs, not a benchmark. Input, output and cached tokens are counted separately.</figcaption>
</figure>
<p class="overview-takeaway" markdown="1">
Find the biggest token consumer before changing your setup. Token totals are not a bill.
[Explore Token Usage](token-usage.md)
</p>
</section>

<section class="overview-slide" id="slide-6" aria-labelledby="overview-evolution" markdown="1">
<div class="overview-copy" markdown="1">

<p class="overview-kicker">Question 1 / When did the tokens go?</p>

## Then follow usage over time {#overview-evolution}

Open the **Evolution** tab in **Token Usage**.

The chart splits the time range into short buckets, **stacked by model, agent or
provider** — in tokens, € or $. Switch to **month-to-date** and each line becomes a
running total that restarts on the 1st: rising cost per provider.

Below the chart, **Top Consumers** ranks the models of the time range by tokens,
with their calls and latency.

Drag the brush under the chart to zoom into one stretch of work.

</div>
<figure class="overview-figure" markdown="1">

[![Token Usage Evolution: thirty days in euros, stacked by provider, month-to-date — the Claude subscription and GitHub Copilot each rising through the month.](images/ui-token-usage-evolution.png)](images/ui-token-usage-evolution.png){: target="_blank" rel="noopener" title="Open full-size screenshot" }

<figcaption>Example runs on one machine, not a benchmark. Month-to-date in €: each step is a session's spend; the slope is the burn rate.</figcaption>
</figure>
<p class="overview-takeaway" markdown="1">
Spot the spike, then open the session behind it in **Sessions**.
[Explore Token Usage](token-usage.md)
</p>
</section>

<section class="overview-slide" id="slide-7" aria-labelledby="overview-cost" markdown="1">
<div class="overview-copy" markdown="1">

<p class="overview-kicker">Question 1 / What did it cost?</p>

## Know the bill before it arrives {#overview-cost}

Switch **Tokens · € · $** and open the **Cost** tab.

One tile per account you used this month: **GitHub Copilot** priced at GitHub's
per-model rates — cache reads and writes each at their own rate — with the month-end
projection; the Claude subscription as its API-equivalent; your own hardware as free.

The status line carries the Copilot figure as **`GH €`**; one click opens this tab.

</div>
<figure class="overview-figure" markdown="1">

[![Cost tab: tiles for GitHub Copilot with spend, month-end projection and foreground / background split, the Claude subscription as notional cost, and cost by month below.](images/ui-token-usage-cost.png)](images/ui-token-usage-cost.png){: target="_blank" rel="noopener" title="Open full-size screenshot" }

<figcaption>Demo settings: an example 20% discount and GitHub figure. Your contract discount or a fixed euro rate goes into <code>~/.glass/cost.json</code>.</figcaption>
</figure>
<p class="overview-takeaway" markdown="1">
See the month's Copilot spend while it is still going on.
[How cost is calculated](token-usage.md#how-cost-is-calculated)
</p>
</section>

<section class="overview-slide" id="slide-8" aria-labelledby="overview-coverage" markdown="1">
<div class="overview-copy" markdown="1">

<p class="overview-kicker">Question 1 / What does the figure cover?</p>

## Every Copilot call glass can see — and GitHub's total {#overview-coverage}

**Measured per call:** agents started with `glass <agent>` — Copilot CLI, OpenCode, pi — in
any terminal, and coding's background jobs where coding is installed.

**Read after the fact:** VS Code's Copilot Chat, from the chat history VS Code keeps.
Nothing in VS Code's path changes; its cost is an estimate.

**GitHub's own count** for the account sits on the same tile — every client included,
read every 15 minutes with your `gh` login. The difference is what glass did not see:
agents started without `glass`, other machines, github.com.

</div>
<figure class="overview-figure" markdown="1">

![Agents started with glass and coding's background jobs pass glass call by call, VS Code's Copilot Chat is read from its history afterwards; glass prices them and sets them next to GitHub's own month-to-date count for the account, which also covers agents started without glass, other machines and github.com.](images/glass-copilot-coverage.png)

<figcaption>Solid: measured per call. Dotted into glass: read afterwards. Dashed: GitHub's own figure.</figcaption>
</figure>
<p class="overview-takeaway" markdown="1">
Your measured spend next to GitHub's — no billing export needed.
[What the Copilot figure covers](token-usage.md#what-the-copilot-figure-covers)
</p>
</section>

<section class="overview-slide" id="slide-9" aria-labelledby="overview-context" markdown="1">
<div class="overview-copy" markdown="1">

<p class="overview-kicker">Question 2 / Why is the context so large?</p>

## See what the model actually received {#overview-context}

In **Sessions**, click **Context** on a run.

The explainer separates **system instructions, tool descriptions, conversation
history, tool output and your input**.

It also shows how much input the **provider's prompt cache** served.
Caching avoids repeated computation, not sending the context.

Need to follow a spike? Click a session row for its timeline, then a turn for
its detail.

</div>
<figure class="overview-figure" markdown="1">

[![Context explainer showing system instructions and tool descriptions dominating the context, with provider cache reuse above the composition bar.](images/ui-context-explainer.png)](images/ui-context-explainer.png){: target="_blank" rel="noopener" title="Open full-size screenshot" }

<figcaption>In this example, instructions and tools take most of the space. The composition bar measures bytes; token usage comes from provider reports.</figcaption>
</figure>
<p class="overview-takeaway" markdown="1">
Don't assume your last prompt filled the window. Look at the whole context.
[Explore Context Window](context-window.md)
</p>
</section>

<section class="overview-slide" id="slide-10" aria-labelledby="overview-models" markdown="1">
<div class="overview-copy" markdown="1">

<p class="overview-kicker">Question 3 / Which models did the work?</p>

## See the model mix behind the tokens {#overview-models}

Open the **Models** tab.

Every call from **the agent, to the model it chose, to the account that answered**, for
the last day, week, month or all time. Thicker edges carried more tokens.

Solid edges are the agent's own loop. **Dashed** edges are side calls it makes on its
own, such as a session title or a summary, often on a smaller model. Calls your offload
endpoint answered are **green**. The table below the flow has the numbers.

For one session, select its row in **Sessions**: the same view, call by call.

</div>
<figure class="overview-figure" markdown="1">

[![Models flow over 30 days: claude, copilot, pi, opencode and coding's background services, to models grouped by vendor (Anthropic and OpenAI folded), to the Claude subscription and GitHub Copilot; the offload endpoint, not set up, is a dashed node.](images/ui-models-flow.png)](images/ui-models-flow.png){: target="_blank" rel="noopener" title="Open full-size screenshot" }

<figcaption>A month on one machine. No decision in the middle: every model here is one the agent chose. Your offload endpoint, once set up, is an account node of its own, its calls in green.</figcaption>
</figure>
<p class="overview-takeaway" markdown="1">
Know which model you are paying for before you switch one.
[Explore Models & Accounts](models.md)
</p>
</section>

<section class="overview-slide" id="slide-11" aria-labelledby="overview-offload" markdown="1">
<div class="overview-copy" markdown="1">

<p class="overview-kicker">Opt-in, off by default</p>

## Easy calls to your own endpoint {#overview-offload}

glass can hand **some** calls to an OpenAI-compatible endpoint you name — a model server on
your machine or your network — instead of a paid account. Switched in the UI, any time.

**What moves:** easy chat calls only, such as session titles, side calls and short first
turns. An agent's first turn with all its tools carries 20–28k tokens; a shared server
needs tens of seconds for that, so it stays paid.

**Which agents:** opencode, pi and Copilot CLI, each switched on separately.

**If the endpoint is busy, slow or down:** the original call goes to your own provider with
your own login. Your credentials never reach the endpoint.

**What happened, in numbers:** the Routing tab counts who served the calls, how often one
fell back and why (down, busy, too slow, an error), and the share of the prompt from cache.

</div>
<figure class="overview-figure" markdown="1">

| Measured on a shared 27B model server | |
|---|---|
| Small call (≈2k tokens) | 2–7 s |
| First turn (≈20k tokens, uncached) | ~39 s |
| Same call on Copilot | 1–2 s |
| Gates | ≤ 3k tokens · 8 s to answer · 1 call in flight |

<figcaption>Offload saves paid tokens, not time.</figcaption>
</figure>
<p class="overview-takeaway" markdown="1">
Off, glass is exactly what the previous slides show.
[Offload Easy Calls](offload.md)
</p>
</section>
<section class="overview-slide" id="slide-12" aria-labelledby="overview-cluster" markdown="1">
<div class="overview-copy" markdown="1">

<p class="overview-kicker">Opt-in / Is the GPU cluster ready for the work?</p>

## Your GPU cluster at a glance {#overview-cluster}

Point glass at a cluster of model servers and the **Cluster** tab shows every node: its
gateway's health, the models it serves (a fine-tuned adapter next to its base model),
GPUs, CPU and RAM, and the jobs running on it.

**Routing** beside it lists the calls the offload router sent to the cluster, kept back
or let fall back, and the jobs the nodes reported — with totals on top: who served the
window's calls, the fallback share and its reasons, and the cache hit.

glass ships no node list and no keys: `~/.glass/cluster.json` names the nodes, and each
key goes only to its own service. The nodes are polled only while the page is open.

</div>
<figure class="overview-figure" markdown="1">

[![Cluster page with six nodes: four gateways healthy, 20 of 24 GPUs busy, five jobs; a node serving a base model with its LoRA adapter, a training node without a gateway, and the Routing panel listing the jobs the nodes reported.](images/ui-cluster.png)](images/ui-cluster.png){: target="_blank" rel="noopener" title="Open full-size screenshot" }

<figcaption>Demo data: six stand-in nodes. Without <code>cluster.json</code> there is no tab and no request to any node.</figcaption>
</figure>
<p class="overview-takeaway" markdown="1">
See which node is free before you send it work.
[Cluster & Routing](cluster.md)
</p>
</section>


<section class="overview-slide" id="slide-13" aria-labelledby="overview-classes" markdown="1">
<div class="overview-copy" markdown="1">

<p class="overview-kicker">Opt-in, off by default / What kind of work was it?</p>

## Sort your prompts into kinds of job {#overview-classes}

Some of what you ask an agent is hard: find out why something broke. Much of it is
routine: commit and push, is it finished, rerun the tests. One strong model answers all of it.

Switch on **Token Usage → Classes** and glass labels every turn: fix, build, ship, status,
explain, and so on. The strong **teacher** model of **your own Copilot account** labels
each turn and checks some a second time; once every class is trusted, it labels 1 turn in
5. Prompts are redacted first.

`glass job-classes measure` labels your past prompts as well, so the tree fills in at once.

A team shares its own classes from a git repo: `glass job-classes join <url>`. With
`glass job-classes publish` each member adds their gate counts (never a prompt), so the
team reaches the gate sooner; after that first publish glass keeps them current itself,
and **Team contributions** shows whose counts are added up.

</div>
<figure class="overview-figure" markdown="1">

[![The taxonomy tree of 18 example prompts: Programming 28 %, Operating 44 %, Communicating 28 %, each with its classes.](images/ui-job-classes-tree.png)](images/ui-job-classes-tree.png){: target="_blank" rel="noopener" title="Open full-size screenshot" }

<figcaption>18 made-up prompts, each labelled twice by the teacher. A label changes nothing about the turn.</figcaption>
</figure>
<p class="overview-takeaway" markdown="1">
Know which jobs are routine before you try a cheaper model on them.
[Tutorial: Job Classes](tutorial-job-classes.md)
</p>
</section>

<section class="overview-slide" id="slide-14" aria-labelledby="overview-trials" markdown="1">
<div class="overview-copy" markdown="1">

<p class="overview-kicker">Where coding runs too / Can a cheaper model do it?</p>

## Evidence before a cheaper model {#overview-trials}

A **trial** runs a cheaper model beside the current one on a share of a background job's
real calls. A strong judge compares each pair of answers blind: details kept, nothing invented.

| | glass | coding |
|---|---|---|
| Label, measure, join a team | ✅ | ✅ |
| Trials (**Token Usage → Trials**) | read, where coding runs too | start, accept |
| Route a proven kind of job | — | ✅ |

</div>
<figure class="overview-figure" markdown="1">

[![A trial of claude-haiku-5.5 against claude-sonnet-5 on one background job: 16 of 20 pairs judged, at least as good in 56 %, details kept 87 %, so it fails.](images/ui-trials.png)](images/ui-trials.png){: target="_blank" rel="noopener" title="Open full-size screenshot" }

<figcaption>A real trial that failed: the cheaper answer was at least as good in only 56 % of pairs. Nothing switched.</figcaption>
</figure>
<p class="overview-takeaway" markdown="1">
No model gets cheaper without evidence from your own calls.
[Job Classes → glass and coding](job-classes.md#glass-and-coding)
</p>
</section>

<section class="overview-slide" id="slide-15" aria-labelledby="overview-compare" markdown="1">
<div class="overview-copy" markdown="1">

<p class="overview-kicker">Question 4 / Which model does my task better?</p>

## Same task. Two models. Measured. {#overview-compare}

`glass ab run` gives one agent one prompt on two or more models, several rounds in a
shuffled order, each trial in a fresh copy of your repository.

```sh
glass ab run --agent pi \
  --variant base=local-llama/qwen3.5-4b \
  --variant tuned=local-llama/qwen3.5-4b-ft \
  --prompt "Make the failing test pass" \
  --check "python -m pytest -q" --repeats 5
```

**A/B** in `glass ui` puts the variants side by side: pass rate, wall time, latency, time
to first token, tokens, calls and tool calls, each trial linked to its session.

`--check` decides pass or fail. glass grades nothing itself: the check runs your tests, or a judge.

</div>
<figure class="overview-figure" markdown="1">

[![A/B page: base against a fine-tuned model with pi, five rounds each; the tuned variant passes 5 of 5 against 3 of 5, in 6 s instead of 15 s per trial, with half the input tokens and a third of the output tokens.](images/ui-ab.png)](images/ui-ab.png){: target="_blank" rel="noopener" title="Open full-size screenshot" }

<figcaption>Demo data from a stand-in agent and model server. To compare two agents instead, run the task with each and compare them in <strong>Sessions</strong>.</figcaption>
</figure>
<p class="overview-takeaway" markdown="1">
Find out on your own task whether a fine-tuned model is worth serving.
[Comparing Runs (A/B)](comparing-runs.md)
</p>
</section>


<section class="overview-slide" id="slide-16" aria-labelledby="overview-sealed" markdown="1">
<div class="overview-copy" markdown="1">

<p class="overview-kicker">Question 4 / Can I trust the pass rate?</p>

## The answer stays out of the trial {#overview-sealed}

An agent reads whatever it can reach, and a leaked answer is a *correct* answer: the
pass rate cannot tell it from a model that knows.

```sh
glass ab run … --leak-file answers.yaml --box
```

**`--box`** runs each trial's agent in a container: its copy and its login, nothing
else of your machine, and the same CPU and memory share for every trial. Docker or
Podman, the same on macOS, Windows, WSL and Linux.

**`--leak-file`** has glass scan every model call. A trial whose model was *sent* the
answer is void: kept, but out of the pass rate.

</div>
<figure class="overview-figure" markdown="1">

[![Each trial's agent runs in a box that holds its trial copy and its login; your machine, with the answer key, home, other repositories and session history, stays outside; the box's only way out is a gate to glass, which scans every model call before the model server.](images/glass-ab-isolation.png)](images/glass-ab-isolation.png){: target="_blank" rel="noopener" title="Open full-size diagram" }

<figcaption>The box keeps the answer out of reach; the scan proves it stayed out.</figcaption>
</figure>
<p class="overview-takeaway" markdown="1">
A pass is the model's, not the answer key's.
[Comparing Runs → When the answer exists somewhere](comparing-runs.md#when-the-answer-exists-somewhere)
</p>
</section>


<section class="overview-slide" id="slide-17" aria-labelledby="overview-built" markdown="1">
<div class="overview-copy" markdown="1">

<p class="overview-kicker">Behind the scenes / How glass is made</p>

## Extracted, not rewritten {#overview-built}

glass is generated from two projects that already measure agents every day:
**coding** and **rapid-llm-proxy**.

A script copies the modules glass needs, unchanged. Every file is listed, and the
build fails if an import reaches a file that isn't.

What glass adds is glue: the `glass` command, the daemon, the wiring, A/B runs and
the Cluster page. That's **about a fifth of its code**.

coding's model router, background services and knowledge base stay behind.

</div>
<figure class="overview-figure" markdown="1">

[![Modules from coding and rapid-llm-proxy pass through the extractor into glass; glass adds 5.9k lines of glue.](images/glass-composition.png)](images/glass-composition.png){: target="_blank" rel="noopener" title="Open full-size diagram" }

<figcaption>Runtime code of v0.1.102 by origin: 12.8k lines from coding, 9.1k from rapid-llm-proxy, 5.9k glass-only.</figcaption>
</figure>
<p class="overview-takeaway" markdown="1">
A fix in coding reaches glass on the next extract.
[Architecture → Where glass comes from](architecture.md)
</p>
</section>

</div>

<nav class="overview-controls" aria-label="Presentation controls" hidden>
  <button type="button" data-prev>Previous</button>
  <div class="overview-dots" aria-label="Choose a slide"></div>
  <button type="button" data-next>Next</button>
  <span class="overview-help">Arrow keys to navigate / F for fullscreen / Esc for home</span>
</nav>
<p class="overview-message" role="status" aria-live="polite"></p>

</div>
