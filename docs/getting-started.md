# Getting Started with Coding

Complete guide to installing, configuring, and using the unified semantic analysis & knowledge management system.

> **⚠️ IMPORTANT:** The `ukb` command-line tool has been removed. Knowledge base updates are now triggered exclusively through the MCP semantic-analysis server workflow (accessible only via Claude Code agents with MCP access). This prevents confusion caused by the shell command not having access to the MCP server.

## Prerequisites

`./install.sh` distinguishes what it genuinely needs from what merely improves
things. Only the first group can stop an install.

### Required — the install aborts without these

| Tool | Why |
|---|---|
| **git** | clones submodules |
| **node** (22 LTS or newer) | runs everything — see the note below |
| **npm** | installs dependencies |
| **python3** | knowledge-graph tooling |
| **curl** | network preflight and downloads |
| **Docker** (20+), running | all services run as containers — see below |

### Optional — reported, never fatal

| Tool | Consequence if absent |
|---|---|
| **jq** | none: every use has a non-jq fallback |
| **make + C++ compiler** | needed only when a native module has no prebuilt binary for your Node version (e.g. Node newer than 24). The installer checks first and offers `build-essential` on Ubuntu/Debian |
| **plantuml** | installed later in the run, and skippable — a repo-local JAR is used as a fallback |
| **tmux** | install completes fine. Needed **at launch time** for status-bar rendering, and enforced there (`config/agents/copilot.sh`), not by the installer. Not available natively on Windows |

> **On the Node version:** supported is **22 to 24 (LTS)**. Services run on
> `node:22-bookworm` in Docker, and 18 and 20 are past end-of-life. 24 is the
> newest LTS the native modules are tested on: `nvm install node` gives you the
> newest *Current* release (26 at the time of writing), for which a native module
> may have no prebuilt binary and has to be compiled. Outside the range the
> installer warns and, if nvm is installed, offers to switch to 24 (`nvm install
> 24`, `nvm alias default 24`); the other version stays installed. It never
> aborts on the Node version alone.

> **On Docker:** the tiers above `harness` need it (knowledge, code graph and
> constraints run as containers). The installer checks it **before** installing
> anything, together with the Node version and the build tools (`make` and a C++
> compiler, which a fresh Ubuntu/WSL lacks). On Linux and WSL it offers to install
> what is missing (`build-essential`; Docker Engine as `docker.io` with compose,
> or the WSL-integration steps for Docker Desktop) and then lists whatever still
> blocks in one report, instead of stopping at each missing tool in turn.
> `install.sh --ci` records these as failures and carries on, so a portability
> run completes.

The installer runs a network preflight **before** `npm install`, separating DNS
from TCP from TLS, and configures a proxy for the install if it detects one. If
you are behind a corporate proxy, that is handled; see
[Host impact and install scope](./install-scope-and-host-impact.md).

### Install Prerequisites

**macOS:**
```bash
/bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"
brew install git node@22 python3 curl     # required (node 22 LTS or newer)
brew install jq plantuml tmux             # optional, but recommended
brew install --cask docker                # required, and must be running
```

**Linux (Ubuntu/Debian):**
```bash
sudo apt update
sudo apt install git python3 curl               # required
sudo apt install build-essential                # make + C++ compiler (the installer offers this too)
# Node 24 LTS (22 also works) — Ubuntu's own 'nodejs' package is 18, which is EOL:
curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash - && sudo apt install -y nodejs
# or with nvm: nvm install 24 && nvm alias default 24
sudo apt install jq plantuml tmux              # optional, but recommended
# Docker: https://docs.docker.com/engine/install/ubuntu/
```

**Windows — WSL only.** There is no native Windows install (`bin/coding.bat` only
points here). Install WSL, then follow the Linux steps inside the distribution:
```powershell
wsl --install            # once, from an elevated PowerShell; reboot if asked
wsl                      # open the distribution, then continue with the Linux steps
```
The background services (health coordinator, observations API, session capture,
sweepers) are systemd user units, so the distribution needs systemd. It is on by
default for distributions installed since late 2022; check with
`systemctl --user status`. If that says "Failed to connect to bus":
```bash
printf '[boot]\nsystemd=true\n' | sudo tee -a /etc/wsl.conf
wsl.exe --shutdown       # then reopen the distribution and re-run ./install.sh
```
Without systemd the installer runs the same services under the coding supervisor
instead. It is started by the installer and by every `coding` launch, but not at login, so
after `wsl --shutdown` or a reboot the services are down until you next run `coding`.
Check them with `node ~/.coding/releases/current/scripts/coding-supervisor.mjs status`.
Enabling systemd and re-running `./install.sh` moves them to systemd.

**Linux background services.** They run under your user manager
(`systemctl --user list-units 'obs-api*' 'health-coordinator*'`, logs in
`<coding>/.logs/` and `journalctl --user -u <name>`). Without lingering they stop at
logout; on a headless or ssh-only account run `sudo loginctl enable-linger $USER`.

---

## Installation

### 30-Second Quick Install

```bash
# Clone the repository with submodules
git clone --recurse-submodules <repository-url> ~/Agentic/coding
cd ~/Agentic/coding

# Run the installer
./install.sh

# Reload your shell
source ~/.bashrc  # or ~/.zshrc on macOS
```

### Re-running the installer

Re-runs are **incremental**. The expensive steps (the npm installs of the root
package and each integration) are recorded in `~/.coding/install-state/` when
they finish cleanly; a re-run skips a step whose inputs did not change (its
lockfile, the submodule commit, the Node major, the selected features, the
step's own code) and whose output (`node_modules`) still exists. A step that
ended with a warning or failure runs again. Earlier answers (agent scope, tier)
are kept. So after fixing whatever an install reported, just run `./install.sh`
again.

| option | effect |
|---|---|
| `--clean` | full install: forget the record and remove the `node_modules` folders the installer created |
| `--reconfigure` | ask the questions (agent scope, tier) again |
| `--redo <step>[,<step>]` | run these steps even if recorded, e.g. `--redo install_constraint_monitor` |

### Choosing a tier

The installer asks which tier to install. Each tier includes the one above it:

| tier | what you get | Docker |
|------|--------------|--------|
| **harness** (default) | agent launcher, status line, health monitoring (coordinator + dashboard), LLM proxy with token measurement | not needed |
| **learning** | harness + session logging (LSL), online learning (observations, digests, insights), UKB batch learning, knowledge viewer | required |
| **learning-perf** | learning + performance measurement | required |
| **everything** | learning-perf + constraints (guardrails) + code graph (graphify) | required |

Pick one without the prompt with `./install.sh --features=<tier>`. An unattended run
(`--yes` / `--ci`) with no selection installs `harness`. Re-running `./install.sh`
interactively asks again, with your current tier as the default; `coding-features profile
<tier>` or the dashboard's **Features** tab change it without reinstalling.

Every tier needs the LLM proxy, which is cloned from
[github.com/fwornle/rapid-llm-proxy](https://github.com/fwornle/rapid-llm-proxy) (inside
the corporate network, from the internal repository, which adds the corporate gateway
provider). Set `RAPID_LLM_PROXY_REPO` to use another location; an existing checkout is
used as it is.
Details: [Feature modularity](./architecture/features.md).

**Note**: The repository uses git submodules for integration components (memory-visualizer, semantic-analysis, constraint-monitor, graphify). The `--recurse-submodules` flag ensures all submodules are initialized during clone.

### Installation Safety

The installer follows a **non-intrusive installation policy**: it will NEVER modify system tools or configurations outside the coding repository without your explicit consent.

**Confirmation Prompts:**
When the installer detects missing system dependencies (Node.js, Python, jq, etc.), it will:
1. Display what action is requested
2. Show potential risks (e.g., "May upgrade existing packages")
3. Ask for confirmation before proceeding

**Response Options:**
- `y` - Proceed with this specific change
- `N` (default) - Skip this change, continue installation
- `skip-all` - Skip ALL system-level changes for the rest of installation

**Example Prompt:**
```
╔══════════════════════════════════════════════════════════════════════╗
║               SYSTEM MODIFICATION REQUEST                            ║
╠══════════════════════════════════════════════════════════════════════╣
║ Action: Install Node.js via Homebrew                                 ║
║ Risk:   This may upgrade existing packages and break other tools     ║
╚══════════════════════════════════════════════════════════════════════╝
Proceed? [y/N/skip-all]:
```

**Shell Configuration Backup:**
Before modifying your shell configuration, the installer:
1. Copies the original **once**, to `<file>.coding-orig`, if that copy does not
   already exist — the state from before this project ever touched the file
2. Asks for confirmation before making changes
3. Writes a single marked block (`# === CODING TOOLS START/END ===`) for easy identification
4. Verifies the modified configuration is syntactically valid

Only `$SHELL_RC` (the rc file for your login shell) is touched — not all four of
`.bashrc`, `.bash_profile`, `.zshrc`, `.zprofile`. `./uninstall.sh` reports the
`.coding-orig` files rather than deleting them, so the original is always
recoverable.

### What Gets Installed

1. **Core Commands**
   - `coding` - Launch Claude Code with all integrations
   - `vkb` - View Knowledge Base (web visualization)

2. **Integration Components**
   - Semantic Analysis Server (14 agents)
   - Constraint Monitor
   - Memory Visualizer (web UI)

3. **Shell Integration**
   - Global commands accessible from any directory
   - Environment variables (`CODING_TOOLS_PATH`, `CODING_REPO`)
   - Claude Code MCP configuration

4. **Monitoring Systems**
   - Live Session Logging (LSL)
   - Constraint enforcement hooks
   - 4-layer health monitoring

5. **Local LLM Support (Optional)**
   - Docker Model Runner (DMR) - llama.cpp via Docker Desktop
   - Automatic GPU detection (Metal/CUDA/ROCm/CPU)
   - Cross-platform configuration (DMR_HOST for Windows containers)
   - Default model download (`ai/llama3.2`)
   - CLI tool (`llm`) for command-line inference

### Managing Git Submodules

The repository uses git submodules for integration components. Here's how to manage them:

**Update All Submodules:**
```bash
# Update all submodules to latest versions
git submodule update --remote

# Or update a specific submodule
git submodule update --remote integrations/memory-visualizer
```

**Initialize Missing Submodules:**
```bash
# If you cloned without --recurse-submodules
git submodule update --init --recursive

# Or initialize a specific submodule
git submodule update --init integrations/semantic-analysis
```

**Submodule Structure:**
- `integrations/constraint-monitor` (Own repo - SSH)
- `integrations/memory-visualizer` (Own repo - SSH)
- `integrations/semantic-analysis` (Own repo - SSH)

---

## Docker Deployment (Alternative)

For teams or users who prefer containerized deployments, the coding system supports Docker mode with HTTP/SSE transport for MCP servers.

### Benefits of Docker Mode

- **Persistent Services**: MCP servers run continuously, surviving session restarts
- **Isolated Databases**: Qdrant and Redis run in containers
- **Consistent Environment**: Same behavior across different machines

### Docker Prerequisites

```bash
# macOS
brew install --cask docker

# Linux
curl -fsSL https://get.docker.com | sh
```

### Launch

```bash
coding --claude
```

The `coding --claude` command automatically:
1. Starts all containers via Docker Compose
2. Waits for health checks to pass
3. Launches Claude wired to the containerized MCP servers

### Verify Health (Optional)

```bash
# Check container status
docker compose -f docker/docker-compose.yml ps

# Check MCP server health endpoints
curl http://localhost:3848/health  # semantic-analysis
curl http://localhost:3849/health  # constraint-monitor
```

### Docker Port Mapping

| Service | Port | Protocol |
|---------|------|----------|
| Semantic Analysis SSE | 3848 | HTTP/SSE |
| Constraint Monitor SSE | 3849 | HTTP/SSE |
| Graphify MCP | 3851 | HTTP |
| VKB Server | 8080 | HTTP |
| Qdrant | 6333/6334 | HTTP/gRPC |
| Redis | 6379 | TCP |

### GPU on Linux (optional)

On a Linux host (WSL included) with an NVIDIA GPU, the `coding-services`
container gets the GPU and a matching CUDA build of PyTorch for its embedding
model. Everything that builds or starts the stack decides this the same way
(`bin/coding-compose`, `lib/docker/compose.mjs`): the launcher, `install.sh`,
the updater and the agent box's approved `coding svc up` / `rebuild`.

| Needs | Check |
|-------|-------|
| an NVIDIA driver | `nvidia-smi` works |
| the [NVIDIA Container Toolkit](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/install-guide.html), registered with Docker | `docker info` lists an `nvidia` runtime |

```bash
coding-compose --explain     # what this host gets, and why
```

- `CODING_GPU=auto` (default) passes the GPU through only when both checks
  pass; `off` never does; `on` skips the runtime check (Docker Desktop's WSL
  backend serves GPUs without listing one) and fails when there is no Linux
  host or no driver.
- PyTorch follows the driver: the newest of `cu130`/`cu129`/`cu128`/`cu126` it
  supports, else `cpu`. `CODING_TORCH_BACKEND=<tag>` overrides it. macOS always
  builds `cpu` (Docker Desktop has no GPU access).
- The image records its torch build. If a host gains its GPU after the image
  was built, `coding-compose up` warns that it needs a rebuild:
  `coding-compose build coding-services && coding-compose up -d coding-services`.
- **Box mode:** the agent box itself never gets a GPU. The decision is made on
  the host from the host's environment; an agent in the box has no Docker
  socket and reaches compose only through the guard's signed-grant
  `svc up`/`svc rebuild`, which the guard daemon runs on the host with the same
  decision. `box` and `strict-box` therefore need no separate GPU setting.

See [Docker Deployment Guide](../docker/README.md) for detailed configuration.

---

## Configuration

### API Keys Setup

Create `.env` file with your API keys:

```bash
cp .env.example .env
```

Edit `.env`:

```env
# LLM Provider (configure at least ONE - the system is provider-agnostic!)
# Groq (recommended - fastest and cheapest)
GROQ_API_KEY=your-groq-key-here

# Anthropic (high quality - Claude Opus 4.6, Sonnet 4.5, Haiku 4.5)
ANTHROPIC_API_KEY=sk-ant-your-key-here

# OpenAI (GPT-4.1, o4-mini)
OPENAI_API_KEY=sk-your-openai-key-here

# Google Gemini (Gemini 2.5 Flash/Pro)
GOOGLE_API_KEY=your-google-key-here

# GitHub Models (free tier OpenAI models)
GITHUB_TOKEN=ghp_your-token-here

# Local models via Docker Model Runner (recommended - auto-configured by installer)
# DMR uses llama.cpp with automatic GPU detection (Metal/CUDA/CPU)
DMR_PORT=12434
DMR_HOST=localhost  # Use host.docker.internal on Windows

# Legacy: llama.cpp fallback (if DMR unavailable)
LOCAL_MODEL_ENDPOINT=http://localhost:11434

# Browser automation (if using playwright-cli skill)
LOCAL_CDP_URL=ws://localhost:9222

# Automatically set by installer
CODING_TOOLS_PATH=/Users/<username>/Agentic/coding
CODING_REPO=/Users/<username>/Agentic/coding
```

### Port Configuration

All service ports are centralized in `.env.ports`. This is the **single source of truth** for port assignments:

```bash
# Key ports (see .env.ports for complete list)
VKB_PORT=8080                    # Knowledge visualization
CONSTRAINT_DASHBOARD_PORT=3030   # Constraint monitor UI
CONSTRAINT_API_PORT=3031         # Constraint monitor API
SYSTEM_HEALTH_DASHBOARD_PORT=3032  # Health dashboard UI
SYSTEM_HEALTH_API_PORT=3033      # Health dashboard API
GRAPHIFY_MCP_PORT=3851           # Graphify code-graph MCP (HTTP)
DMR_PORT=12434                   # Docker Model Runner (local LLM)
```

The startup scripts (`bin/coding`, `scripts/start-services-robust.js`) automatically read these ports. To customize:

1. Edit `.env.ports` with your preferred ports
2. Restart services with `bin/coding`

**Note:** Docker services (Graphify, Constraint Monitor) receive port configuration via environment variables at startup time, ensuring the submodule docker-compose files don't need modification.

**Note:** The system works with ANY coding agent (Claude Code, GitHub CoPilot, Cursor, etc.) and ANY LLM provider. Provider SDKs are installed as optional dependencies - only install what you need:

```bash
# Install only providers you'll use
npm install groq-sdk              # For Groq
npm install @anthropic-ai/sdk     # For Anthropic
npm install openai                # For OpenAI or local models
npm install @google/generative-ai # For Gemini
```

See [provider-configuration.md](provider-configuration.md) for detailed provider setup.

### MCP Configuration

The installer automatically configures Claude Code MCP settings. Manual configuration location:

**macOS:**
```
~/Library/Application Support/Claude/claude_desktop_config.json
```

**Linux:**
```
~/.config/Claude/claude_desktop_config.json
```

**Windows:**
```
%APPDATA%/Claude/claude_desktop_config.json
```

---

## Verification

### Test Installation

The test script operates in three modes for safety:

```bash
# Check-only mode (DEFAULT) - reports issues without making changes
./scripts/test-coding.sh
./scripts/test-coding.sh --check-only

# Interactive mode - prompts before each repair action
./scripts/test-coding.sh --interactive

# Auto-repair mode - fixes coding-internal issues automatically
./scripts/test-coding.sh --auto-repair

# Show help
./scripts/test-coding.sh --help
```

**Mode Descriptions:**
- **`--check-only`** (default): Only reports issues, never modifies anything. Safe to run anytime.
- **`--interactive`**: Asks for confirmation before each repair action.
- **`--auto-repair`**: Automatically repairs coding-internal issues (node_modules, dist folders). Never auto-installs system packages.

**Important**: The test script will NEVER auto-install system packages (Node.js, Python, jq). If these are missing, it will suggest the commands you can run manually.

```bash
# This verifies:
# ✓ All commands available
# ✓ MCP servers configured
# ✓ Knowledge base working
# ✓ Integration components installed
# ✓ Claude Code integration
```

### Manual Verification

```bash
# Test commands
vkb --version
coding --help

# View the knowledge graph
vkb  # Should open browser to http://localhost:8080

# Test Claude Code integration
coding  # Launches Claude Code with all MCPs
```

---

## First Usage

### Start Claude Code with Integrations

```bash
# Launch Claude Code with all systems
coding

# Or specify project
coding --project ~/Agentic/my-project

# Pick a specific AI agent (bare word or flag: `coding pi` = `coding --pi`)
coding claude      # Claude Code (default)
coding copilot     # GitHub CoPilot
coding opencode    # OpenCode
coding pi          # Pi
```

### Knowledge Base Updates

Knowledge base updates are triggered exclusively through the MCP semantic-analysis server (accessible only via Claude Code agents with MCP access).

Within a Claude Code session, use these commands:

```
# Incremental analysis (faster - recent changes only)
"ukb" or "update knowledge base"

# Full analysis (thorough - entire codebase)
"full ukb" or "fully update knowledge base"
```

To view the knowledge graph:
```bash
vkb  # Opens browser to http://localhost:8080
```

### Use Semantic Analysis

Within Claude Code session:

```
# Analyze current codebase
determine_insights {
  "repository": ".",
  "depth": 10
}

# Generate project documentation (full analysis)
execute_workflow {
  "workflow_name": "complete-analysis"
}

# Incremental analysis (faster, recent changes)
execute_workflow {
  "workflow_name": "incremental-analysis"
}
```

---

## Network Setup (Corporate/Proxy)

### Automatic Network Detection

The launcher automatically detects your network environment at startup and configures proxy settings — no manual intervention needed. This ensures `coding` works reliably in all environments:

| Environment | CN Detection | Proxy Config | External Access |
|-------------|-------------|--------------|-----------------|
| Corporate network + proxy | Auto-detected | Auto-configured | Via proxy |
| Corporate network, no proxy | Auto-detected | Warning shown | Limited |
| Public network + proxy set | Skipped | Uses existing | Direct |
| Public network, no proxy | Skipped | None needed | Direct |

### How CN Detection Works

The launcher uses a **3-layer detection strategy** with graceful fallbacks:

1. **Environment override** (instant) — `CODING_FORCE_CN=true|false` skips auto-detection entirely. Useful for testing or when behind VPN.

2. **SSH probe** (5s timeout) — Tests SSH access to the corporate GitHub instance. Case-insensitive response matching handles different server response formats.

3. **HTTPS fallback** (5s timeout) — If SSH fails (e.g. port blocked), tries HTTPS access to the same host. Both methods use strict timeouts to prevent hangs on unreliable networks.

If all methods fail, the system assumes **public network** and proceeds normally.

### Automatic Proxy Configuration

When inside a corporate network, the launcher:

1. **Checks existing proxy** — If `HTTP_PROXY` is already set and working, does nothing
2. **Tests external access** — Tries reaching `https://google.de` to verify connectivity
3. **Auto-detects local proxy** (proxydetox) — Probes `127.0.0.1:3128` for a running proxy service
4. **Configures environment** — Sets `HTTP_PROXY`, `HTTPS_PROXY`, `http_proxy`, `https_proxy`, and `NO_PROXY` (excluding `localhost`, `127.0.0.1`, and internal domains)
5. **Verifies** — Re-tests external access after configuration to confirm the proxy works

If no proxy can be found, the launcher continues with a warning:
```
WARNING: Inside CN but no proxy available
  Docker pulls, npm installs, and external API calls may fail
```

### Manual Proxy Configuration

If auto-detection doesn't suit your environment, configure manually:

```bash
# Set git proxy
git config --global http.proxy http://proxy:8080
git config --global https.proxy http://proxy:8080

# Set npm proxy
npm config set proxy http://proxy:8080
npm config set https-proxy http://proxy:8080

# Set environment variables
export HTTP_PROXY=http://proxy:8080
export HTTPS_PROXY=http://proxy:8080
```

### Override CN Detection

For testing or non-standard setups:

```bash
# Force CN mode (skip auto-detection)
CODING_FORCE_CN=true coding --claude

# Force public mode (skip auto-detection)
CODING_FORCE_CN=false coding --claude
```

### Internal Mirrors

When inside a corporate network, the installer automatically uses internal mirrors for:
- memory-visualizer (CN mirror with team modifications)
- Other components (graceful fallback to public repos)

---

## Troubleshooting

### Commands Not Found

```bash
# Reload shell configuration
source ~/.bashrc  # or ~/.zshrc on macOS

# Or start new terminal session

# Verify PATH
echo $PATH | grep coding

# If missing, reinstall
./install.sh --update-shell-config
```

### Permission Errors

```bash
# Make scripts executable
chmod +x install.sh
chmod +x bin/*

# Run installer
./install.sh
```

### MCP Servers Not Loading

```bash
# Check MCP configuration
cat ~/.config/Claude/claude_desktop_config.json

# Reinstall MCP config
bash -c 'source ./install.sh && setup_mcp_config'   # regenerate only the MCP config

# Check server logs
ls ~/.claude/logs/mcp*.log
```

### Knowledge Base Issues

```bash
# Check knowledge-export files exist
ls -la .data/knowledge-export/*.json

# If missing, the graph database will create them automatically

# Check environment variables
echo $CODING_TOOLS_PATH
echo $CODING_REPO

# Test knowledge base via Claude Code session
# Run "ukb" or "update knowledge base" within Claude Code
```

**Note**: There is no `ukb` shell command. Knowledge base updates are triggered exclusively through the MCP semantic-analysis server within Claude Code sessions.

### Memory Visualizer Won't Start

```bash
# Check if installed
ls -la integrations/memory-visualizer/

# If missing, initialize submodule
git submodule update --init --recursive integrations/memory-visualizer
cd integrations/memory-visualizer
npm install && npm run build

# Test viewer
vkb --debug
```

### Network/Connectivity Issues

```bash
# Test connectivity
curl -I https://github.com
ping 8.8.8.8

# Check DNS resolution
nslookup github.com

# Test with proxy (if behind firewall)
curl -x http://proxy:8080 -I https://github.com

# See network setup section above
```

### Docker Mode Issues

```bash
# Check if Docker mode is enabled
ls -la .docker-mode
echo $CODING_DOCKER_MODE

# Check container status
docker compose -f docker/docker-compose.yml ps

# View container logs
docker compose -f docker/docker-compose.yml logs -f coding-services

# Check MCP SSE server health
curl http://localhost:3848/health  # semantic-analysis
curl http://localhost:3849/health  # constraint-monitor
curl http://localhost:3851/mcp     # graphify

# Restart containers
docker compose -f docker/docker-compose.yml restart

# Rebuild containers (after code changes)
docker compose -f docker/docker-compose.yml build --no-cache
docker compose -f docker/docker-compose.yml up -d
```

**Port Conflicts**: If ports 3847-3851 are already in use:
```bash
# Find process using port
lsof -i :3848

# Stop conflicting process or change ports in .env.ports
```

---

## Complete Reset

If installation is corrupted:

```bash
# Uninstall completely
./uninstall.sh

# Remove all data (WARNING: loses knowledge base)
rm -rf ~/.coding-tools/
rm -rf integrations/memory-visualizer/node_modules integrations/memory-visualizer/dist
rm -rf .data/knowledge-export/*.json

# Reinstall from scratch
./install.sh
source ~/.bashrc
```

### Restoring Shell Configuration

If your shell configuration was modified and you want to restore it:

```bash
# Find the backup file (created during installation)
ls -la ~/.zshrc.coding-backup.* 2>/dev/null
ls -la ~/.bashrc.coding-backup.* 2>/dev/null

# Restore from backup (replace with your actual backup file)
cp ~/.zshrc.coding-backup.20260110120000 ~/.zshrc

# Or manually remove coding tools section
# Look for markers: # === CODING TOOLS START === and # === CODING TOOLS END ===
```

The uninstall script automatically removes the coding tools section from your shell configuration, but preserves the backup file for safety.

---

## Next Steps

- **[System Overview](system-overview.md)** - Understand what coding provides
- **[Live Session Logging](lsl/README.md)** - Learn about LSL system
- **[Constraint Monitoring](constraints/README.md)** - Real-time code quality
- **[Knowledge Management](knowledge-management/README.md)** - UKB/VKB workflows
- **[Integration Components](integrations/README.md)** - External component documentation
- **[Troubleshooting](../troubleshooting.md)** - Detailed troubleshooting guide

---

## Quick Reference

### Essential Commands

```bash
# Launch Claude Code with all systems
coding

# View knowledge graph
vkb

# System verification (check-only mode by default)
./scripts/test-coding.sh

# System verification with repair prompts
./scripts/test-coding.sh --interactive
```

### Knowledge Management (within Claude Code)

```
# Update knowledge base (incremental)
"ukb" or "update knowledge base"

# Full knowledge base update
"full ukb" or "fully update knowledge base"
```

### Key Directories

```
~/Agentic/coding/              # Main repository
~/.coding-tools/               # Installed binaries
~/.claude/                     # Claude Code configs
~/Agentic/coding/integrations/ # Integration components
```

### Important Files

```
.env                          # API keys and configuration
.data/knowledge-export/*.json # Knowledge base data
~/.claude/settings.json       # Hook configuration
claude_desktop_config.json    # MCP configuration
```

---

*For detailed documentation, see [Documentation Hub](README.md)*
