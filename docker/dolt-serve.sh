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
#   5. root may log in from inside the container and from the host. Dolt alone
#      creates root@localhost only, and the host's services (obs-api) arrive
#      from the container network's gateway, so they were refused.
#   6. GOMEMLIMIT makes dolt collect garbage before it grows into the container's
#      memory limit (4 GB for all programs), where the kernel kills it. Measured
#      2026-12-31 on a copy of the store, parallel reads, commits and history
#      queries: peak 1.9 GB instead of 2.3 GB, writes as fast as before. What dolt
#      really holds is about 1.1 GB, so a much lower limit would only burn CPU.
set -e

DATA="${CODING_DATA_HOME:-/coding/data}/var/dolt"
PORT="${DOLT_PORT:-3850}"
DOLT_ROOT_PATH="${DATA}/.doltroot"
export DOLT_ROOT_PATH
export GOMEMLIMIT="${GOMEMLIMIT:-1792MiB}"

# The container may run as root, but the data root is a bind mount of the
# HOST's tree: hand what this wrote back to the host user who owns it. No-op
# when /coding/data is root-owned itself, and never fails the caller.
give_back() {
    _owner="$(stat -c %u:%g /coding/data 2>/dev/null)" || return 0
    [ -n "${_owner}" ] && [ "${_owner}" != "0:0" ] || return 0
    chown -R "${_owner}" "$@" 2>/dev/null || true
}

# The default gateway's IPv4: the address the host's connections come from.
# /proc/net/route holds it as little-endian hex (010012AC = 172.18.0.1).
host_gateway() {
    _hex="$(awk '$2 == "00000000" && $3 != "00000000" { print $3; exit }' /proc/net/route 2>/dev/null)"
    [ "${#_hex}" -eq 8 ] || return 0
    printf '%d.%d.%d.%d' \
        "0x$(echo "${_hex}" | cut -c7-8)" "0x$(echo "${_hex}" | cut -c5-6)" \
        "0x$(echo "${_hex}" | cut -c3-4)" "0x$(echo "${_hex}" | cut -c1-2)"
}

# Lets the host log in as root, through the running server: Dolt creates
# root@localhost itself on a first start, but only while no other account exists,
# so granting before the server is up would lock out the container's own clients.
# Runs on every start, which covers existing data and a changed subnet.
allow_host_login() {
    _host="$(host_gateway)"
    if [ -z "${_host}" ]; then
        echo "[dolt] WARNING: no default gateway found, the host cannot log in" >&2
        return 0
    fi
    _try=0
    while [ "${_try}" -lt 60 ]; do
        if ( cd /tmp && dolt --host 127.0.0.1 --port "${PORT}" --user root --password "" --no-tls sql \
            -q "CREATE USER IF NOT EXISTS 'root'@'${_host}'; GRANT ALL PRIVILEGES ON *.* TO 'root'@'${_host}' WITH GRANT OPTION;" ) >/dev/null 2>&1; then
            echo "[dolt] root may log in from the host (${_host})"
            return 0
        fi
        _try=$((_try + 1))
        sleep 1
    done
    echo "[dolt] WARNING: could not allow root logins from the host (${_host})" >&2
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
# Doubly forked, so the container's init reaps it and not dolt.
( allow_host_login & )
exec dolt sql-server --host 0.0.0.0 --port "${PORT}" --data-dir "${DATA}"
