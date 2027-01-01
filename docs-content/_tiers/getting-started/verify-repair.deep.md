Test your installation and fix common issues.

---

## Quick Health Check

Open the dashboard at [localhost:3032](http://localhost:3032); **Run Verification** re-checks
everything on demand:

![System Healthy](../images/system-healthy.png)

A healthy system reads **Healthy** with no critical issues. First confirm what is supposed to be
running — a feature switched off by your tier is not a failure:

```bash
coding-features status
```

For the raw truth, read the document the dashboard renders:

```bash
curl -s localhost:3034/health/state | jq .
```

The three differ in what they can tell you. `coding-features status` says what is *supposed* to
be running (a service that is off by tier is not broken), the dashboard and the
[test suite](#automated-test-suite) walk through each subsystem and offer fixes, and the
coordinator's state is useful precisely when the dashboard and the status line disagree.

If you see red indicators, check them in the order below before following the troubleshooting
steps.

### Why the order matters

Health is layered, and so are its failures. Checking a service before checking the thing that
reports on it produces confident wrong answers:

- **Docker down** makes everything red, including things that are fine.
- **The coordinator unreachable** makes the dashboard grey — that is the reader having nothing
  to read, not the services being down.
- **Stale state** (older than roughly three minutes) means the process writing it stopped. The
  services it describes may be perfectly healthy; you are looking at a snapshot.
- **A single unhealthy service** is the only one of these that means what it appears to mean.

---

## Automated Test Suite

The test script verifies all components:

```bash
# Check-only mode (default) — changes nothing, suggests each repair it would make
./scripts/test-coding.sh

# Interactive repair mode
./scripts/test-coding.sh --interactive

# Verbose output
./scripts/test-coding.sh --verbose
```

### Test Categories

| Test | What It Checks |
|------|----------------|
| Prerequisites | Node.js, Git, jq, Docker versions |
| Commands | `coding`, `coding-features`, `semantic` in PATH |
| Configuration | `.env`, hooks, MCP config |
| Services | Docker containers or native processes |
| Connectivity | Health endpoints, port availability |
| Knowledge Base | Graph database accessibility |

---

## Detailed Verification

### 1. Check Prerequisites

```bash
# Node.js 22 LTS or newer
node --version

# Git
git --version

# jq
jq --version

# Docker
docker --version
docker info
```

### 2. Verify Commands Available

```bash
# Should show help
coding --help
coding-features status

# Check locations
which coding
which coding-features
```

If a command is not found (`coding: command not found`), the shell has usually not been
reloaded since the install — `source ~/.zshrc` or open a new terminal. If it still is not
found, check your PATH:

```bash
echo $PATH | grep -q "Agentic/coding/bin" && echo "OK" || echo "Missing from PATH"
```

### 3. Check Docker Services

```bash
# List running containers
docker compose -f ~/Agentic/coding/docker/docker-compose.yml ps

# Expected output shows these services running:
# - coding-services (main MCP servers; graphify runs file-based inside this container)
# - qdrant (vector database)
# - redis (cache / queues)
```

### 4. Test Health Endpoints

```bash
# Semantic Analysis MCP
curl -s http://localhost:3848/health | jq .

# Constraint Monitor MCP
curl -s http://localhost:3031/health | jq .

# obs-api (knowledge store, retrieval)
curl -s http://localhost:12436/health | jq .

# Health coordinator
curl -s http://localhost:3034/health | jq .

# LLM proxy
curl -s http://localhost:12435/health | jq .

# Health Dashboard
curl -s http://localhost:3032/health | jq .
```

### 5. Verify LSL Monitor

```bash
# Check ETM heartbeats via the coordinator (Phase 33+: .health/*.json files
# stopped being written; coordinator's lsl slice is now the source of truth)
curl -fs http://localhost:3034/health/state \
  | jq '.lsl | to_entries | map(select(.key | endswith(":coding"))) | .[0].value | {status, lastBeat, projectName}'

# Check if monitor process is running
ps aux | grep -v grep | grep "enhanced-transcript-monitor"
```

### 6. Test Knowledge Base

```bash
# The live store answers (obs-api owns it)
curl -s 'http://localhost:12436/api/v1/entities?limit=1' | jq '.success'

# Where each project's knowledge is persisted
curl -s http://localhost:12436/api/kb/layout | jq
```

---

## Common Issues and Fixes

### Services Not Starting

**Symptoms**: Health check shows services as red/unavailable

**Fix**:
```bash
# Restart Docker services
docker compose -f docker/docker-compose.yml restart

# If that fails, rebuild
docker compose -f docker/docker-compose.yml down
docker compose -f docker/docker-compose.yml up -d --build
```

### Tools Missing Inside the Agent

**Symptoms**: the agent lacks tools it should have.

A container did not start. Check what is actually running before suspecting configuration: a
service absent from `docker ps` never started, which is a Docker problem rather than a coding
one — see [Services Not Starting](#services-not-starting).

### Port Conflicts

**Symptoms**: "Address already in use" errors

**Fix**:
```bash
# Find what's using the port (obs-api shown)
lsof -i :12436

# Kill the process or change port in .env.ports
nano .env.ports

# Restart services after port change
docker compose -f docker/docker-compose.yml down
docker compose -f docker/docker-compose.yml up -d
```

### MCP Connection Errors

**Symptoms**: Claude can't connect to MCP servers

**Fix**:
```bash
# Verify MCP config
cat ~/.claude/settings.json | jq '.mcpServers'

# Re-run the installer: it is idempotent and re-registers MCP config and hooks
~/.coding/releases/current/install.sh     # a checkout: ./install.sh
```

### LSL Not Recording

**Symptoms**: No files in `.coding/history/`

**Fix**:
```bash
# Check ETM heartbeat via coordinator (Phase 33+)
curl -fs http://localhost:3034/health/state \
  | jq '.lsl | to_entries | map(select(.key | endswith(":coding")))'

# Restart monitor
coding --restart-monitor

# If still failing, check logs
tail -100 "$(bin/coding-data-home --var)"/logs/transcript-monitor-test.log
```

### A Project Missing from the Status Line

**Symptoms**: a project you work in does not appear in the status line at all.

That project has no session monitor. This is different from having an unhealthy one (which
shows, but in red), and the fix is different too: start the monitor for it
(see [LSL Not Recording](#lsl-not-recording)) rather than repairing a service.

### Everything Looks Fine but Nothing Is Happening

**Symptoms**: health is green, yet sessions are not logged, observations do not arrive, or a
workflow never progresses.

Look for a wedged process. One that has stalled does not die: it answers `ps`, holds its ports,
and stops doing work. Sample it (`sample <pid>` on macOS, a heartbeat or log timestamp that has
stopped moving) rather than checking whether it exists.

### Knowledge Base Corrupted

**Symptoms**: obs-api will not start or crash-loops on its store, the viewer shows errors,
the knowledge-base workflow fails.

The live store (LevelDB) is a machine-local cache: every project's knowledge is persisted in
its repo's `.coding/kb/` (see [Per-Repo Tenancy](../architecture/tenancy.md)), and a fresh
store hydrates from all of them. So the fix is to rebuild the cache, never to delete
`.coding/kb/`.

**Fix**:
```bash
# 1. Stop obs-api — the only process that owns the store
launchctl bootout gui/$(id -u)/com.coding.obs-api          # macOS
systemctl --user stop obs-api                              # Linux / WSL

# 2. Move the store aside (keep it until the rebuild is verified)
DATA_HOME=$(~/Agentic/coding/bin/coding-data-home)
mv "$DATA_HOME/var/knowledge-graph/leveldb" "$DATA_HOME/var/knowledge-graph/leveldb.broken"

# 3. Start obs-api again — it hydrates from every .coding/kb/ it can see
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.coding.obs-api.plist   # macOS
systemctl --user start obs-api                                                      # Linux / WSL

# 4. Check, then re-embed what is missing from Qdrant (idempotent)
curl -s 'http://localhost:12436/api/v1/entities?limit=1' | jq '.success'
node ~/Agentic/coding/dist/embedding/backfill.js
```

---

## Repair Commands

### After a bad update

`coding update --rollback` switches back to the previous release and restarts the services. See
[Updating](updating.md).

```bash
coding update --rollback        # back to the previous release, services restarted
coding releases status          # which releases are installed, which is current
coding releases use <version>   # switch to another installed one (takes effect on next start)
```

### Re-run the installer

```bash
~/.coding/releases/current/install.sh     # a checkout: ./install.sh
```

It is idempotent: it checks prerequisites, installs what is missing for your tier and
re-registers MCP config, hooks and background services. It has no partial modes; an unknown
option makes it exit with status 2.

### A feature switched on after install

```bash
coding-features repair          # runs the install steps of every enabled feature
```

### Rebuild the services container

```bash
cd docker && docker compose build --no-cache && docker compose up -d
```

### Reset to Clean State

!!! warning "Data Loss"
    This removes this machine's logs, caches and service state. The knowledge base, the session
    logs and the token usage are in other folders of the data home and stay.

Reach for it last: it discards local state — caches, indexes, health files — that is usually
not the problem, and a reset that "fixes" an issue without identifying it tends to be a reset
you perform repeatedly. Try the targeted repairs above first.

```bash
# Stop everything
docker compose -f docker/docker-compose.yml down 2>/dev/null
pkill -f "coding"

# Remove state files
var="$(bin/coding-data-home --var)" && [ -n "$var" ] && rm -rf "$var/logs" "$var/state" "$var/cache"
rm -f .transition-in-progress

# Reinstall
~/.coding/releases/current/install.sh     # a checkout: ./install.sh
```

---

## Diagnostic Information

When reporting issues, include this diagnostic output:

```bash
# Generate diagnostic report
coding --diagnostics > diagnostics.txt

# Or manually collect:
echo "=== System ===" >> diagnostics.txt
uname -a >> diagnostics.txt
echo "=== Node ===" >> diagnostics.txt
node --version >> diagnostics.txt
echo "=== Docker ===" >> diagnostics.txt
docker --version >> diagnostics.txt
docker compose version >> diagnostics.txt
echo "=== Services ===" >> diagnostics.txt
docker compose -f docker/docker-compose.yml ps 2>&1 >> diagnostics.txt
echo "=== Health ===" >> diagnostics.txt
coding-features status >> diagnostics.txt 2>&1
curl -s http://localhost:3034/health/state >> diagnostics.txt 2>&1
```

---

## Related Documentation

- [Installation Guide](installation.md) - Fresh installation
- [Configuration](configuration.md) - API keys and settings
- [Troubleshooting Reference](../reference/troubleshooting.md) - Extended troubleshooting
