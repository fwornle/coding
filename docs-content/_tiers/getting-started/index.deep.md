## How the pieces fit

![Agent launched by coding](../images/coding-startup-dockerized.png)

`coding` is a launcher. It resolves which features are on (`~/.coding/features.yaml`, written
by the installer), starts or reuses what those features need, prepares the repo's learning
checkout, and opens the agent CLI inside a tmux session carrying the shared status bar.

| Runs on the host | Runs in Docker (`learning` tiers and up) |
|---|---|
| the launcher, the agent CLI | `coding-services` — semantic analysis (UKB), constraint monitor, code graph, dashboard |
| health coordinator `:3034`, LLM proxy `:12435`, obs-api `:12436` | Qdrant (vectors), Redis |
| session loggers, sub-agent capture, sweepers (launchd / systemd user units) | |

With only `harness` features on, the launcher never starts Docker.

![Docker Architecture](../images/docker-architecture.png)

---

## Prerequisites

| Tool | Required | Purpose |
|------|----------|---------|
| **Node.js 22 LTS+** | yes | the launcher and every host service (18/20 are EOL) |
| **curl**, **tar**, `shasum` / `sha256sum` | yes | the one-line installer: download and verify a release |
| **Git** | yes | the repo, submodules, learning repos |
| **jq** | yes | JSON processing in scripts |
| **tmux** | yes | session wrapping and the status bar |
| **Docker** | `learning` and up | container runtime (Docker Desktop or Engine), running |
| **gh** | optional | logged in to `bmw.ghe.com`, it lets the first launch in a repo create its private `<repo>-history` for you |

macOS, Linux, and Windows through **WSL** (with systemd enabled) are supported.

=== "macOS"

    ```bash
    brew install git node jq tmux gh
    brew install --cask docker        # learning tiers only
    ```

=== "Linux (Ubuntu/Debian)"

    ```bash
    sudo apt update && sudo apt install -y git nodejs npm jq tmux gh
    curl -fsSL https://get.docker.com | sh   # learning tiers only
    ```

    Host services run as systemd **user** units; `loginctl enable-linger $USER` keeps them
    running after logout.

=== "Windows (WSL2)"

    Install inside a WSL2 distribution, preferably with systemd enabled (`/etc/wsl.conf`:
    `[boot]` `systemd=true`), then as on Linux. Without systemd the background services
    run under the coding supervisor, which `coding` restarts at every launch. Docker Desktop's WSL integration provides
    Docker for the learning tiers. There is no native Windows installer.

---

## Install and its flags

```bash
curl -fsSL https://github.com/fwornle/coding/releases/latest/download/coding-install.sh | bash
source ~/.zshrc         # or ~/.bashrc
```

The one-liner installs the latest release into `~/.coding/releases/<version>/` and runs its
installer, which asks for agent scope and tier. Developing `coding` itself: clone it with
`--recurse-submodules` and run `./install.sh` in the checkout instead.

![Which tier](../images/install-tier-menu.png)

Installer flags go after `bash -s --` (e.g. `curl -fsSL https://github.com/fwornle/coding/releases/latest/download/coding-install.sh | bash -s -- --features=learning`):

| Flag | Effect |
|---|---|
| `--dry-run` | print the impact manifest and stop — nothing changes |
| `--features=<tier>` | choose the tier without asking (`harness`, `learning`, `learning-perf`, `everything`, or a feature list) |
| `--yes` | unattended; take the defaults |
| `--global-agents` | also observe bare `claude` / `copilot` / `opencode` (writes their global configs) |

An unattended install of a tier combines the two:

```bash
curl -fsSL https://github.com/fwornle/coding/releases/latest/download/coding-install.sh \
  | bash -s -- --yes --features=learning
```

The installer first lists everything it would touch, then asks its two questions and installs
only what the chosen tier needs.

Everything is reversible with `uninstall.sh` (in the release folder or the checkout). The full
flow, with every prompt, is on [Installation](installation.md); keeping it current is under
[Staying up to date](#staying-up-to-date) below.

---

## What each tier installs

| Feature | `harness` | `learning` | `learning-perf` | `everything` |
|---|:-:|:-:|:-:|:-:|
| launcher, status line, health monitoring | ✓ | ✓ | ✓ | ✓ |
| LLM proxy + token measurement | ✓ | ✓ | ✓ | ✓ |
| live session logging (LSL) | | ✓ | ✓ | ✓ |
| observations → digests → insights, UKB, knowledge viewer, teams | | ✓ | ✓ | ✓ |
| performance measurement, experiments, kgbench | | | ✓ | ✓ |
| constraints, code graph, cluster tab | | | | ✓ |

Docker is needed from `learning` up; `harness` runs without it.

### Configuring what runs

The tier is only a starting point. Twelve features can be switched one by one, and two
settings decide where agents run and which ones `coding` offers:

```bash
coding-features status                 # the resolved set, with the reason for anything off
coding-features profile everything     # switch tier (a reset: clears single overrides)
coding-features set constraints off    # one feature
coding-features run host               # run agents on this machine instead of the agent box
coding-features agents set claude,pi   # offer only these agents
```

**Dashboard → Features** does the same with switches, plus a map of how the parts depend on
each other. Click a box to switch it, or a family title to switch the whole family; nothing
changes until **Save & apply**. A feature whose dependency is off cannot be switched on, and
switching a dependency off takes its dependents with it.

![Features tab with the map](../images/features-editor.png)

API keys, ports and where things are kept: [Configuration](configuration.md).

---

## Verification

![Health dashboard](../images/system-healthy.png)

- **Status line** — `[🏥●]` green = healthy; each other badge belongs to one feature and is
  absent when that feature is off.
- **Dashboard** — [localhost:3032](http://localhost:3032), **Run Verification** for an
  on-demand pass.
- **Shell** — `coding-features status`, `curl -s localhost:3034/health`.

[Full Verification Guide](verify-repair.md){ .md-button }

---

## First usage

### Start a session

```bash
cd ~/my-project
coding                     # Claude Code (the default)
coding pi                  # or copilot, opencode, claude — same as --pi etc.
coding --project DIR       # another directory
coding --dry-run           # resolve everything, launch nothing
```

The agent opens inside a tmux session with the shared status bar along the bottom. Launching
the agent's own CLI directly skips session logging, knowledge injection and health
monitoring — prefer `coding`.

### The learning repo

With a learning tier, the first launch in a repo asks where its learned data goes:

![First launch in a repo](../images/learning-repo-prompt.png)

Enter creates a private `<repo>-history` (via `gh`), a teammate's URL clones and shares
theirs, `skip` keeps the data local and untracked. Never asked again for that repo. Everything
learned in the repo is then kept in its `.coding/` folder: session logs, observations,
insights, knowledge-graph slice, token usage. Commits happen automatically; pushing is always
your call (see [Share with your team](#share-with-your-team)). See
[Per-Repo Tenancy](../architecture/tenancy.md).

### Look at what was learned

- **Dashboard** — Observations, Digests and Insights tabs at
  [localhost:3032](http://localhost:3032).
- **Knowledge viewer** — the graph, filtered by your active teams: `vkb` (opens
  [127.0.0.1:3032/viewer/coding](http://127.0.0.1:3032/viewer/coding)).

### Update the knowledge base

The knowledge-base update is the `wave-analysis` workflow of the `semantic` CLI:

```bash
semantic workflow run wave-analysis --team coding           # production pass, real LLM calls
semantic workflow run wave-analysis --team coding --debug   # mock LLM, single-stepping
```

Within an agent session you can just ask for it in chat: the keyword "ukb" (or "ukb full")
makes the agent's `/semantic` skill run the first command, "ukb debug" the second. `ukb` is
not a shell command. The run goes on in the background for 10–20 minutes; follow it on the
dashboard.

### Share with your team

```bash
coding sync               # what each learning repo has to push / pull
coding sync --push        # asks, then pushes
```

Group repos into teams in **Dashboard → Teams**; the knowledge viewer follows that selection.

[Teams & Shared Learning](../guides/teams.md){ .md-button }

### Staying up to date

The health coordinator checks for a new release every six hours. When one is out, the status
line shows `[⬆ x.y.z]` (click it to update) and the dashboard shows a banner.

```bash
coding update --check      # is there a newer release? installs nothing
coding update              # download, verify, install beside, switch, restart
coding update --rollback   # switch back to the release before
coding releases status     # which releases are installed, which one is current
```

Your settings and data live outside the release folders, so an update or a rollback does not
touch them. See [Updating](updating.md).

---

## Next steps

<div class="grid cards" markdown>

-   :material-cog:{ .lg .middle } **Configuration**

    ---

    Set up API keys for LLM providers

    [:octicons-arrow-right-24: Configure](configuration.md)

-   :material-wrench:{ .lg .middle } **Verify & Repair**

    ---

    Troubleshoot installation issues

    [:octicons-arrow-right-24: Verify](verify-repair.md)

-   :material-account-group:{ .lg .middle } **Per-Repo Tenancy**

    ---

    Where learned data lives and how teams share it

    [:octicons-arrow-right-24: Read](../architecture/tenancy.md)

</div>
