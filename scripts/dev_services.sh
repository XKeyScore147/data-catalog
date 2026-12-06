#!/usr/bin/env bash
# DEVELOPMENT / CI ONLY: start PostgreSQL + ClickHouse as plain processes with data under
# $DATA_ROOT (no systemd). Production uses the distro services configured per README.
#   scripts/dev_services.sh start|stop|status
set -euo pipefail
APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
[[ -f "$APP_DIR/.env" ]] && { set -a; source <(grep -E '^[A-Z_][A-Z0-9_]*=' "$APP_DIR/.env"); set +a; }
DATA_ROOT="${DATA_ROOT:-/data}"
PGBIN="${PGBIN:-$(ls -d /usr/lib/postgresql/*/bin | sort -V | tail -1)}"
PGDATA="${DATA_POSTGRES:-$DATA_ROOT/postgres}/main"
CHDIR="${DATA_CLICKHOUSE:-$DATA_ROOT/clickhouse}"
CHBIN="${CHBIN:-$(command -v clickhouse)}"
LOGDIR="$DATA_ROOT/logs"

start() {
  mkdir -p "$LOGDIR" "$CHDIR" "$(dirname "$PGDATA")"
  id postgres >/dev/null 2>&1 || useradd -r -m postgres
  chown -R postgres "$(dirname "$PGDATA")"; chown postgres "$LOGDIR"
  if [[ ! -f "$PGDATA/PG_VERSION" ]]; then
    su postgres -c "$PGBIN/initdb -D $PGDATA -U postgres --auth-local=trust --auth-host=scram-sha-256 -E UTF8 >/dev/null"
  fi
  if ! su postgres -c "$PGBIN/pg_ctl -D $PGDATA status" >/dev/null 2>&1; then
    su postgres -c "$PGBIN/pg_ctl -D $PGDATA -l $LOGDIR/postgres.log -o '-c listen_addresses=127.0.0.1 -p ${PG_PORT:-5432} -k /tmp' start -w >/dev/null"
  fi
  psql_admin() { su postgres -c "psql -h /tmp -p ${PG_PORT:-5432} -v ON_ERROR_STOP=1 -tAc \"$1\""; }
  if [[ -z "$(psql_admin "SELECT 1 FROM pg_roles WHERE rolname='${PG_USER}'")" ]]; then
    psql_admin "CREATE ROLE ${PG_USER} LOGIN PASSWORD '${PG_PASSWORD}'"
  fi
  if [[ -z "$(psql_admin "SELECT 1 FROM pg_database WHERE datname='${PG_DATABASE}'")" ]]; then
    psql_admin "CREATE DATABASE ${PG_DATABASE} OWNER ${PG_USER}"
  fi

  mkdir -p "$CHDIR/etc/users.d"
  cat > "$CHDIR/etc/config.xml" <<EOF
<clickhouse>
  <path>$CHDIR/</path><tmp_path>$CHDIR/tmp/</tmp_path><user_files_path>$CHDIR/user_files/</user_files_path>
  <listen_host>127.0.0.1</listen_host><http_port>8123</http_port><tcp_port>9000</tcp_port>
  <logger><level>warning</level><log>$LOGDIR/clickhouse.log</log><errorlog>$LOGDIR/clickhouse.err.log</errorlog></logger>
  <max_server_memory_usage_to_ram_ratio>0.5</max_server_memory_usage_to_ram_ratio>
  <user_directories><users_xml><path>$CHDIR/etc/users.xml</path></users_xml></user_directories>
  <mark_cache_size>268435456</mark_cache_size>
</clickhouse>
EOF
  cat > "$CHDIR/etc/users.xml" <<EOF
<clickhouse>
  <profiles><default><max_memory_usage>4000000000</max_memory_usage></default></profiles>
  <quotas><default/></quotas>
  <users>
    <${CH_USER}><password>${CH_PASSWORD}</password><networks><ip>127.0.0.1</ip><ip>::1</ip></networks>
      <profile>default</profile><quota>default</quota></${CH_USER}>
  </users>
</clickhouse>
EOF
  if ! curl -sf "http://127.0.0.1:8123/ping" >/dev/null; then
    nohup "$CHBIN" server --config-file="$CHDIR/etc/config.xml" >"$LOGDIR/clickhouse.stdout" 2>&1 &
    for _ in $(seq 1 60); do curl -sf http://127.0.0.1:8123/ping >/dev/null && break; sleep 0.5; done
  fi
  curl -sf -u "${CH_USER}:${CH_PASSWORD}" "http://127.0.0.1:8123/" --data "CREATE DATABASE IF NOT EXISTS ${CH_DATABASE}" >/dev/null
  echo "postgres + clickhouse running (data in $DATA_ROOT)"
}

stop() {
  su postgres -c "$PGBIN/pg_ctl -D $PGDATA stop -m fast" || true
  pkill -f "clickhouse server --config-file=$CHDIR" || true
}

status() {
  su postgres -c "$PGBIN/pg_ctl -D $PGDATA status" || true
  curl -sf http://127.0.0.1:8123/ping || echo "clickhouse down"
}

"${1:-start}"
