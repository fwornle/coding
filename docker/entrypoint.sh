#!/bin/bash
# Entrypoint script for coding-services container
# Waits for databases to be ready, then starts supervisord

set -e

echo "=== Coding Services Container Starting ==="

# ===========================================
# Wait for databases to be ready
# ===========================================

wait_for_service() {
    local name=$1
    local host=$2
    local port=$3
    local max_attempts=${4:-30}
    local attempt=1

    echo "Waiting for $name ($host:$port)..."

    while [ $attempt -le $max_attempts ]; do
        # Use timeout with bash TCP check
        if timeout 2 bash -c "echo >/dev/tcp/$host/$port" 2>/dev/null; then
            echo "$name is ready!"
            return 0
        fi
        echo "  Attempt $attempt/$max_attempts - $name not ready yet..."
        sleep 2
        attempt=$((attempt + 1))
    done

    echo "WARNING: $name may not be ready after $max_attempts attempts, continuing anyway..."
    return 0  # Don't fail - let supervisord handle it
}

# Wait for Qdrant
if [ -n "$QDRANT_URL" ]; then
    QDRANT_HOST=$(echo "$QDRANT_URL" | sed -e 's|http://||' -e 's|:.*||')
    wait_for_service "Qdrant" "$QDRANT_HOST" 6333
fi

# Wait for Redis
if [ -n "$REDIS_URL" ]; then
    REDIS_HOST=$(echo "$REDIS_URL" | sed -e 's|redis://||' -e 's|:.*||')
    wait_for_service "Redis" "$REDIS_HOST" 6379
fi

echo "=== All databases ready ==="

# ===========================================
# Environment setup
# ===========================================

# Load .env file if it exists (only set vars not already defined by docker-compose)
if [ -f /coding/.env ]; then
    echo "Loading environment from /coding/.env (non-conflicting vars only)"
    while IFS='=' read -r key value; do
        # Skip comments, empty lines, and vars already set by docker-compose
        [[ "$key" =~ ^[[:space:]]*# ]] && continue
        [[ -z "$key" ]] && continue
        key=$(echo "$key" | xargs)  # trim whitespace
        # T2 egress lockdown: never import raw provider keys/tokens from the
        # bind-mounted host .env — all LLM/embedding egress routes via the
        # host llm-cli-proxy (:12435). Importing them here would silently
        # re-enable direct provider calls from in-container SDK clients.
        case "$key" in
            *_API_KEY|*_TOKEN|*_MANAGEMENT_KEY) continue ;;
        esac
        if [ -z "${!key}" ]; then
            export "$key=$value"
        fi
    done < /coding/.env
fi

# ===========================================
# Create necessary directories
# ===========================================

mkdir -p /coding/.data/knowledge-graph
mkdir -p /coding/.coding/history
mkdir -p /var/log/supervisor

echo "=== Data directories ready ==="

# ===========================================
# Run the programs as the host user, not root
# ===========================================
#
# /coding/.data and the other writable mounts are the HOST's directories. Every
# program used to run as root, so whatever they wrote there (graphify's 0600
# AST cache, knowledge exports, codegraph's index) was root-owned on a Linux /
# WSL host: the user could not delete it, and `coding update` could not read it
# to carry .data into the next release (EACCES). Docker Desktop on macOS maps
# ownership back to the user, which is why it only showed on Linux.
#
# The host user is whoever owns /coding/.data: the installer creates it, as
# that user. No setting is needed, so every way of starting this container
# (launcher, coding update, coding-compose, the guard's `svc up`) gets it.
# supervisord stays root to manage its programs; each program runs as
# CODING_RUN_USER (supervisord.conf). A .data owned by root (or
# CODING_RUN_AS_ROOT=true) keeps the old behaviour: everything as root.
CODING_RUN_USER=root
if [ "${CODING_RUN_AS_ROOT:-}" != "true" ]; then
    owner="$(stat -c %u:%g /coding/.data 2>/dev/null || echo 0:0)"
    run_uid="${owner%%:*}"
    run_gid="${owner##*:}"
    if [ "$run_uid" != "0" ]; then
        echo "=== Running programs as uid ${run_uid}:${run_gid} (owner of /coding/.data) ==="
        # The image's `node` user takes the host's ids (-o: they may be taken).
        [ "$(id -g node)" = "$run_gid" ] || groupmod -o -g "$run_gid" node
        [ "$(id -u node)" = "$run_uid" ] || usermod -o -u "$run_uid" -g "$run_gid" node
        # The Python of both venvs is uv's, under /root (0700): let other users
        # through to it. Nothing in /root becomes readable that was not already.
        chmod 711 /root
        # In-image paths the programs write to. constraint-monitor creates its
        # logs/ on first write, which only root could do in the image's tree.
        mkdir -p /coding/integrations/constraint-monitor/logs
        for d in /coding/integrations/constraint-monitor/logs \
                 /coding/integrations/constraint-monitor/dashboard/.next \
                 /coding/.health; do
            [ -e "$d" ] && chown -R node:node "$d"
        done
        # Give back what earlier root runs left in the writable mounts, so the
        # programs can write there again and the host user owns it. Only
        # entries not already theirs are touched; read-only mounts are skipped.
        awk '$4 ~ /(^|,)rw(,|$)/ { print $2 }' /proc/mounts \
            | grep -E "^/coding(/|$)${CODING_DATA_HOME:+|^${CODING_DATA_HOME}(/|$)}" \
            | while read -r m; do
                find "$m" -xdev ! -user "$run_uid" -exec chown -h "${run_uid}:${run_gid}" {} + 2>/dev/null || true
            done
        CODING_RUN_USER=node
        export HOME=/home/node
    fi
fi
export CODING_RUN_USER

# ===========================================
# Print startup info
# ===========================================

echo ""
echo "=== Service Ports ==="
echo "  Browser Access SSE:  http://localhost:${BROWSER_ACCESS_PORT:-3847}"
echo "  Semantic Analysis:   http://localhost:${SEMANTIC_ANALYSIS_PORT:-3848}"
echo "  Constraint Monitor:  http://localhost:${CONSTRAINT_MONITOR_PORT:-3849}"
echo "  Graphify MCP:        http://localhost:${GRAPHIFY_MCP_PORT:-3851}/mcp"
echo "  Health Dashboard:    http://localhost:${HEALTH_DASHBOARD_PORT:-3032}"
echo ""
# ===========================================
# Feature gating
# ===========================================
#
# The container cannot run the feature resolver: ~/.coding/features.yaml is on
# the host and never mounted. It reads the flat snapshot the host writes on
# every launch (.coding/runtime/features.json, mounted read-only) and turns it
# into a supervisord include that flips `autostart` to false for the programs
# whose feature is off.
#
# An override rather than a rewrite: supervisord.conf stays the single place
# every program's command and logging are defined, and a missing or unreadable
# snapshot leaves the directory empty, which starts everything — the historical
# behaviour. Failing open is deliberate here; a container that silently ran
# nothing because a JSON file was late would be far harder to diagnose than one
# that ran too much.
#
# PROGRAM_FEATURES is the container-side half of the mapping in
# docs/architecture/features.md. tests/features/container-gating.test.mjs
# asserts it covers exactly the [program:...] sections in supervisord.conf and
# names only features that exist, so the two cannot drift.

FEATURES_SNAPSHOT="/coding/.coding/runtime/features.json"
FEATURES_DIR="/etc/supervisor/features.d"
mkdir -p "$FEATURES_DIR"
rm -f "$FEATURES_DIR"/*.conf

PROGRAM_FEATURES="\
dolt:knowledge \
semantic-analysis:knowledge \
embedding-listener:knowledge \
graphify:codegraph \
constraint-monitor:constraints \
constraint-dashboard:constraints \
constraint-dashboard-api:constraints \
health-dashboard:health \
health-dashboard-frontend:health"

if [ -f "$FEATURES_SNAPSHOT" ]; then
    echo "=== Applying feature configuration ==="
    disabled_programs=""
    for pair in $PROGRAM_FEATURES; do
        program="${pair%%:*}"
        feature="${pair##*:}"
        # `node -e` rather than jq: jq is not installed in this image, node is.
        enabled=$(node -e '
            const snap = require(process.argv[1]);
            const value = snap.features?.[process.argv[2]];
            // An unknown feature reads as enabled, so a snapshot written by an
            // older host cannot silently switch a program off.
            process.stdout.write(value === false ? "false" : "true");
        ' "$FEATURES_SNAPSHOT" "$feature" 2>/dev/null || echo "true")

        if [ "$enabled" = "false" ]; then
            printf '[program:%s]\nautostart=false\n\n' "$program" >> "$FEATURES_DIR/disabled.conf"
            disabled_programs="$disabled_programs $program"
        fi
    done

    if [ -n "$disabled_programs" ]; then
        echo "  Disabled by configuration:$disabled_programs"
    else
        echo "  All container programs enabled"
    fi
    echo ""
else
    echo "=== No feature snapshot (${FEATURES_SNAPSHOT}) — starting everything ==="
    echo ""
fi

echo "=== Starting supervisord ==="
echo ""

# ===========================================
# Start supervisord or passed command
# ===========================================

exec "$@"
