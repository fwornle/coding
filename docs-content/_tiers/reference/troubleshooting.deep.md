Common issues and solutions.

## Diagnosing in the right order

Nearly every confusing failure here comes from checking things in the wrong order, because the
layers nest. Docker underpins the services; the health coordinator (`:3034`) reports on them;
the dashboard and status line read the coordinator. A failure at any level makes everything
above it look broken.

So: Docker, then the coordinator, then state freshness, then the individual service. Only the
last of those means what it appears to mean. **Check the reporter before the thing reported** —
a grey or stale health badge means the process writing that state has stopped, and the
services it describes may be entirely fine.

## Quick Diagnostics

```bash
# What the system thinks: features, status line, constraint details (no browser)
status --no-open

# The raw state document the dashboard and status line read
curl -s localhost:3034/health/state | jq .

# System health check
./scripts/test-coding.sh

# LSL validation
node scripts/validate-lsl-config.js

# Docker services status
docker compose -f docker/docker-compose.yml ps
```

If `status`, `docker compose ps` and the state document disagree with each other, that
disagreement **is** the diagnosis — something is reading a stale copy.

## Installation Issues

Almost always one of three things: Docker not running, a shell not reloaded after install, or
submodules that did not come down with the clone.

### Commands Not Found

```bash
# Reload shell configuration
source ~/.bashrc  # or ~/.zshrc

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

### Agent Drops Back to the Shell on Startup

If `coding` prints `[tmux-wrapper] Creating tmux session: …` and then returns
straight to the shell prompt (no interactive agent), the agent process exited
during startup before the session became interactive — usually a transient timing
race (e.g. an MCP pre-flight gate such as VKB on port 8080 not yet ready). The
wrapper now surfaces *why* instead of failing silently: it prints a `⚠️ Session …
exited` diagnostic with the tail of the captured launch output, and writes the
full log to `<data home>/var/logs/launch/<session>.log`.

```bash
# Inspect the most recent failed launch
ls -t "$(bin/coding-data-home --var)"/logs/launch/*.log | head -1 | xargs tail -40

# Re-running usually clears a startup timing race
coding --claude
```

## LSL Issues

Two different failures need different fixes: a per-project monitor that is **absent**, and one
that is **alive but wedged**. The status line tells them apart — no `[LSL●]` badge means
healthy, a badge means unhealthy, and a project missing from the list entirely means no monitor
at all.

### LSL Files Not Generated

```bash
# Check if monitor is running
ps aux | grep enhanced-transcript-monitor

# Check ETM heartbeat via coordinator (Phase 33+: .health/*.json files are
# no longer written; coordinator's lsl slice is the source of truth)
curl -fs http://localhost:3034/health/state \
  | jq '.lsl | to_entries | map(select(.key | endswith(":coding")))'

# Restart it: end the process; the process supervisor starts a fresh one
# within ~30 s (there is no `coding` flag for this)
pkill -TERM -f enhanced-transcript-monitor
```

### Classification Not Working

```bash
# Check classification logs
ls -la .coding/history/logs/classification/

# Verify configuration
cat config/live-logging-config.json | jq '.embedding_classifier'
```

### Recovery from Transcripts

```bash
# Batch recover LSL files
PROJECT_PATH=/path/to/project CODING_REPO=/path/to/coding \
  node scripts/batch-lsl-processor.js from-transcripts ~/.claude/projects/-path-to-project

# Recover specific date range
PROJECT_PATH=/path/to/project CODING_REPO=/path/to/coding \
  node scripts/batch-lsl-processor.js retroactive 2024-12-01 2024-12-03
```

## Docker Issues

A container that never started is a different problem from one that keeps restarting.
`docker ps` distinguishes them, and the container logs explain the second.

### Container Won't Start

```bash
# First try: clean start (kills orphaned processes hogging ports)
coding --force

# Check logs if --force doesn't help
docker compose -f docker/docker-compose.yml logs coding-services

# Force rebuild
docker compose -f docker/docker-compose.yml build --no-cache
docker compose -f docker/docker-compose.yml up -d
```

### Port Conflicts

```bash
# Recommended: force-clean all coding processes and restart
coding --force

# This kills supervisors, health monitors, all processes on coding ports,
# stops Docker containers, then proceeds with a clean startup.
# Combine with agent flags: coding --force --claude

# Manual investigation if --force doesn't resolve it
lsof -i :3848
kill $(lsof -ti :3848)

# Or change ports in .env.ports
```

### Connection Refused

```bash
# Check container status
docker compose -f docker/docker-compose.yml ps

# Test health endpoint
curl -v http://localhost:3848/health
```

### Volume Permission Issues

```bash
# The container writes to the data home; your user must own it
ls -ld "$(bin/coding-data-home)" "$(bin/coding-data-home --var)"

# Restart
docker compose -f docker/docker-compose.yml restart
```

## Knowledge Base Issues

An empty or stale graph usually means no extraction pass has run recently, rather than a broken
store. The pass (`semantic workflow run wave-analysis --team coding`, or "ukb" in an
agent chat) is asynchronous and takes 45–75 minutes.

### VKB Won't Start

The viewer is the Unified Viewer, built into the `coding-services` image and served at
`http://localhost:3032/viewer/coding`; its data comes from obs-api on `:12436`.

```bash
# Is the container up and serving the viewer?
curl -sI http://localhost:3032/viewer/coding | head -1

# Does obs-api answer?
curl -s http://localhost:12436/api/v1/entities?limit=1 | head -c 200

# Open it
vkb
```

### Missing Knowledge Export

obs-api writes each project's knowledge to that project's `.coding/kb/`:

```bash
# Which project is written to which file
curl -s localhost:12436/api/kb/layout | jq

# The files of one project
ls -la <project>/.coding/kb/knowledge-graph/
```

A project that has no checkout here is written to the data home instead; see
[Where Your Data Lives](../reference/data-locations.md).

## Constraint Monitor Issues

A blocked call is usually correct — read the message, it names the rule and usually the fix.
When it is genuinely a false positive, the supported response is an override the user approves
(see [Constraint Testing → Constraint Overrides](../guides/constraint-testing.md#constraint-overrides)),
not rewording until the pattern stops matching.

### Dashboard Not Loading

```bash
# Check if services are running
lsof -i :3030
lsof -i :3031

# Start dashboard
cd integrations/constraint-monitor
PORT=3030 npm run dashboard
```

### Hooks Not Firing

```bash
# Check hook configuration
cat ~/.claude/settings.json | jq '.hooks'

# Verify hook script exists
ls -la integrations/constraint-monitor/src/hooks/pre-tool-hook-wrapper.js
```

## Performance Issues

Check whether something is wedged before assuming load. A stalled process holds a slot while producing
nothing, and looks like everything simply being slow.

### High Memory Usage

```bash
# Increase Node.js memory
export NODE_OPTIONS="--max_old_space_size=4096"

# Restart with higher limit
NODE_OPTIONS="--max_old_space_size=4096" coding --claude
```

### Slow Processing

```bash
# Process with lower priority
nice -n 19 node scripts/enhanced-transcript-monitor.js &

# Reduce monitoring frequency in config
```

## Complete Reset

The last resort, not a first move: it discards caches, indexes and health state that are
usually not the cause — and a reset that resolves a problem without identifying it is a reset
you will perform again. Use it only if the installation itself is corrupted:

```bash
# Uninstall
./uninstall.sh

# Reinstall
./install.sh
source ~/.bashrc
```

Both keep your data: `~/.coding/data/` and every project's `.coding/` stay where they are.

## Getting Help

### Diagnostic Information

```bash
# Collect diagnostics
echo "=== System Info ===" > diagnostics.txt
uname -a >> diagnostics.txt
node --version >> diagnostics.txt
echo "PWD: $(pwd)" >> diagnostics.txt

echo -e "\n=== Environment ===" >> diagnostics.txt
env | grep -E "(USER|CODING|LSL)" >> diagnostics.txt

echo -e "\n=== Configuration ===" >> diagnostics.txt
cat .coding/var/validation-report.json 2>/dev/null >> diagnostics.txt

echo "Diagnostics collected in diagnostics.txt"
```

### Support Resources

- [GitHub Issues](https://github.com/fwornle/coding/issues)
- [Documentation](../index.md)
- Configuration Validator: `node scripts/validate-lsl-config.js`
