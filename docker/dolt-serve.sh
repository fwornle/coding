#!/bin/sh
# Supervisord command for the knowledge store's dolt sql-server (inside
# coding-services). MySQL protocol, not MCP.
#   1. Data lives in ${CODING_DATA_HOME}/var/dolt — under the data-home mount,
#      so it survives container rebuilds and needs no volume of its own.
#   2. Dolt's global config (commit author) lives in DATA/.doltroot, never in
#      the image or the host user's ~/.dolt.
#   3. The `knowledge` and `experiments` databases are created when missing.
#   4. Binds 0.0.0.0 INSIDE the container; compose publishes the port on the
#      host's 127.0.0.1 only.
set -e

DATA="${CODING_DATA_HOME:-/coding/data}/var/dolt"
PORT="${DOLT_PORT:-3850}"
DOLT_ROOT_PATH="${DATA}/.doltroot"
export DOLT_ROOT_PATH

# The container may run as root, but the data root is a bind mount of the
# HOST's tree: hand what this wrote back to the host user who owns it. No-op
# when /coding/data is root-owned itself, and never fails the caller.
give_back() {
    _owner="$(stat -c %u:%g /coding/data 2>/dev/null)" || return 0
    [ -n "${_owner}" ] && [ "${_owner}" != "0:0" ] || return 0
    chown -R "${_owner}" "$@" 2>/dev/null || true
}

mkdir -p "${DATA}" "${DOLT_ROOT_PATH}"

# Commit author for commits made on the server's behalf. Set only when unset,
# so an operator's choice survives restarts.
if ! dolt config --global --get user.name >/dev/null 2>&1; then
    dolt config --global --add user.name "km-core"
fi
if ! dolt config --global --get user.email >/dev/null 2>&1; then
    dolt config --global --add user.email "km-core@km-core"
fi

for db in knowledge experiments; do
    if [ ! -d "${DATA}/${db}/.dolt" ]; then
        echo "[dolt] creating database ${db} in ${DATA}/${db}"
        mkdir -p "${DATA}/${db}"
        ( cd "${DATA}/${db}" && dolt init )
    fi
done

give_back "${DATA}"

echo "[dolt] serving ${DATA} on 0.0.0.0:${PORT} (MySQL protocol)"
exec dolt sql-server --host 0.0.0.0 --port "${PORT}" --data-dir "${DATA}"
