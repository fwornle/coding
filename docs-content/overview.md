---
title: Overview
hide:
  - navigation
  - toc
---

<div class="overview-deck" id="coding-overview" role="region" aria-label="coding overview presentation" markdown="1">

<div class="overview-toolbar" hidden>
  <span class="overview-label">coding / overview</span>
  <span class="overview-counter" role="status" aria-live="polite" aria-atomic="true"></span>
  <button type="button" data-fullscreen>Fullscreen</button>
</div>

<div class="overview-stage" markdown="1">

<section class="overview-slide overview-cover" id="slide-1" aria-labelledby="overview-title" markdown="1">
<div class="overview-copy" markdown="1">

<p class="overview-kicker">The environment around your agent</p>

# Your agent forgets. coding doesn't. {#overview-title}

Your coding agent does the work. **coding is everything around it**: it records
each session, learns from them, blocks known mistakes and measures what the
work cost.

<div class="overview-benefits" markdown="1">

**Capture**  
Every session, logged and redacted

**Learn**  
Knowledge from the history, back in the next prompt

**Prevent**  
A bad tool call stopped before it runs

**Measure**  
Tokens, cost and context, per call

</div>

Use the agent you already know: **Claude Code, Copilot CLI, OpenCode or pi**.

</div>
<figure class="overview-figure" markdown="1">

![coding sits between your agent and four outcomes: capture, learn, prevent, measure.](images/coding-value-map.png)

<figcaption>The agent is replaceable. The environment around it is the point.</figcaption>
</figure>
<p class="overview-takeaway">Keep your agent. Give it a memory.</p>
</section>

<section class="overview-slide" id="slide-2" aria-labelledby="overview-launch" markdown="1">
<div class="overview-copy" markdown="1">

<p class="overview-kicker">How you use it</p>

## One command in front of your agent {#overview-launch}

```bash
curl -fsSL https://github.com/fwornle/coding/releases/latest/download/coding-install.sh | bash

coding              # Claude Code
coding copilot      # GitHub Copilot CLI   (or --copilot)
coding opencode     # OpenCode             (or --opencode)
coding pi           # pi                   (or --pi)

coding update       # when the status line shows ⬆
```

The launcher checks the network, starts what is missing and hands over to the
agent. Everything after that runs in the background.

The status line shows whether it is all working: health, network, cost and
logging, in your tmux bar.

</div>
<figure class="overview-figure" markdown="1">

[![The tmux status line with health, network, cost and logging fields.](images/status-line.png)](images/status-line.png){: target="_blank" rel="noopener" title="Open full-size image" }

<figcaption>One glance: is everything around the agent up?</figcaption>
</figure>
<p class="overview-takeaway" markdown="1">
Nothing new to learn in the agent itself.
[Getting Started](getting-started/index.md)
</p>
</section>

<section class="overview-slide" id="slide-3" aria-labelledby="overview-capture" markdown="1">
<div class="overview-copy" markdown="1">

<p class="overview-kicker">Capture</p>

## Every session, logged {#overview-capture}

**Live Session Logging** records every prompt, tool call and answer as it
happens, from every agent, into the project's `.coding/history/`.

Secrets are redacted on the way in. Work that touches another project is routed
to that project's log.

`/sl` loads the last sessions back, so the next one starts where the last one
stopped.

</div>
<figure class="overview-figure" markdown="1">

[![The sessions viewer listing logged sessions with their prompts and tool calls.](images/lsl-sessions-viewer.png)](images/lsl-sessions-viewer.png){: target="_blank" rel="noopener" title="Open full-size image" }

<figcaption>Sessions from all four agents, in one format.</figcaption>
</figure>
<p class="overview-takeaway" markdown="1">
Nothing to remember to save.
[Live Session Logging](core-systems/lsl.md)
</p>
</section>

<section class="overview-slide" id="slide-4" aria-labelledby="overview-learn" markdown="1">
<div class="overview-copy" markdown="1">

<p class="overview-kicker">Learn</p>

## Knowledge from the history {#overview-learn}

Sessions become **observations**, observations become **insights**, and insights
land in a **knowledge graph** of your project: components, decisions and the
mistakes worth not repeating.

Before each prompt, the relevant part is **injected** into the agent's context,
so it starts with what earlier sessions found out.

`vkb` opens the graph in your browser.

</div>
<figure class="overview-figure" markdown="1">

[![The knowledge graph viewer with project, component and detail nodes and a history of insights.](images/vkb-hero.png)](images/vkb-hero.png){: target="_blank" rel="noopener" title="Open full-size image" }

<figcaption>The project as the agent has come to know it.</figcaption>
</figure>
<p class="overview-takeaway" markdown="1">
Learned once, used in every later session.
[Knowledge Injection](architecture/knowledge-injection.md)
</p>
</section>

<section class="overview-slide" id="slide-5" aria-labelledby="overview-share" markdown="1">
<div class="overview-copy" markdown="1">

<p class="overview-kicker">Share</p>

## Your team learns too {#overview-share}

What one person's sessions teach is stored **per repository**, in a learning
checkout next to the code, and shared over **git**, with no extra server.

Joining a team is one command, and leaving it is one too:

```bash
coding team join <address>
coding team leave <team>
```

It brings the knowledge of the team's projects and its
[job classes](job-classes.md). Transcripts and raw messages stay with you, and
your side is uploaded only when you say so.

From then on every launch pulls. Two people changing the graph at once is
merged, not a conflict.

</div>
<figure class="overview-figure" markdown="1">

[![A private team repo lists the projects and their knowledge repos. Joining merges the projects that are checked out here, keeps a read-only copy of the others, and records the membership; leaving undoes exactly that.](images/team-join.png)](images/team-join.png){: target="_blank" rel="noopener" title="Open full-size diagram" }

<figcaption>git is the only transport; there is no extra server.</figcaption>
</figure>
<p class="overview-takeaway" markdown="1">
One person finds out. Everyone's agent knows.
[Teams & Shared Learning](guides/teams.md)
</p>
</section>

<section class="overview-slide" id="slide-6" aria-labelledby="overview-curate" markdown="1">
<div class="overview-copy" markdown="1">

<p class="overview-kicker">Curate</p>

## Knowledge you can check and take back {#overview-curate}

Nothing writes to the knowledge graph directly. Every change is a **changeset**: what
changes, who proposes it, and why. A policy file applies routine ones, **holds** risky ones
(merges, deletes, near-duplicates, anything an agent proposes) and discards the rest.

Held changes wait in the viewer's **Changes** view to be accepted or rejected; the
**Review** count in the dashboard's Health header shows how many, one click away. Every applied change can be **undone**, and an
evaluation gate undoes a run that made the KB answer worse.

The same review covers the sources: **source alignment** (`align`) quotes where Confluence,
a knowledge pack and the code disagree, and an accepted finding becomes a PR, an issue or a
Confluence comment.

Every entry carries a **trust score**, and what the agent is given ends with a
`kb://` **cite** it can look up.

</div>
<figure class="overview-figure" markdown="1">

[![The Changes view in the knowledge viewer: held changesets with their policy decision, one opened to show its operations.](images/viewer-changes-view.png)](images/viewer-changes-view.png){: target="_blank" rel="noopener" title="Open full-size image" }

<figcaption>Held for review, with the rule that held it.</figcaption>
</figure>
<p class="overview-takeaway" markdown="1">
What the agent learns is reviewed, ranked by trust and cited.
[Curation & Review](knowledge-bases/curation.md) · [Source Alignment](knowledge-bases/source-alignment.md)
</p>
</section>

<section class="overview-slide" id="slide-7" aria-labelledby="overview-prevent" markdown="1">
<div class="overview-copy" markdown="1">

<p class="overview-kicker">Prevent</p>

## A bad tool call never runs {#overview-prevent}

**Constraints** are checked *before* each tool call, not reported afterwards. A
call that breaks a rule is stopped, and the agent is told why and what to do
instead.

Rules cover things like secrets in code, file placement and naming. You can
add your own.

The dashboard shows what fired, where and how often.

</div>
<figure class="overview-figure" markdown="1">

[![The constraint monitor dashboard with rule counts, a violations timeline and recent violations.](images/constraint-dashboard.png)](images/constraint-dashboard.png){: target="_blank" rel="noopener" title="Open full-size image" }

<figcaption>Stopped at the moment of the call, with a suggested fix.</figcaption>
</figure>
<p class="overview-takeaway" markdown="1">
Fewer known mistakes to clean up.
[Constraints](core-systems/constraints.md)
</p>
</section>

<section class="overview-slide overview-wide" id="slide-8" aria-labelledby="overview-contain" markdown="1">
<div class="overview-copy" markdown="1">

<p class="overview-kicker">Contain</p>

## The agent works on your project, not your machine {#overview-contain}

claude, copilot, opencode and pi run in the **agent box** by default: a Linux container
that sees your project and very little else.

**Grey** is the same agent on the host. It runs as you, so it reaches your
keys, Docker, every service and its own guard.

**In the box**, it cannot see the rest of your home or start containers, and
it cannot switch its guard off. A rule is overridden only by a grant you
approve on the host.

Its network reaches the LLM proxy and the guard, plus its own login. It can
**look at** your dashboard and viewer (dashed light blue), never change them,
and test its own pages in a browser inside the box.

| | sees | for |
|---|---|---|
| `--box` | project + host UIs, view-only | the default |
| `--strict-box` | project only | other repos stay hidden |
| `--no-box` | everything, as you | work the box refuses |

</div>
<figure class="overview-figure" markdown="1">

[![Every path an agent can read or write. The host agent, greyed, reaches all of them. The boxed agent: project read-write, coding repo and guard read-only, own settings, transcripts read-write; the rest of home, guard keys, Docker socket, host processes and other host services blocked; graphify MCP read-only; the host web UIs view-only, and hidden with --strict-box; a browser inside the box; coding containers, the guard daemon, git push and overrides only through the guard; LLM proxy allowed; internet only for its own login.](images/agent-box-access.svg)](images/agent-box-access.svg){: target="_blank" rel="noopener" title="Open full-size image" }

<figcaption>Every path, both ways: grey for the host, colour for the box; <code>--strict-box</code> drops the dashed light-blue one.</figcaption>
</figure>
<p class="overview-takeaway" markdown="1">
Your SSH keys, Docker and the guard stay out of the agent's reach.
[Agent Box](core-systems/agent-box.md)
</p>
</section>

<section class="overview-slide overview-wide" id="slide-9" aria-labelledby="overview-escape" markdown="1">
<div class="overview-copy" markdown="1">

<p class="overview-kicker">Contain</p>

## How an agent could get out {#overview-escape}

A box is only as good as its weakest exit. These are the principal ones of
**coding's** agent box: what stops each, and what is still to do. `glass` runs
agents on your machine, without this box.

**The container holds.** The agent is not root, has no Docker socket and no
route to the internet, and cannot approve its own exceptions.

**The weak spot is what it leaves behind.** A git hook or a script in your
project runs on your machine later, with your rights. That is how the published
2026 escapes from other coding agents worked. So git and tool settings are
locked in the box, coding's own code changes only after your review, and the
rest is listed when the box exits.

</div>
<figure class="overview-figure" markdown="1">

[![The principal ways out of the agent box. Stopped: breaking the container, approving its own exception. Narrowed: switching off its guard, sending data out, misusing a host service, reading what is not its business, leaving something in the project that the host runs later.](images/agent-box-escape-routes.svg)](images/agent-box-escape-routes.svg){: target="_blank" rel="noopener" title="Open full-size image" }

<figcaption>Green is stopped; amber is narrowed, with what is left to do. Each dot is one known technique; a filled one is stopped.</figcaption>
</figure>
<p class="overview-takeaway" markdown="1">
Review what a boxed agent changed before you run it.
[Agent Box → Escape Routes](core-systems/agent-box-escapes.md)
</p>
</section>

<section class="overview-slide" id="slide-10" aria-labelledby="overview-sealed" markdown="1">
<div class="overview-copy" markdown="1">

<p class="overview-kicker">Contain / Measure</p>

## A measured trial gets the box too {#overview-sealed}

When you compare a base model with a fine-tuned one, an agent that can reach the
answer key passes for the wrong reason. kgbench runs every cell in the agent box by
default; `glass ab run --box` does the same for each trial:

- its own **copy** of the repository, and nothing else of your machine;
- a **fresh home** holding only the agent's login, never earlier trials' sessions;
- one way out: the gate to **glass**, which scans every model call. A trial whose
  model was sent the answer is void;
- the **same share** for every trial: 2 CPUs, 4g and 4096 processes, recorded with
  the run, so timings compare. experiment-run takes the same `--box`.

Every box runs without capabilities or a way to gain privileges, on Docker or Podman
(rootless on Linux), the same on macOS, Windows, WSL and Linux.

</div>
<figure class="overview-figure" markdown="1">

[![Each trial's agent runs in a box holding its copy and its login; your machine — the answer key, your home, other repositories, session history — stays outside; the only way out is a gate to glass, which scans every model call.](images/glass-ab-isolation.png)](images/glass-ab-isolation.png){: target="_blank" rel="noopener" title="Open full-size diagram" }

<figcaption>The box keeps the answer out of reach; glass's scan proves it stayed out.</figcaption>
</figure>
<p class="overview-takeaway" markdown="1">
A pass is the model's, not the answer key's.
[Agent Box → Measured runs in the box](core-systems/agent-box-runtime.md#measured-runs-in-the-box)
</p>
</section>

<section class="overview-slide" id="slide-11" aria-labelledby="overview-measure" markdown="1">
<div class="overview-copy" markdown="1">

<p class="overview-kicker">Measure</p>

## What the work cost {#overview-measure}

Every LLM call is counted: **tokens, model, account and cost**, for the agent
in front of you and for the background services behind it.

Runs can be compared side by side, so a different model, prompt or setup is a
measured difference, not a feeling.

</div>
<figure class="overview-figure" markdown="1">

[![The performance landing page of the dashboard with runs and their token totals.](images/measurement-perf-landing.png)](images/measurement-perf-landing.png){: target="_blank" rel="noopener" title="Open full-size image" }

<figcaption>Token usage, cost and run comparisons in the dashboard.</figcaption>
</figure>
<p class="overview-takeaway" markdown="1">
Know what a change saved before you keep it.
[Measurement & Cost Optimization](measurement/overview.md)
</p>
</section>

<section class="overview-slide" id="slide-12" aria-labelledby="overview-route" markdown="1">
<div class="overview-copy" markdown="1">

<p class="overview-kicker">Route</p>

## Every call through one proxy {#overview-route}

All LLM traffic, from the agent and from the background services, goes
through **one local proxy**. That is where it is counted and where it is
routed.

Two config files decide which provider and model each kind of call gets, and
what happens when one fails. Subscriptions are used before metered API keys.
On the corporate network, small background calls can go to the **on-prem Qwen
cluster** instead.

Your agent's model picker lists what the providers serve **right now** —
Copilot's models and, on corporate, the cluster's. A model you pick is the
model that answers; the default, *auto*, leaves the choice to the routing.

The proxy also labels each of your prompts with its **kind of job** (fix, ship,
status, …) and replays past jobs of one kind on a cheaper model, so that kind
can switch to it once the evidence holds: [Job classes](job-classes.md).

</div>
<figure class="overview-figure" markdown="1">

[![Callers send every request to the LLM proxy, which resolves the route and the fallback chain and forwards to subscription or metered provider accounts.](images/llm-routing-architecture.png)](images/llm-routing-architecture.png){: target="_blank" rel="noopener" title="Open full-size diagram" }

<figcaption>Routing is config, not code: llm-routing.yaml and llm-fallback.yaml.</figcaption>
</figure>
<p class="overview-takeaway" markdown="1">
One place to count, route and fall back.
[LLM Routing](architecture/llm-routing.md)
</p>
</section>

<section class="overview-slide" id="slide-13" aria-labelledby="overview-connect" markdown="1">
<div class="overview-copy" markdown="1">

<p class="overview-kicker">Stay connected</p>

## At home, on VPN, in the office {#overview-connect}

The same agent call takes a different path on each network: direct at home,
through the local proxy and the corporate proxy on VPN or in the office.

coding watches the network and keeps the path working: it switches the route
when you move, restarts a stale local proxy and fetches a missing Kerberos
ticket, without you doing anything.

The status line says where you are: `N:` network, `P:` proxy, `K:NO` when the
ticket is missing.

</div>
<figure class="overview-figure" markdown="1">

[![Every path from the agent through the LLM proxy, the local proxy and the corporate proxy to the providers.](images/agent-connectivity-paths.png)](images/agent-connectivity-paths.png){: target="_blank" rel="noopener" title="Open full-size diagram" }

<figcaption>Every path, and what keeps it up: the Connectivity deck.</figcaption>
</figure>
<p class="overview-takeaway" markdown="1">
Move between networks. The agent keeps working.
[Connectivity, in slides](connectivity.md)
</p>
</section>

<section class="overview-slide" id="slide-14" aria-labelledby="overview-launchers" markdown="1">
<div class="overview-copy" markdown="1">

<p class="overview-kicker">Agents someone else starts</p>

## Gas City agents, routed too {#overview-launchers}

[Gas City](https://docs.gascity.com/) starts each agent of a city itself and
watches its process. Point the provider's command at `coding-proxy-exec`:

```toml
[providers.claude]
base = "builtin:claude"
command = "/path/to/coding/bin/coding-proxy-exec"
```

The wrapper applies the routing a `coding` launch applies, checks the proxy
answers, then **becomes the agent**. Every call goes through the LLM proxy, on
your subscriptions, filed under the city's name.

Proxy down: the agent does not start, exactly as with `coding`.

</div>
<figure class="overview-figure" markdown="1">

[![Gas City starts coding-proxy-exec; it wires the agent for the LLM proxy, checks the proxy answers, then replaces itself with the agent; without a proxy the launch stops.](images/coding-proxy-exec-launch.png)](images/coding-proxy-exec-launch.png){: target="_blank" rel="noopener" title="Open full-size diagram" }

<figcaption>Same process, same arguments: Gas City sees the agent it expects.</figcaption>
</figure>
<p class="overview-takeaway" markdown="1">
Routing without the launcher; no tmux bar, no session logging.
[Gas City & Other Launchers](guides/gas-city.md)
</p>
</section>

<section class="overview-slide" id="slide-15" aria-labelledby="overview-compose" markdown="1">
<div class="overview-copy" markdown="1">

<p class="overview-kicker">Compose</p>

## Run only what you need {#overview-compose}

coding is twelve features, and you choose which ones run: from **harness**
(the launcher, status line, health monitoring and the LLM proxy, no Docker) up
to **everything** (session logging, the knowledge graph, code graph,
constraints and performance tracking).

A feature that needs another one that is switched off is switched off too, and
every surface says why.

Change it with `coding-features` or the dashboard's **Features** tab, where a
map shows how the parts fit and a click switches one.

</div>
<figure class="overview-figure" markdown="1">

[![The Features tab of the dashboard with each feature, its state and its dependencies.](images/features-editor.png)](images/features-editor.png){: target="_blank" rel="noopener" title="Open full-size image" }

<figcaption>Start small. Switch the rest on when you want it.</figcaption>
</figure>
<p class="overview-takeaway" markdown="1">
From a light harness to the full learning layer.
[Composing What Runs](guides/features.md)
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
