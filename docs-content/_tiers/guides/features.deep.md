Twelve features, two settings, one resolver, four surfaces that must agree about them. This tier is the
whole story: what each feature is, how to change the set, how a decision is reached, who is allowed
to act on it, and which failures are deliberately asymmetric.

## Feature catalogue

| id | what it is | needs Docker |
|----|------------|--------------|
| `lsl` | Verbatim session transcripts, kept per repo in `<repo>/.coding/history/` | no |
| `lsl-redirect` | Route tools-infrastructure turns from other projects into the tools repo (developer only) | no |
| `observations` | The observation → digest → insight pipeline | no |
| `knowledge` | Semantic analysis, UKB workflows, the knowledge graph, VKB | **yes** |
| `codegraph` | The graphify code knowledge graph and its MCP endpoint | **yes** |
| `constraints` | Guardrail rules checked before every tool call | **yes** |
| `llm-proxy` | Provider routing, fallback and token accounting | no |
| `performance` | Per-task measurement, experiments, the kgbench benchmark | no |
| `teams` | Share learning with a team: the Teams tab, teammates' shared repos, team-wide insight injection | no |
| `cluster` | The on-prem GPU cluster tab: nodes, models, jobs and the routing decisions beside them | no |
| `health` | Health coordinator, auto-healing, the monitoring dashboard | no |
| `statusline` | The tmux / agent status line | no |

`llm-proxy` carries one sub-switch, **Job-class labelling** — label each turn with its job class
(Token Usage → Classes); it is described under [Settings beside the features](#settings-beside-the-features).

## Changing the set

From the terminal:

```bash
coding-features                    # what is on, and why
coding-features set knowledge off  # one feature
coding-features profile learning   # a tier or profile
coding-features explain knowledge  # why is this off? — names the layer that decided
coding-features run host           # where agents run
coding-features agents set claude,pi
```

`set` and `profile` apply the change at once (see [Apply tiers](#apply-tiers)); `--no-apply`
records it without starting or stopping anything. A feature switched on after install may need
install steps that never ran — `coding-features repair` runs them, and is idempotent.

### The Features editor

The dashboard edits the same file: **Health → Features**, or
[localhost:3032/features](http://localhost:3032/features) directly.

![The Features editor](../images/features-editor.png)

Each row carries its id, when the change takes effect, and whether it needs Docker. Beside the
list, **How the parts fit** draws the same switches as the system they compose: click a box to
switch that feature, or a family title — Learning, LLM & measurement, Guardrails & code,
Monitoring — to switch the whole family. Below the features, **Run agents in** and the agent list
edit the `run` and `agents` settings. Nothing happens until **Save & apply**.

The editor previews the whole dependency cascade before you commit to it. One click on Live
Session Logging takes LSL Redirect, Teams, Observations, Knowledge Base and Cluster with it — each
greyed out, each saying which dependency it is waiting on, and the footer counting what would
survive the save:

![Dependent features switching themselves off](../images/features-editor-dependencies.png)

A blocked feature's toggle is not merely greyed — it will not move. Turning Knowledge Base back on
from that state would be undone by the resolver a moment later, and a switch that silently flips
itself back is worse than one that refuses.

## The resolver

`lib/features/resolve.cjs` is the only thing that decides whether a feature is on. It is
CommonJS on purpose — the status line renders it on every tmux tick and cannot afford ESM
resolution — and it is mtime-cached, so a read costs a `stat()`.

Four layers, evaluated in order, last one wins:

| # | layer | scope |
|---|-------|-------|
| 1 | built-in defaults (all on) | the product — reached only by a checkout that was never installed |
| 2 | `<repo>/config/features.yaml` | the team — committed, shipped fully commented out |
| 3 | `~/.coding/features.yaml` | this machine — what `coding-features` and the dashboard write |
| 4 | `CODING_FEATURE_<ID>=on\|off` | this shell |

The installer always writes layer 3: the tier the user picked, or `harness` in an unattended
run (`install.sh`, `ask_feature_selection`). An absent `features.yaml` resolves to all-on,
which is the developer profile with `lsl-redirect` included, so no install is left without one.

Layer 2 exists so a project can pin what it needs without every developer configuring it by
hand; it ships entirely commented out, so it doubles as schema documentation in the place
you would look for it.

Every resolution carries a **reason string**, and every surface quotes it verbatim rather
than re-deriving one — `coding-features explain`, the status line tooltip, the dashboard
chip. That is what makes "why is this off" have exactly one answer.

## Dependencies

```
lsl ──▶ lsl-redirect
lsl ──▶ teams
lsl ──▶ observations ──▶ knowledge
            observations ──▶ cluster
llm-proxy ──▶ performance
```

`cluster` depends on `observations` because its routes (`/api/cluster`, `/api/routing`) are
served by obs-api, the `observations` daemon, which runs on the host. `teams` is the sharing
layer only: which repo a turn belongs to is core and stays on without it.

The rule is one-directional: **a dependent whose dependency is off is auto-disabled; a
dependency is never auto-enabled.** Off is an explicit instruction and is honoured exactly.
On-by-implication would start services nobody asked for, which is how a "minimal" install
quietly becomes a full one.

The resolver applies this transitively to a fixed point, and so does the dashboard's preview
— switching `lsl` off greys out `lsl-redirect`, `teams`, `observations`, `knowledge` and
`cluster`. The Features tab's map (**How the parts fit**) uses the same rule: a box whose
dependency is off will not switch on and says what is missing, and a family title switches
its members together but leaves off any member whose dependency outside the family is off. An editor that previewed
only one level was worse than one that previewed none, because the second surprise arrived
after the click.

## Settings beside the features

Two keys in the same layered files are choices rather than on/off switches:

| key | values | resolved by |
|-----|--------|-------------|
| `run` | `auto` (default), `box`, `strict-box`, `host` | where agents run. `resolveRun()`: `auto` is the box while `constraints` is on, else the host; an explicit `box` or `strict-box` with `constraints` off falls back to the host, with the reason recorded |
| `agents` | a list of `config/agents/*.sh` names | unknown names and an empty list are config errors; without the key every agent is offered, and plain `coding` launches `claude` while it is offered, else the first one |

Both live in layers 2 and 3, last one wins; with neither set, `run` is `auto` and every agent is
offered.

The box is how `constraints` is enforced (it runs under the guard), so the run mode follows
the same rule as a dependency: it is never switched back on for you.

**Job-class labelling** is a sub-switch of `llm-proxy` that does not live in these files. The
proxy owns it: `GET`/`PUT /api/job-classes/enabled` on rapid-llm-proxy, which writes this
machine's choice to its gitignored `llm-routing.machine.yaml` over the team's setting. The
Features tab reads and writes it there, under LLM Proxy and as a box on the map.

## Install tiers and profiles

`config/feature-profiles.yaml` names what each profile switches ON; everything it omits is
off, so a new feature never switches itself on in an existing profile.

| profile | on | offered by the installer |
|---------|----|--------------------------|
| `harness` | `llm-proxy`, `health`, `statusline` | yes, the default |
| `learning` | harness + `lsl`, `observations`, `knowledge`, `teams` | yes |
| `learning-perf` | learning + `performance` | yes |
| `everything` | learning-perf + `constraints`, `codegraph`, `cluster` | yes |
| `full` | everything + `lsl-redirect` | no — the developer profile |
| `minimal` | `statusline` | no — the baseline `--features=a,b` builds on |

No tier names `lsl-redirect`: it files turns it judges to be about the toolchain into the
tools repo, which for anyone not developing `coding` moves their own sessions out of their
project. Older names (`km`, `km-perf`, `proxy-only`, `logging-only`) still resolve as
aliases so an old `features.yaml` keeps working, but they are never listed.

The installer always asks for a tier, and each tier includes the one before. Pass it up front to
skip the prompt — from a checkout or through the release bootstrap:

```bash
./install.sh --features=learning
curl -fsSL https://github.com/fwornle/coding/releases/latest/download/coding-install.sh | bash -s -- --features=learning
```

## Fail-open and fail-closed are deliberately asymmetric

| kind of code | on an unparseable config | why |
|--------------|--------------------------|-----|
| anything that STARTS a process — launcher, service starter, CLI guards | **fail closed**: abort | half-starting a system is worse than not starting it |
| anything that DISPLAYS — status line, dashboard, coordinator checks | **fail open**: show everything, plus the error | a UI that silently drops half its content is indistinguishable from a broken build |

## Apply tiers

Not everything can apply instantly, and the editor labels each row with its tier rather than
implying they are all the same.

| tier | editor label | covers | mechanism |
|------|--------------|--------|-----------|
| `live` | `live` | status line, dashboard gating, coordinator checks, CLI gates | all read the mtime-cached resolver on next use — no restart |
| `apply` | `on save` | host daemons and container programs | `scripts/apply-features.mjs` diffs and starts/stops only the delta, immediately |
| `session` | `new sessions` | agent hooks | `--settings` is fixed at launch, so the next agent launch |

`apply` deliberately does not restart the world: `coding --claude` already does a full start,
and a config edit should cost the smallest disruption that makes the config true.

### Turning off the thing you are looking at

The dashboard is served *by* the `health` feature. Saving `minimal`, or switching Health
Monitoring off, from the editor therefore stops the editor. It asks first, and whatever terminal or
log the apply lands in prints the way back:

```
⚠️  Health Monitoring is now off: the coordinator and the dashboard have stopped.
    The dashboard cannot turn it back on, because the dashboard is part of it.
    To restore everything:  coding-features profile full
```

## What a pared-down install looks like

The status line is the fastest way to see the effect — a disabled feature contributes no badge at
all, rather than a greyed-out one:

`full` — everything on:

<span class="statusline">[🏥<span class="sl-green">●</span>] [AX<span class="sl-green">●</span><span class="sl-under">C</span><span class="sl-green">●</span>] [🔒72%<span class="sl-amber">●</span>7] [📚<span class="sl-green">●</span>] [N:OPEN P:AUTO] [🧠<span class="sl-green">●</span>] <span class="gauge gauge-ok">███░░░░░  46%</span> [📋8-9] 08:19</span>

`learning` — health, sessions, observations and the log tranche; the constraint badge goes with
its feature:

<span class="statusline">[🏥<span class="sl-green">●</span>] [AX<span class="sl-green">●</span><span class="sl-under">C</span><span class="sl-green">●</span>] [📚<span class="sl-green">●</span>] [N:OPEN P:AUTO] [🧠<span class="sl-green">●</span>] <span class="gauge gauge-ok">███░░░░░  47%</span> [📋8-9] 08:19</span>

`harness` — health, the network badge and the proxy badge; no session or knowledge badges,
because `lsl` and `observations` are off:

<span class="statusline">[🏥<span class="sl-green">●</span>] [N:OPEN P:AUTO] [🧠<span class="sl-green">●</span>] <span class="gauge gauge-ok">███░░░░░  47%</span> 08:19</span>

`minimal`:

<span class="statusline"><span class="gauge gauge-ok">███░░░░░  47%</span> 08:19</span>

The context gauge and the clock are core, not a feature, so they survive every profile. The
examples above come from real renders of `scripts/combined-status-line.js` with each tier's
features set through `CODING_FEATURE_<ID>` overrides (markup as produced by
`scripts/render-statusline-png.mjs --spans`), not typed from memory — hand-written bars on this
site had already drifted to ten-cell gauges and a split `[N:] [P:]` pair months after both changed.

## The three kinds of artifact

Adding a service, daemon, container program, tab or badge means declaring its feature, and
four mappings have to agree — `lib/features/daemons.mjs`, `scripts/apply-features.mjs`,
`docker/entrypoint.sh` and the architecture reference. `tests/features/*.test.mjs` fails the
build when they drift.

There is one artifact that fits neither table: **the ETM**. `enhanced-transcript-monitor.js`
is the writer behind `lsl`, and the health coordinator spawns it per project `detached` and
`unref()`ed — no launchd label, no supervisord program, and it outlives whoever started it.
It is therefore gated in three places rather than one:

| path | when `lsl` is off |
|------|-------------------|
| launch (`SERVICE_CONFIGS.transcriptMonitor`) | not started |
| coordinator safety-net sweep | does not spawn |
| coordinator reap | SIGTERMs every running ETM |
| apply (`reconcileEtm`) | SIGTERMs every running ETM |

The last two overlap on purpose: the coordinator can only reap while it is running, and
`minimal` and `harness` stop it in the same pass that switches `lsl` off.

## Why the API lives on the coordinator, not the dashboard

`/features` is served by the health coordinator on `:3034`. The dashboard runs *inside* the
`coding-services` container; the file it edits (`~/.coding/features.yaml`) is on the host,
and applying a change runs `launchctl` / `systemctl` / `schtasks`. `server.js`
reverse-proxies `/api/features` so the browser sees one origin. There is exactly one writer
implementation, `lib/features/write.mjs`.

## Docker

Only `knowledge`, `codegraph` and `constraints` need the container. With all three off,
`_start_services()` skips it entirely and the launcher never demands a daemon — which is what
makes `harness` and `minimal` work on a machine without Docker Desktop.

`health` deliberately does **not** need Docker: the coordinator and both dashboard servers
have host implementations, which is what lets `harness` run a dashboard on a machine with no
Docker Desktop at all.

## Reference

The engineering reference — the full feature→artifact matrix, port table, badge ownership,
and the coordinator health-check mapping — is `docs/architecture/features.md` in the repo.
