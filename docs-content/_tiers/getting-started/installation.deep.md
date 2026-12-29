Step-by-step guide to install coding on your system.

---

## Prerequisites

Before installing, ensure you have these tools:

=== "macOS"

    ```bash
    # Install prerequisites
    brew install git node jq tmux

    # Docker Desktop — learning tiers only
    brew install --cask docker
    ```

=== "Linux (Ubuntu/Debian)"

    ```bash
    # Install prerequisites
    sudo apt update && sudo apt install -y git nodejs npm jq tmux

    # Docker — learning tiers only
    curl -fsSL https://get.docker.com | sh
    sudo usermod -aG docker $USER  # Log out and back in
    ```

=== "Windows (WSL2)"

    1. Install [WSL2](https://docs.microsoft.com/en-us/windows/wsl/install) and enable systemd
       in the distribution (`/etc/wsl.conf`: `[boot]` / `systemd=true`) — the host services
       run as systemd user units and start at login. Without systemd they run under the
       coding supervisor instead (see below), which starts with `coding`, not at login
    2. Learning tiers: install [Docker Desktop](https://www.docker.com/products/docker-desktop)
       with WSL integration
    3. In WSL2:
       ```bash
       sudo apt update && sudo apt install -y git nodejs npm jq tmux
       ```
    4. Optional: `sudo apt install -y wslu` gives WSL `wslview`, which opens links in your
       Windows browser. Without it, coding falls back to `cmd.exe /c start`.

At least one agent CLI is required: Claude Code (`npm install -g @anthropic-ai/claude-code`)
or the GitHub Copilot CLI (`npm install -g @github/copilot`, the standalone `copilot`
command). The retired `gh copilot` extension is not used.

### Version Requirements

Required — the install aborts without these:

| Tool | Minimum Version | Check Command |
|------|----------------|---------------|
| Git | 2.0+ | `git --version` |
| Node.js | 22 LTS+ (18 and 20 are EOL) | `node --version` |
| npm | any | `npm --version` |
| Python | 3.x | `python3 --version` |
| curl, tar, `shasum` / `sha256sum` | any | `curl --version` — the one-liner downloads and verifies a release with these |
| Docker | 20+, running — **`learning` tiers and up only** | `docker info` |

Optional — reported, never fatal:

| Tool | Minimum Version | Consequence if absent |
|------|----------------|-----------------------|
| jq | 1.6+ | none — every use has a fallback |
| plantuml | any | installed later in the run, and skippable (a repo-local JAR is used instead) |
| tmux | 3.0+ | install completes fine; needed at **launch** time for status-bar rendering, not by the installer |

---

## Installation

Under `harness` everything runs on the host — the launcher, the agent CLI, the LLM proxy, the
health coordinator and the dashboard — and no container at all. From the `learning` tier up,
the `coding-services` container adds the knowledge services (semantic analysis, dashboard);
`everything` runs the constraint monitor and the code graph in it too. The launcher, the agent
CLI, the health coordinator, the LLM proxy and obs-api always stay on the host.

![Docker Architecture](../images/docker-architecture.png)

### Step 1: Get a release

```bash
curl -fsSL https://github.com/fwornle/coding/releases/latest/download/coding-install.sh | bash
```

`coding-install.sh` checks bash, curl, tar, a SHA-256 tool and Node.js 22+, finds the latest
release through the `releases/latest` redirect (not the rate-limited GitHub API;
`CODING_VERSION=x.y.z` pins one), downloads `coding-<version>.tar.gz` and its `.sha256`,
verifies, unpacks into `~/.coding/releases/<version>/`, points `~/.coding/releases/current`
at it, and runs `current/install.sh`. Everything registered afterwards names `current`, so
[`coding update`](updating.md) can swap releases without registering anything again.

#### Developing coding itself

To work on `coding`, install from a git checkout instead of a release:

```bash
git clone --recurse-submodules https://github.com/fwornle/coding ~/Agentic/coding
cd ~/Agentic/coding && ./install.sh
source ~/.zshrc
```

`--recurse-submodules` is not optional: several integrations are submodules, and the install
fails confusingly without them (cloned without? `git submodule update --init --recursive`).
A checkout is the `dev` channel: no release notice, and `coding update --pull` updates it with
git. The developer profile `full` adds `lsl-redirect` on top of `everything`.

### Step 2: The installer

Options pass through the one-liner after `bash -s --`.

![Installation flow](../images/installation-flow.png)

The installer will:

1. Print the impact manifest — every file, hook and background service this run may touch,
   before the first change (`--dry-run` stops here)
2. Ask the **agent scope** (default: only `coding` launches are observed; the alternative
   also observes bare `claude` / `copilot` / `opencode` by writing their global configs)
3. Ask the **tier** — `harness` · `learning` · `learning-perf` · `everything` — and write
   `~/.coding/features.yaml`. Every later step, the launcher, the container, the status line
   and the dashboard read that one file

    ![Which tier](../images/install-tier-menu.png)

4. Check network reachability (DNS, TCP, TLS) and configure a proxy for the install if it finds one
5. Offer each missing **system dependency** with `y` / `N` / `skip-all` — `skip-all` declines
   every remaining system change
6. Ask the **machine scope** — the name of this machine's runtime home `~/.coding/data/<scope>/`
   (caches only; what is shared lives in each repo, see
   [Per-Repo Tenancy](../architecture/tenancy.md)). Asked once and never overwritten, because
   renaming it moves the knowledge base
7. Ask which **GitHub instance** your private repositories go to: `github.com`, or your
   company's GitHub Enterprise host. The history and knowledge repo of every project is
   suggested there. The logins `gh` has are listed, and `<host>/<owner>` picks an
   organisation. Asked for a release install and a git checkout alike, and kept as `host:` in
   `~/.coding/repos.yaml`
8. With a learning tier: set up the coding checkout's own learning repo (`.coding/`)
9. Install the tier's parts — the LLM proxy always; Docker images, knowledge store and viewer
   from `learning` up
10. Add `coding`, `coding-features`, `semantic` and friends to your PATH
11. Install the tier's host services — launchd on macOS, systemd user units on Linux and WSL —
    and only for the features of the chosen tier. WSL without systemd runs the same units under
    the coding supervisor (`scripts/coding-supervisor.mjs`), which the installer starts and every
    `coding` launch restarts; the `/etc/wsl.conf` fix is printed too, because only systemd starts
    them at login
12. With `constraints` (the `everything` tier): open a browser page to enrol your **override
    factors** — how you approve an agent's rule bypass: Touch ID / Windows Hello, your phone
    (QR code), a security key, a password. Several are allowed; save the recovery codes it
    shows. Later: `coding guard enroll`. See [Guard & Overrides](../core-systems/agent-box-overrides.md)

With `constraints` on and the run mode left at *Automatic*, `coding` runs the agent in the
[agent box](../core-systems/agent-box.md): build its image once with `coding box build`, and
log the agent in once inside the box. `coding-features run host` runs agents on this machine
instead.

Unattended:

```bash
curl -fsSL https://github.com/fwornle/coding/releases/latest/download/coding-install.sh \
  | bash -s -- --yes --features=learning --history-host=github.com
```

An unattended run without `--history-host` asks nothing, leaves the instance unset and says so.

The default tier is `harness`. Changing the tier later needs no re-install:
`coding-features profile <tier>`.

What the installer keeps is in three places under `~/.coding/`: the code in `releases/`, your
settings in `features.yaml` and `teams.yaml`, runtime data in `data/`.

### Step 2a: See what it will change first

```bash
curl -fsSL https://github.com/fwornle/coding/releases/latest/download/coding-install.sh | bash -s -- --dry-run
```

This prints every path the installer may touch, grouped by scope, then exits
without changing anything at all. Through the one-liner, the release itself is still
downloaded and unpacked into `~/.coding/releases/` first; only the installer's own changes
are skipped. From a checkout, `./install.sh --dry-run` touches nothing. It is the authoritative list — this page
deliberately does not reproduce it, so it cannot go stale.

!!! info "Bare agents are not affected by default"
    Installing this project does **not** change how bare `claude`, `copilot` or
    `opencode` behave. Hooks, MCP servers and slash commands are supplied per
    launch by `bin/coding`; your shared config files are read, never written.

    The installer asks once whether you want them configured globally too — the
    default is **no**, recorded in `.env` as `CODING_AGENT_SCOPE=wrapper`. Opt in
    with `--global-agents`.

!!! warning "`--yes` does not mean 'yes to everything'"
    `--yes` auto-approves system changes but deliberately does **not** select
    global agent scope, and does not install the login-persistent LLM proxy
    service. Those need `CODING_INSTALL_GLOBAL_AGENTS=1` and
    `CODING_INSTALL_SYSTEM_SERVICES=1`. An unattended run must never silently
    reconfigure agents outside this project.

!!! note "Backups"
    Files the installer modifies are backed up **once**, as `<file>.coding-orig`,
    from before the installer first touched them. `./uninstall.sh` reports these
    rather than deleting them. Run `./install.sh --help` for the full flag and
    environment-variable list.

### Step 3: Reload Shell

```bash
source ~/.bashrc  # or ~/.zshrc for Zsh
```

### Step 4: Verify Installation

```bash
coding-features status            # the installed tier, feature by feature
curl -s localhost:3034/health     # the health coordinator
```

Then open the dashboard at [localhost:3032](http://localhost:3032): it should read
**Healthy**.

![Health dashboard](../images/system-healthy.png)

### Step 5: Start Coding

```bash
cd ~/my-project
coding
```

With a learning tier, the first launch in a repo asks where its learned data goes:

![First launch in a repo](../images/learning-repo-prompt.png)

![Coding Startup](../images/coding-startup-dockerized.png)

---

## What Gets Installed

| Component | Location | Purpose |
|-----------|----------|---------|
| `coding` command | `bin/` of the install (`~/.coding/releases/current/`, or your checkout) | Launch an agent with every enabled integration |
| `coding-features` | `bin/` of the install | Show / change the tier, single features, run mode and offered agents |
| `coding update` / `coding releases` | (part of `coding`) | Install a newer release or roll back ([Updating](updating.md)); list installed releases and switch between them |
| `coding sync` | (part of `coding`) | Commit, pull and push the per-repo learning repos |
| `coding box` / `coding guard` | (part of `coding`) | Agent box image, and override approvals (`everything`) |
| `semantic` | `bin/` of the install | Knowledge-base workflows (UKB) and ontology management (`learning`+) |
| `vkb` | `bin/` of the install | Open the knowledge viewer (`learning`+) |
| Dashboard | [localhost:3032](http://localhost:3032) | Health, sessions, insights, tokens, teams, features |
| Session logging | each repo's `.coding/history/` | Automatic transcript capture (`learning`+) |
| Host services | launchd / systemd user units | health coordinator, LLM proxy, obs-api, session capture — only the tier's |
| Containers (`learning`+) | Docker | semantic analysis, constraints, code graph, dashboard, Qdrant, Redis |
| Agent hooks + MCP | supplied per launch by `bin/coding` | written globally only with `--global-agents` |
| Live knowledge store | `~/.coding/data/<scope>/var/` | LevelDB + caches, machine-local |
| Learned data per repo | `<repo>/.coding/` | session logs, observations, insights, KB slice, usage — see [Per-Repo Tenancy](../architecture/tenancy.md) |

### Configuration Files Created

| File | Purpose |
|------|---------|
| `~/.coding/features.yaml` | the chosen tier / features |
| `~/.coding/repos.yaml` | the GitHub instance for private repos; per repo its learning repo remote, or skip (written on first launch) |
| `~/.coding/teams.yaml` | your teams (written by Dashboard → Teams) |
| `.env` | API keys and settings |
| `.env.ports` | Port configuration |

---

## Troubleshooting Installation

Work in this order, because the failures nest:

1. **Is Docker running?** (`learning` tiers and up) Not installed — running. This is the most
   common first-run failure.
2. **Has the shell been reloaded?** `source ~/.zshrc`, or open a new terminal.
3. **A git checkout only:** did the submodules come down? See [Submodules Missing](#submodules-missing).
4. **Then** the dashboard at [localhost:3032](http://localhost:3032), `coding-features status`,
   and [Verify & Repair](verify-repair.md) for anything remaining.

The sections below cover the specific cases.

### Docker Not Found

```bash
# Verify Docker is installed
docker --version

# Verify Docker daemon is running
docker info

# On macOS, ensure Docker Desktop is running
```

### "Docker is running, but this shell cannot use it yet"

On Linux and WSL, being added to the `docker` group only takes effect in a new login
shell. Open a new terminal, or run `newgrp docker`, then re-run the installer. If you are
not in the group yet, run `sudo usermod -aG docker $USER` first. With Docker Desktop on
WSL, also enable Settings → Resources → WSL integration for your distribution.

### Docker cannot pull or build behind a corporate proxy

The installer passes your shell's `HTTP(S)_PROXY` into image builds. A proxy on
`127.0.0.1` is reached as `host.docker.internal` under Docker Desktop, and through the
host network on a native engine. Docker itself also needs the proxy to pull images, and
the installer does not change that for you. When a build or pull fails with
`no such host`, `dial tcp` or `i/o timeout`, the installer reports it as a failure and
prints these steps:

- **Docker Desktop** (macOS, Windows/WSL): Settings → Resources → Proxies → Manual. Set
  HTTP and HTTPS to your proxy, and the bypass to `localhost,127.0.0.1,host.docker.internal`.
- **dockerd** (Linux, docker-ce in WSL): create
  `/etc/systemd/system/docker.service.d/http-proxy.conf`:
  ```ini
  [Service]
  Environment="HTTP_PROXY=http://proxy:port" "HTTPS_PROXY=http://proxy:port" "NO_PROXY=localhost,127.0.0.1"
  ```
  then run `sudo systemctl daemon-reload && sudo systemctl restart docker`.

Then re-run the installer. Without the images, the knowledge, code-graph and constraint
features cannot run, and the installer says so in its summary.

### No browser opens for `coding guard enroll`

`coding guard enroll` and `coding guard approve` always print the full link. Open it
yourself if no browser came up. On WSL the page has to be opened as
`http://localhost:3035/…` in your Windows browser, because passkeys refuse IP addresses.
If it does not load there, check WSL's localhost forwarding with
`curl.exe http://localhost:3035/health` from Windows.

### Permission Denied

```bash
# Fix Docker socket permissions (Linux)
sudo usermod -aG docker $USER
# Open a new terminal (or: newgrp docker)

# Fix directory permissions
chmod -R 755 ~/Agentic/coding
```

### Submodules Missing

```bash
cd ~/Agentic/coding
git submodule update --init --recursive
```

### Port Conflicts

```bash
# Check what's using a port (obs-api shown)
lsof -i :12436

# Change ports in .env.ports
cat .env.ports
```

### Reinstallation

To completely reinstall:

```bash
cd ~/Agentic/coding

# Stop all services
docker compose -f docker/docker-compose.yml down 2>/dev/null
pkill -f "coding"

# Clean state (preserves knowledge base)
rm -f .transition-in-progress

# Reinstall: re-run the installer of the current release (a checkout: ./install.sh)
~/.coding/releases/current/install.sh
```

---

## Next Steps

- [Verify Installation](verify-repair.md) - Detailed verification and repair
- [Configuration](configuration.md) - API keys and provider setup
- [First Usage](index.md#first-usage) - Start using coding

---

## Related Documentation

- [Troubleshooting](../reference/troubleshooting.md) - Common issues and solutions
