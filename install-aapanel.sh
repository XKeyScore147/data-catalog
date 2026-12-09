#!/usr/bin/env bash
# =====================================================================================
#  Data Catalog Portal: installer for an EXISTING aaPanel server
#  (aaPanel Nginx + aaPanel PHP, PostgreSQL and ClickHouse already running, data disk at /data)
#
#    sudo ./install-aapanel.sh                 # install, or upgrade an existing installation
#    sudo ./install-aapanel.sh --with-sample   # + demo data and an end-to-end import/search check
#    sudo ./install-aapanel.sh --uninstall [--purge]
#
#  It only ADDS things, each named data-catalog, and never edits what other apps use:
#    - code in /www/wwwroot/data-catalog, settings in /etc/data-catalog, data in /data/apps/data-catalog
#    - its own PHP-FPM service (aaPanel's PHP binary with a private php.ini that adds pdo_pgsql)
#    - one Nginx vhost file on its own port (default 8088), reachable from the LAN/Tailscale only
#    - its own PostgreSQL database + role, its own ClickHouse database + user (users.d file)
#    - data-catalog-worker@N systemd services, and UFW rules for its port
#  Not touched: aaPanel's php.ini/php-fpm, other vhosts, postgresql.conf/pg_hba.conf, ClickHouse config,
#  MySQL, Redis, Docker, cloudflared.
# =====================================================================================
set -Eeuo pipefail
umask 022

SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_VERSION="$(cat "$SRC/VERSION" 2>/dev/null || echo dev)"
APP_DIR=/www/wwwroot/data-catalog
ETC_DIR=/etc/data-catalog
DATA_ROOT=/data
DATA_DIR=$DATA_ROOT/apps/data-catalog
SVC_USER=datacatalog
LOG=/var/log/data-catalog-install.log
CRED_FILE=/root/data-catalog-credentials.txt
VHOST_DIR=/www/server/panel/vhost/nginx
VHOST=$VHOST_DIR/data-catalog.conf
CH_USERS_FILE=/etc/clickhouse-server/users.d/data-catalog.xml
NAME=data_catalog                       # PostgreSQL role/database and ClickHouse user/database

PHP_VER=83 PORT=8088 WORKERS=2 WITH_SAMPLE=0 UNINSTALL=0 PURGE=0 ASSUME_YES=0 SKIP_VERIFY=0
ADMIN_USER=admin ADMIN_PASSWORD="" ALLOW_CIDRS=""

usage() {
  cat <<EOF
Data Catalog Portal ${APP_VERSION}: install on an existing aaPanel server

Usage: sudo $0 [options]
  --php VER              aaPanel PHP version to use: 83, 84 ... (default 83 = /www/server/php/83)
  --port N               Port of the portal's own Nginx vhost (default 8088)
  --allow CIDR[,CIDR]    Networks allowed to open the portal (default: this server's LAN subnet and,
                         if Tailscale is up, 100.64.0.0/10). 127.0.0.1 is always allowed.
  --workers N            Background worker services (default 2)
  --admin-user NAME      Initial admin (default admin); --admin-password PASS (default: generated)
  --ch-import DB[,DB]    Let the import wizard copy tables from these other ClickHouse databases
                         (read-only), e.g. --ch-import hdd_import. Saved in .env (CH_IMPORT_DATABASES).
  --with-sample          Generate sample data and run an import + API search check
  --skip-verify          Skip the final health check
  --uninstall [--purge]  Remove services, vhost, firewall rules and the ClickHouse user.
                         --purge also drops the portal's PostgreSQL/ClickHouse databases and deletes
                         $APP_DIR, $ETC_DIR and $DATA_DIR except $DATA_DIR/incoming.
  --yes, -y              Don't ask
EOF
}
while [[ $# -gt 0 ]]; do
  case "$1" in
    --php) PHP_VER="${2:?}"; shift ;;
    --port) PORT="${2:?}"; shift ;;
    --allow) ALLOW_CIDRS="${2:?}"; shift ;;
    --workers) WORKERS="${2:?}"; shift ;;
    --admin-user) ADMIN_USER="${2:?}"; shift ;;
    --admin-password) ADMIN_PASSWORD="${2:?}"; shift ;;
    --ch-import) CH_IMPORT="${2:?}"; shift ;;
    --with-sample) WITH_SAMPLE=1 ;;
    --skip-verify) SKIP_VERIFY=1 ;;
    --uninstall) UNINSTALL=1 ;;
    --purge) PURGE=1 ;;
    --yes|-y) ASSUME_YES=1 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1 (see --help)" >&2; exit 64 ;;
  esac
  shift
done
PHP_DIR=/www/server/php/$PHP_VER
PHP_BIN_REAL=$PHP_DIR/bin/php
FPM_SOCK=/run/data-catalog/php-fpm.sock

if [[ -t 1 ]]; then B=$'\e[1m'; G=$'\e[32m'; Y=$'\e[33m'; R=$'\e[31m'; D=$'\e[2m'; N=$'\e[0m'; else B= G= Y= R= D= N=; fi
STEP=0 STEPS=11 CURRENT="starting"
step() { STEP=$((STEP + 1)); CURRENT="$*"; printf '\n%s[%d/%d] %s%s\n' "$B" "$STEP" "$STEPS" "$*" "$N"; }
info() { printf '  %s\n' "$*"; }
ok()   { printf '  %s✓%s %s\n' "$G" "$N" "$*"; }
warn() { printf '  %s!%s %s\n' "$Y" "$N" "$*"; }
die()  { printf '\n%s✗ %s%s\n' "$R" "$1" "$N" >&2; [[ -n "${2:-}" ]] && printf '  Fix: %s\n' "$2" >&2; printf '  Full log: %s\n' "$LOG" >&2; exit 1; }
on_error() {
  local rc=$? line=$1
  (( BASH_SUBSHELL > 0 )) && exit "$rc"
  printf '\n%s✗ Failed during "%s" (line %s, exit %s).%s See the end of %s, fix the cause and re-run: it resumes safely.\n' \
    "$R" "$CURRENT" "$line" "$rc" "$N" "$LOG" >&2
  exit "$rc"
}
trap 'on_error $LINENO' ERR
run() {
  echo "+ $*" >>"$LOG"
  if ! "$@" >>"$LOG" 2>&1; then
    printf '  %s✗ command failed:%s %s\n' "$R" "$N" "$*" >&2; tail -n 15 "$LOG" | sed 's/^/    /' >&2; return 1
  fi
}
randstr() { tr -dc 'A-Za-z0-9' </dev/urandom | head -c "${1:-32}" || true; }
env_get() { grep -E "^$1=" "$APP_DIR/.env" 2>/dev/null | tail -1 | cut -d= -f2- || true; }
env_set() {
  local k=$1 v=$2 f="$APP_DIR/.env"
  python3 - "$f" "$k" "$v" <<'PY'
import sys
f, k, v = sys.argv[1:]
lines = open(f).read().splitlines()
out, done = [], False
for l in lines:
    if l.startswith(k + "="):
        if not done: out.append(f"{k}={v}"); done = True
    else:
        out.append(l)
if not done: out.append(f"{k}={v}")
open(f, "w").write("\n".join(out) + "\n")
PY
}
pg() { (cd / && sudo -u postgres psql -X -q -v ON_ERROR_STOP=1 "$@"); }
nginx_reload() { run nginx -t && run nginx -s reload; }
ufw_active() { command -v ufw >/dev/null && ufw status 2>/dev/null | grep '^Status: active' >/dev/null; }

[[ $EUID -eq 0 ]] || { echo "Please run as root: sudo $0 $*" >&2; exit 1; }
touch "$LOG"; chmod 600 "$LOG"
echo "===== $(date -Is) data-catalog aaPanel installer ${APP_VERSION}: $0 $* =====" >>"$LOG"

# =====================================================================================
#  Uninstall
# =====================================================================================
if [[ $UNINSTALL == 1 ]]; then
  STEPS=1; step "Uninstall Data Catalog$([[ $PURGE == 1 ]] && echo ' (purge)' || true)"
  if [[ $PURGE == 1 && $ASSUME_YES != 1 ]]; then
    [[ -t 0 ]] || die "--purge deletes the portal's databases." "Re-run with --purge --yes."
    read -r -p "  Type 'delete' to drop the portal's PostgreSQL and ClickHouse databases and its files: " a
    [[ "$a" == delete ]] || die "Not confirmed; nothing was removed."
  fi
  for u in $(systemctl list-units --all --plain --no-legend 'data-catalog-worker@*' | awk '{print $1}') data-catalog-php-fpm.service; do
    systemctl disable --now "$u" >>"$LOG" 2>&1 || true
  done
  rm -f /etc/systemd/system/data-catalog-worker@.service /etc/systemd/system/data-catalog-php-fpm.service
  systemctl daemon-reload
  if [[ -f $VHOST ]]; then rm -f "$VHOST"; nginx_reload || warn "nginx reload failed; check: nginx -t"; fi
  if command -v ufw >/dev/null; then
    # delete by rule text (works whether UFW is active or not)
    { ufw show added 2>/dev/null | grep -F "comment 'data-catalog'" || true; } | sed 's/^ufw //' | while read -r rule; do
      eval "ufw --force delete $rule" >>"$LOG" 2>&1 || true
    done
  fi
  ok "services, Nginx vhost and firewall rules removed"
  if [[ $PURGE == 1 ]]; then
    chdb=$(env_get CH_DATABASE); chdb=${chdb:-$NAME}
    if [[ -f $CH_USERS_FILE ]] && curl -sf http://127.0.0.1:8123/ping >/dev/null; then
      curl -sf -u "$(env_get CH_USER):$(env_get CH_PASSWORD)" http://127.0.0.1:8123/ --data-binary "DROP DATABASE IF EXISTS \`$chdb\` SYNC" >>"$LOG" 2>&1 \
        && ok "ClickHouse database $chdb dropped" || warn "could not drop ClickHouse database $chdb (drop it manually)"
    fi
    db=$(env_get PG_DATABASE); db=${db:-$NAME}; role=$(env_get PG_USER); role=${role:-$NAME}
    pg -c "DROP DATABASE IF EXISTS \"$db\" WITH (FORCE)" -c "DROP ROLE IF EXISTS \"$role\"" >>"$LOG" 2>&1 && ok "PostgreSQL database $db and role $role dropped"
  fi
  rm -f "$CH_USERS_FILE"
  if [[ $PURGE == 1 ]]; then
    rm -rf "$APP_DIR" "$ETC_DIR" "$DATA_DIR"/{staging,exports,logs,sessions,.config}
    if id "$SVC_USER" >/dev/null 2>&1; then userdel "$SVC_USER" >>"$LOG" 2>&1 || true; fi
    getent group "$SVC_USER" >/dev/null && groupdel "$SVC_USER" >>"$LOG" 2>&1 || true
    ok "removed $APP_DIR, $ETC_DIR, $DATA_DIR (kept $DATA_DIR/incoming) and the $SVC_USER user"
  fi
  printf '\n%sUninstalled.%s %s\n' "$B" "$N" "$([[ $PURGE == 1 ]] && echo "Nothing of other apps was changed." || echo "Databases, files and imported data are kept; --purge removes them.")"
  exit 0
fi

UPGRADE=0; [[ -f "$APP_DIR/.env" ]] && UPGRADE=1
printf '%sData Catalog Portal %s on aaPanel: %s%s\n' "$B" "$APP_VERSION" "$([[ $UPGRADE == 1 ]] && echo "upgrading $APP_DIR" || echo "fresh installation")" "$N"
printf '%sProgress details: %s%s\n' "$D" "$LOG" "$N"

# =====================================================================================
step "Checking this server"
# =====================================================================================
for f in public/index.php worker/requirements.txt migrations deploy/systemd/data-catalog-worker@.service scripts/check_storage.sh; do
  [[ -e "$SRC/$f" ]] || die "Installer files are incomplete: $SRC/$f is missing."
done
[[ -d /run/systemd/system ]] || die "systemd is not running."
[[ "$WORKERS" =~ ^[1-9][0-9]?$ ]] || die "--workers must be 1..99."
[[ "$PORT" =~ ^[0-9]+$ ]] && (( PORT > 1024 && PORT < 65536 )) || die "--port must be 1025..65535."
mountpoint -q "$DATA_ROOT" || die "$DATA_ROOT is not a mounted disk." "Mount the RAID/HDD at $DATA_ROOT first."
[[ -x $PHP_BIN_REAL && -x $PHP_DIR/sbin/php-fpm && -x $PHP_DIR/bin/phpize ]] || die "aaPanel PHP $PHP_VER not found in $PHP_DIR." "Install PHP $PHP_VER in aaPanel, or pass --php with an installed version."
"$PHP_BIN_REAL" -r 'exit(version_compare(PHP_VERSION, "8.1.0", ">=") ? 0 : 1);' || die "PHP in $PHP_DIR is older than 8.1."
command -v nginx >/dev/null || die "nginx not found." "This installer expects aaPanel's Nginx."
[[ -d $VHOST_DIR ]] || die "$VHOST_DIR not found." "This installer expects aaPanel's Nginx vhost directory."
# Read the full config once: piping it into a reader that stops early (grep -q, awk exit) makes nginx
# die of SIGPIPE, which pipefail turns into a random failure on servers with many sites.
NGINX_T=$(nginx -T 2>/dev/null || true)
grep -E "include +$VHOST_DIR/\*\.conf" <<<"$NGINX_T" >/dev/null || die "Nginx does not include $VHOST_DIR/*.conf."
NGINX_USER=$(awk '$1=="user" && !u {gsub(";","",$2); u=$2} END {print u}' <<<"$NGINX_T"); NGINX_USER=${NGINX_USER:-www}
id "$NGINX_USER" >/dev/null 2>&1 || die "Nginx user '$NGINX_USER' does not exist."
command -v pg_lsclusters >/dev/null && PG_CLUSTER=$(pg_lsclusters -h | awk '$4=="online" && !_d {_d=1; print $1"/"$2" port "$3" "$6}') || PG_CLUSTER=""
[[ -n "$PG_CLUSTER" ]] || die "No running PostgreSQL cluster found." "Start PostgreSQL (systemctl status postgresql)."
PG_PORT=$(awk '{print $3}' <<<"$PG_CLUSTER")
if ! curl -sf --noproxy '*' -m 5 http://127.0.0.1:8123/ping >/dev/null; then
  ch_state=$(systemctl is-active clickhouse-server 2>/dev/null || true)
  die "ClickHouse does not answer on 127.0.0.1:8123 (service state: ${ch_state:-unknown})." \
      "journalctl -u clickhouse-server -n 30 --no-pager   (a config file it cannot read stops it from starting)"
fi
CH_SVC_USER=$(systemctl show -p User --value clickhouse-server 2>/dev/null); CH_SVC_USER=${CH_SVC_USER:-clickhouse}
id "$CH_SVC_USER" >/dev/null 2>&1 || die "ClickHouse service user '$CH_SVC_USER' does not exist."
[[ -d /etc/clickhouse-server/users.d ]] || die "/etc/clickhouse-server/users.d not found."
# our port must be free unless it is already ours
if ss -ltnH "sport = :$PORT" | grep . >/dev/null && ! grep -qs "listen $PORT" "$VHOST"; then
  die "Port $PORT is already in use." "Pick another with --port."
fi
mem_gb=$(awk '/MemTotal/ {printf "%d", $2/1024/1024}' /proc/meminfo)
ok "$(. /etc/os-release; echo "$PRETTY_NAME"), $(nproc) CPUs, ${mem_gb} GiB; PHP $("$PHP_BIN_REAL" -r 'echo PHP_VERSION;') ($PHP_DIR), nginx user $NGINX_USER"
ok "PostgreSQL $PG_CLUSTER; ClickHouse $(clickhouse-server --version 2>/dev/null | grep -oE '[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+' | head -1); $DATA_ROOT on $(findmnt -no SOURCE "$DATA_ROOT") ($(df -h --output=avail "$DATA_ROOT" | tail -1 | tr -d ' ') free)"

# allowed networks
if [[ -z "$ALLOW_CIDRS" ]]; then
  dev=$(ip route show default | awk '!_d {_d=1; print $5}')
  lan=$(ip -o -4 addr show dev "$dev" 2>/dev/null | awk '!_d {_d=1; print $4}')
  [[ -n "$lan" ]] && ALLOW_CIDRS=$(python3 -c "import ipaddress,sys; print(ipaddress.ip_interface(sys.argv[1]).network)" "$lan")
  ip link show tailscale0 >/dev/null 2>&1 && ALLOW_CIDRS="${ALLOW_CIDRS:+$ALLOW_CIDRS,}100.64.0.0/10"
fi
[[ -n "$ALLOW_CIDRS" ]] || die "Could not work out the LAN subnet." "Pass it with --allow 192.168.x.0/24"
for c in ${ALLOW_CIDRS//,/ }; do
  python3 -c "import ipaddress,sys; n=ipaddress.ip_network(sys.argv[1]); sys.exit(0 if n.is_private or n.subnet_of(ipaddress.ip_network('100.64.0.0/10')) else 1)" "$c" \
    || die "--allow $c is not a private network." "The portal is meant for the LAN/Tailscale only; publish it through Cloudflare Access instead."
done
info "portal will accept connections from: 127.0.0.1, ${ALLOW_CIDRS//,/, }"

# =====================================================================================
step "System packages"
# =====================================================================================
export DEBIAN_FRONTEND=noninteractive
PKGS=(python3-venv rsync unzip zip jq curl git libpq-dev build-essential autoconf pkg-config)
if apt-cache show 7zip >/dev/null 2>&1; then PKGS+=(7zip); else PKGS+=(p7zip-full); fi
missing=(); for p in "${PKGS[@]}"; do dpkg-query -W -f='${Status}' "$p" 2>/dev/null | grep "ok installed" >/dev/null || missing+=("$p"); done
if (( ${#missing[@]} )); then
  info "installing: ${missing[*]}"
  run apt-get update
  run apt-get install -y --no-install-recommends "${missing[@]}"
fi
ok "packages present"

# =====================================================================================
step "PHP: pdo_pgsql for aaPanel PHP $PHP_VER (loaded only by the portal's own php.ini)"
# =====================================================================================
EXT_DIR=$("$PHP_BIN_REAL" -n -r 'echo ini_get("extension_dir");')
PHP_FULL=$("$PHP_BIN_REAL" -n -r 'echo PHP_VERSION;')
if [[ ! -f "$EXT_DIR/pdo_pgsql.so" ]]; then
  build=$(mktemp -d)
  if [[ -d "$PHP_DIR/src/ext/pdo_pgsql" ]]; then
    cp -a "$PHP_DIR/src/ext/pdo_pgsql" "$build/"; info "building from aaPanel's PHP source"
  else
    info "fetching PHP $PHP_FULL source (ext/pdo_pgsql only is built)"
    if curl -fsSL --retry 3 -o "$build/php.tar.gz" "https://www.php.net/distributions/php-$PHP_FULL.tar.gz" 2>>"$LOG"; then
      tar -xzf "$build/php.tar.gz" -C "$build" "php-$PHP_FULL/ext/pdo_pgsql" && mv "$build/php-$PHP_FULL/ext/pdo_pgsql" "$build/"
    else
      run git clone -q --depth 1 --branch "php-$PHP_FULL" --filter=blob:none --sparse https://github.com/php/php-src "$build/php-src"
      run git -C "$build/php-src" sparse-checkout set ext/pdo_pgsql
      mv "$build/php-src/ext/pdo_pgsql" "$build/"
    fi
  fi
  (cd "$build/pdo_pgsql" && run "$PHP_DIR/bin/phpize" && run ./configure --with-php-config="$PHP_DIR/bin/php-config" --with-pdo-pgsql \
     && run make -j"$(nproc)" && run make install)
  rm -rf "$build"
  [[ -f "$EXT_DIR/pdo_pgsql.so" ]] || die "pdo_pgsql did not build." "See $LOG"
  ok "built pdo_pgsql.so for PHP $PHP_FULL into $EXT_DIR (not enabled for other sites)"
else
  ok "pdo_pgsql.so already present in $EXT_DIR"
fi

# =====================================================================================
step "Portal files (${APP_DIR}) and settings"
# =====================================================================================
if ! id "$SVC_USER" >/dev/null 2>&1; then
  getent group "$SVC_USER" >/dev/null || run groupadd --system "$SVC_USER"
  run useradd --system --gid "$SVC_USER" --home-dir "$APP_DIR" --no-create-home --shell /usr/sbin/nologin "$SVC_USER"
fi
mkdir -p "$APP_DIR" "$ETC_DIR"
run rsync -a --delete --exclude '.git/' --exclude '/.env' --exclude '/venv/' --exclude '/dist/' --exclude '/vendor-downloads/' \
  --exclude '/vendor/' --exclude '__pycache__/' --exclude 'node_modules/' --exclude '/bin/' "$SRC/" "$APP_DIR/"
# code readable by the service user only; Nginx ($NGINX_USER) may read public/ (static assets) and nothing else
chown -R root:"$SVC_USER" "$APP_DIR"; chmod -R u=rwX,g=rX,o= "$APP_DIR"; chmod 711 "$APP_DIR"
chmod -R o+rX "$APP_DIR/public"; chmod o-r "$APP_DIR/public/index.php"
# php wrapper used by the workers (dashboard PDFs) and the CLI scripts: aaPanel PHP + the portal's php.ini
mkdir -p "$APP_DIR/bin"
cat >"$APP_DIR/bin/php" <<EOF
#!/bin/sh
# aaPanel PHP $PHP_VER with the Data Catalog php.ini (adds pdo_pgsql). Written by install-aapanel.sh.
exec $PHP_BIN_REAL -c $ETC_DIR/php.ini "\$@"
EOF
chown root:"$SVC_USER" "$APP_DIR/bin" "$APP_DIR/bin/php"; chmod 750 "$APP_DIR/bin" "$APP_DIR/bin/php"
# python environment
if [[ ! -x "$APP_DIR/venv/bin/python" ]]; then run python3 -m venv "$APP_DIR/venv"; fi
run "$APP_DIR/venv/bin/pip" install -q --upgrade pip
run "$APP_DIR/venv/bin/pip" install -q -r "$APP_DIR/worker/requirements.txt"
chown -R root:"$SVC_USER" "$APP_DIR/venv"; chmod -R g+rX,o= "$APP_DIR/venv"
ok "code in $APP_DIR, Python $("$APP_DIR/venv/bin/python" -V | cut -d' ' -f2) environment ready"

# data directories (on the RAID)
mkdir -p "$DATA_DIR"/{incoming,staging,exports,logs,sessions,.config}
chown root:"$SVC_USER" "$DATA_DIR"; chmod 750 "$DATA_DIR"
chown root:"$SVC_USER" "$DATA_DIR/incoming"; chmod 2775 "$DATA_DIR/incoming"
for d in staging exports logs sessions; do
  [[ "$(stat -c %U "$DATA_DIR/$d")" == "$SVC_USER" ]] || chown -R "$SVC_USER:$SVC_USER" "$DATA_DIR/$d"
  chmod 2770 "$DATA_DIR/$d"
done
chown root:root "$DATA_DIR/.config"; chmod 700 "$DATA_DIR/.config"

# .env (generated once; a root-only copy is kept on the RAID so an OS reinstall can reuse the data)
ENV_BACKUP="$DATA_DIR/.config/env.backup"
[[ ! -f "$APP_DIR/.env" && -f "$ENV_BACKUP" ]] && { cp "$ENV_BACKUP" "$APP_DIR/.env"; info "restored settings from $ENV_BACKUP"; }
if [[ ! -f "$APP_DIR/.env" ]]; then
  cp "$APP_DIR/.env.example" "$APP_DIR/.env"
  env_set APP_KEY "$(python3 -c 'import base64,os;print(base64.b64encode(os.urandom(32)).decode())')"
  env_set PG_PASSWORD "$(randstr 32)"
  env_set CH_PASSWORD "$(randstr 32)"
  env_set PG_DATABASE "$NAME"; env_set PG_USER "$NAME"; env_set CH_USER "$NAME"; env_set CH_DATABASE "$NAME"
  info "generated APP_KEY and database passwords"
else
  while IFS= read -r line; do k=${line%%=*}; grep -qE "^$k=" "$APP_DIR/.env" || echo "$line" >>"$APP_DIR/.env"; done \
    < <(grep -E '^[A-Z_][A-Z0-9_]*=' "$APP_DIR/.env.example")
fi
size_gb=$(df -Pk "$DATA_ROOT" | awk 'NR==2 {printf "%d", $2/1024/1024}')
MIN_FREE=$(( size_gb / 10 )); (( MIN_FREE > 50 )) && MIN_FREE=50; (( MIN_FREE < 2 )) && MIN_FREE=2
DATA_UUID=$(blkid -s UUID -o value "$(findmnt -no SOURCE "$DATA_ROOT")" 2>/dev/null || true)
env_set APP_ENV production
env_set APP_BASE_PATH /data-catalog
env_set PG_HOST 127.0.0.1; env_set PG_PORT "$PG_PORT"
env_set CH_URL http://127.0.0.1:8123
env_set DATA_ROOT "$DATA_ROOT"
env_set DATA_INCOMING "$DATA_DIR/incoming"; env_set DATA_STAGING "$DATA_DIR/staging"; env_set DATA_EXPORTS "$DATA_DIR/exports"
env_set DATA_CLICKHOUSE "$DATA_ROOT/clickhouse"; env_set DATA_POSTGRES "$DATA_ROOT/postgresql"
env_set DATA_REQUIRE_MOUNT true
env_set DATA_DEVICE "$([[ -n "$DATA_UUID" ]] && echo "UUID=$DATA_UUID" || echo "")"
env_set DATA_MIN_FREE_GB "$MIN_FREE"
env_set PYTHON_BIN "$APP_DIR/venv/bin/python"
env_set PHP_BIN "$APP_DIR/bin/php"
[[ -x /www/server/mysql/bin/mysqld ]] && env_set MYSQL_BIN_DIR /www/server/mysql/bin
[[ -n "${CH_IMPORT:-}" ]] && env_set CH_IMPORT_DATABASES "$CH_IMPORT"
env_set APP_LOCAL_URL "http://127.0.0.1:$PORT/data-catalog"
chown root:"$SVC_USER" "$APP_DIR/.env"; chmod 640 "$APP_DIR/.env"
install -m 600 -o root -g root "$APP_DIR/.env" "$ENV_BACKUP"
PG_DB=$(env_get PG_DATABASE); PG_USER=$(env_get PG_USER); PG_PASSWORD=$(env_get PG_PASSWORD)
CH_USER=$(env_get CH_USER); CH_PASSWORD=$(env_get CH_PASSWORD); CH_DB=$(env_get CH_DATABASE)
for v in "$PG_PASSWORD" "$CH_PASSWORD"; do [[ -n "$v" && "$v" != change-me ]] || die "$APP_DIR/.env has placeholder passwords."; done
run "$APP_DIR/scripts/check_storage.sh"
ok "settings in $APP_DIR/.env (mode 640), data in $DATA_DIR"

# =====================================================================================
step "PostgreSQL: database and role '$PG_DB' (nothing else changes)"
# =====================================================================================
pg -p "$PG_PORT" -v role="$PG_USER" -v pw="$PG_PASSWORD" -v db="$PG_DB" >>"$LOG" 2>&1 <<'SQL'
SELECT format('CREATE ROLE %I LOGIN PASSWORD %L', :'role', :'pw') WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = :'role') \gexec
SELECT format('ALTER ROLE %I LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD %L', :'role', :'pw') \gexec
SELECT format('CREATE DATABASE %I OWNER %I ENCODING ''UTF8'' TEMPLATE template0', :'db', :'role') WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = :'db') \gexec
SELECT format('REVOKE ALL ON DATABASE %I FROM PUBLIC', :'db') \gexec
SQL
PGPASSWORD="$PG_PASSWORD" psql -X -h 127.0.0.1 -p "$PG_PORT" -U "$PG_USER" -d "$PG_DB" -Atc 'select 1' >/dev/null 2>>"$LOG" \
  || die "Cannot log in to PostgreSQL as $PG_USER over 127.0.0.1." "pg_hba.conf needs 'host all all 127.0.0.1/32 scram-sha-256'."
ok "database $PG_DB (owner $PG_USER, no superuser rights)"

# =====================================================================================
step "ClickHouse: user and database '$CH_DB' (users.d file; no restart)"
# =====================================================================================
ch_hash=$(printf '%s' "$CH_PASSWORD" | sha256sum | cut -d' ' -f1)
# Read-only access to other ClickHouse databases that the import wizard may copy from (CH_IMPORT_DATABASES in .env)
ch_import_grants=""
for d in $(env_get CH_IMPORT_DATABASES | tr ',' ' '); do
  if [[ "$d" =~ ^[A-Za-z_][A-Za-z0-9_]*$ && "$d" != "$CH_DB" && "$d" != system ]]; then
    ch_import_grants+="                <query>GRANT SELECT, SHOW ON ${d}.*</query>"$'\n'
  else
    warn "ignoring CH_IMPORT_DATABASES entry '$d' (not a plain database name)"
  fi
done
cat >"$CH_USERS_FILE.tmp" <<EOF
<!-- Data Catalog portal: its own user, limited to its own database. Written by install-aapanel.sh. -->
<clickhouse>
    <users>
        <${CH_USER}>
            <password_sha256_hex>${ch_hash}</password_sha256_hex>
            <networks><ip>127.0.0.1</ip><ip>::1</ip></networks>
            <profile>${CH_USER}</profile>
            <quota>default</quota>
            <access_management>0</access_management>
            <grants>
                <query>GRANT ALL ON ${CH_DB}.*</query>
${ch_import_grants}            </grants>
        </${CH_USER}>
    </users>
    <profiles>
        <${CH_USER}>
            <max_memory_usage>6000000000</max_memory_usage>
            <max_bytes_before_external_group_by>2000000000</max_bytes_before_external_group_by>
            <max_bytes_before_external_sort>2000000000</max_bytes_before_external_sort>
            <async_insert>0</async_insert>
        </${CH_USER}>
    </profiles>
</clickhouse>
EOF
# readable by the ClickHouse service user (an unreadable file in users.d/config.d stops ClickHouse)
chown "root:$(id -gn "$CH_SVC_USER")" "$CH_USERS_FILE.tmp"; chmod 640 "$CH_USERS_FILE.tmp"; mv "$CH_USERS_FILE.tmp" "$CH_USERS_FILE"
runuser -u "$CH_SVC_USER" -- test -r "$CH_USERS_FILE" || die "ClickHouse user '$CH_SVC_USER' cannot read $CH_USERS_FILE."
chq() { curl -s --noproxy '*' -u "$CH_USER:$CH_PASSWORD" http://127.0.0.1:8123/ --data-binary "$1"; }
for _ in $(seq 1 40); do [[ "$(chq 'SELECT 1')" == 1 ]] && break; sleep 1; done   # ClickHouse re-reads users.d on its own
[[ "$(chq 'SELECT 1')" == 1 ]] || die "ClickHouse did not accept the new user $CH_USER." "Check /var/log/clickhouse-server/clickhouse-server.err.log"
ok "ClickHouse user $CH_USER can only use database $CH_DB"

# =====================================================================================
step "PHP-FPM service for the portal (data-catalog-php-fpm)"
# =====================================================================================
tz=$(timedatectl show -p Timezone --value 2>/dev/null || cat /etc/timezone 2>/dev/null || echo UTC)
python3 - "$PHP_DIR/etc/php.ini" "$ETC_DIR/php.ini" "$EXT_DIR" "$tz" "$DATA_DIR/sessions" <<'PY'
# Private copy of aaPanel's php.ini: same settings, plus pdo_pgsql, sessions in our own directory,
# and proc_open allowed (the portal runs its Python helper for previews). aaPanel's file is not modified.
import re, sys
src, dst, extdir, tz, sess = sys.argv[1:]
text = open(src).read()
def setv(t, key, val):
    pat = re.compile(rf"^\s*;?\s*{re.escape(key)}\s*=.*$", re.M)
    line = f"{key} = {val}"
    return pat.sub(line, t, count=1) if pat.search(t) else t + f"\n{line}\n"
m = re.search(r"^\s*disable_functions\s*=(.*)$", text, re.M)
if m:
    funcs = [f.strip() for f in m.group(1).split(",") if f.strip()]
    keep = [f for f in funcs if f not in ("proc_open", "proc_get_status", "proc_close", "proc_terminate")]
    text = setv(text, "disable_functions", ",".join(keep))
for k, v in {"date.timezone": tz, "session.save_path": f'"{sess}"', "max_execution_time": "60",
             "memory_limit": "256M", "post_max_size": "8M", "upload_max_filesize": "8M", "expose_php": "Off",
             "session.cookie_httponly": "1", "open_basedir": ""}.items():
    text = setv(text, k, v)
if not re.search(r"^\s*extension\s*=\s*\"?pdo_pgsql(\.so)?\"?\s*$", text, re.M):
    text += f'\n; Data Catalog\nextension = "{extdir}/pdo_pgsql.so"\n'
open(dst, "w").write("; Generated by install-aapanel.sh from " + src + " (re-generated on every install)\n" + text)
PY
cat >"$ETC_DIR/php-fpm.conf" <<EOF
; Data Catalog PHP-FPM (separate master; aaPanel's php-fpm is not touched). Written by install-aapanel.sh.
[global]
pid = /run/data-catalog/php-fpm.pid
error_log = $DATA_DIR/logs/php-fpm.log
daemonize = no

[data-catalog]
user = $SVC_USER
group = $SVC_USER
listen = $FPM_SOCK
listen.owner = $NGINX_USER
listen.group = $NGINX_USER
listen.mode = 0660
pm = dynamic
pm.max_children = 16
pm.start_servers = 2
pm.min_spare_servers = 2
pm.max_spare_servers = 6
pm.max_requests = 1000
request_terminate_timeout = 120s
catch_workers_output = yes
EOF
chmod 644 "$ETC_DIR/php.ini" "$ETC_DIR/php-fpm.conf"
"$APP_DIR/bin/php" -m | grep -x pdo_pgsql >/dev/null || die "The portal's PHP does not load pdo_pgsql." "Check $ETC_DIR/php.ini"
cat >/etc/systemd/system/data-catalog-php-fpm.service <<EOF
# Written by install-aapanel.sh
[Unit]
Description=Data Catalog PHP-FPM (aaPanel PHP $PHP_VER, private pool)
After=network.target postgresql.service clickhouse-server.service
RequiresMountsFor=$DATA_ROOT

[Service]
Type=simple
RuntimeDirectory=data-catalog
RuntimeDirectoryMode=0755
ExecStartPre=$PHP_DIR/sbin/php-fpm --test --fpm-config $ETC_DIR/php-fpm.conf -c $ETC_DIR/php.ini
ExecStart=$PHP_DIR/sbin/php-fpm --nodaemonize --fpm-config $ETC_DIR/php-fpm.conf -c $ETC_DIR/php.ini
ExecReload=/bin/kill -USR2 \$MAINPID
Restart=on-failure
RestartSec=5
PrivateTmp=true

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
run systemctl enable data-catalog-php-fpm
run systemctl restart data-catalog-php-fpm
for _ in $(seq 1 20); do [[ -S $FPM_SOCK ]] && break; sleep 0.5; done
[[ -S $FPM_SOCK ]] || die "data-catalog-php-fpm did not start." "journalctl -u data-catalog-php-fpm -n 50"
ok "PHP-FPM pool running as $SVC_USER on $FPM_SOCK"

# =====================================================================================
step "Database schema and admin account"
# =====================================================================================
as_svc() { (cd / && sudo -u "$SVC_USER" "$@"); }
run as_svc "$APP_DIR/bin/php" "$APP_DIR/scripts/migrate.php"
n_users=$(PGPASSWORD="$PG_PASSWORD" psql -X -h 127.0.0.1 -p "$PG_PORT" -U "$PG_USER" -d "$PG_DB" -Atc 'select count(*) from users')
if [[ "$n_users" == 0 || -n "$ADMIN_PASSWORD" ]]; then
  [[ -n "$ADMIN_PASSWORD" ]] || ADMIN_PASSWORD=$(randstr 16)
  (( ${#ADMIN_PASSWORD} >= 8 )) || die "--admin-password must have at least 8 characters."
  as_svc "$APP_DIR/bin/php" "$APP_DIR/scripts/create_user.php" "$ADMIN_USER" admin "$ADMIN_PASSWORD" >/dev/null 2>>"$LOG"
  ( umask 077; printf 'Data Catalog Portal admin (%s)\nUser:     %s\nPassword: %s\n' "$(date -Is)" "$ADMIN_USER" "$ADMIN_PASSWORD" >"$CRED_FILE" )
  ok "admin '$ADMIN_USER' ready (password also in $CRED_FILE, root only)"
else
  ok "schema up to date; $n_users existing account(s) kept"
fi

# =====================================================================================
step "Background workers"
# =====================================================================================
sed -e "s#/opt/data-catalog#$APP_DIR#g" -e "s#^RequiresMountsFor=/data#RequiresMountsFor=$DATA_ROOT#" \
  "$APP_DIR/deploy/systemd/data-catalog-worker@.service" >/etc/systemd/system/data-catalog-worker@.service
systemctl daemon-reload
for u in $(systemctl list-units --all --plain --no-legend 'data-catalog-worker@*' | awk '{print $1}'); do
  i=${u#data-catalog-worker@}; i=${i%.service}
  [[ "$i" =~ ^[0-9]+$ ]] && (( i > WORKERS )) && run systemctl disable --now "$u"
done
for i in $(seq 1 "$WORKERS"); do run systemctl enable "data-catalog-worker@$i"; run systemctl restart "data-catalog-worker@$i"; done
sleep 3
for i in $(seq 1 "$WORKERS"); do systemctl is-active -q "data-catalog-worker@$i" || die "Worker $i did not start." "journalctl -u data-catalog-worker@$i -n 50"; done
ok "$WORKERS worker(s) running"

# =====================================================================================
step "Nginx vhost on port $PORT (LAN/Tailscale only) and firewall"
# =====================================================================================
allow_lines="    allow 127.0.0.1;"$'\n'
for c in ${ALLOW_CIDRS//,/ }; do allow_lines+="    allow $c;"$'\n'; done
LOGS_DIR=/www/wwwlogs; [[ -d $LOGS_DIR ]] || LOGS_DIR=$DATA_DIR/logs
cat >"$VHOST.tmp" <<EOF
# Data Catalog portal. Written by install-aapanel.sh; re-generated on every install.
# Own port, private networks only: not reachable through the Cloudflare tunnel (which targets port 80).
server {
    listen $PORT;
    server_name _;
${allow_lines}    deny all;

    client_max_body_size 8m;
    server_tokens off;
    access_log $LOGS_DIR/data-catalog.access.log;
    error_log  $LOGS_DIR/data-catalog.error.log;
    add_header X-Content-Type-Options nosniff always;

    location = / { return 302 /data-catalog/; }
    location = /data-catalog { return 301 /data-catalog/; }

    location ^~ /data-catalog/assets/ {
        alias $APP_DIR/public/assets/;
        expires 7d;
        access_log off;
    }
    # everything else under /data-catalog/ goes to the PHP front controller
    location ^~ /data-catalog/ {
        include fastcgi_params;
        fastcgi_param SCRIPT_FILENAME $APP_DIR/public/index.php;
        fastcgi_param SCRIPT_NAME /data-catalog/index.php;
        fastcgi_param HTTP_AUTHORIZATION \$http_authorization;
        fastcgi_pass unix:$FPM_SOCK;
        fastcgi_read_timeout 120s;
    }
    location / { return 404; }
}
EOF
[[ -f $VHOST ]] && cp "$VHOST" "$VHOST.bak"
mv "$VHOST.tmp" "$VHOST"
if ! nginx -t >>"$LOG" 2>&1; then
  if [[ -f $VHOST.bak ]]; then mv "$VHOST.bak" "$VHOST"; else rm -f "$VHOST"; fi
  die "Nginx rejected the portal's vhost (nothing was reloaded; the previous config is back)." "See $LOG"
fi
rm -f "$VHOST.bak"
run nginx -s reload
for _ in $(seq 1 20); do curl -sf -o /dev/null "http://127.0.0.1:$PORT/data-catalog/" && break; sleep 0.5; done
curl -sf -o /dev/null "http://127.0.0.1:$PORT/data-catalog/" || die "The portal does not answer on port $PORT." "Check $LOGS_DIR/data-catalog.error.log and journalctl -u data-catalog-php-fpm"
if command -v ufw >/dev/null; then
  for c in ${ALLOW_CIDRS//,/ }; do
    if [[ "$c" == 100.64.0.0/10 ]]; then run ufw allow in on tailscale0 to any port "$PORT" proto tcp comment data-catalog
    else run ufw allow from "$c" to any port "$PORT" proto tcp comment data-catalog; fi
  done
  ufw_active && ok "UFW: port $PORT open to ${ALLOW_CIDRS//,/, } only" || warn "UFW is not active; rules were added but are not enforced"
else
  warn "ufw not installed; Nginx still refuses other networks"
fi
ok "vhost $VHOST (other vhosts untouched), Nginx reloaded"

# =====================================================================================
step "Sample data and health check"
# =====================================================================================
if [[ $WITH_SAMPLE == 1 && ! -d "$DATA_DIR/incoming/sample/sales_history" ]]; then
  run as_svc "$APP_DIR/venv/bin/python" "$APP_DIR/sample/generate_sample.py" --out "$DATA_DIR/incoming/sample"
  ok "sample files in $DATA_DIR/incoming/sample"
fi
if [[ $SKIP_VERIFY == 1 ]]; then warn "health check skipped"
else
  args=(); [[ $WITH_SAMPLE == 1 && -n "$ADMIN_PASSWORD" ]] && args=(--smoke "$ADMIN_USER")
  set +e
  ADMIN_PASS="$ADMIN_PASSWORD" BASE_URL="http://127.0.0.1:$PORT/data-catalog" "$APP_DIR/scripts/doctor.sh" "${args[@]}" 2>&1 | tee -a "$LOG" | sed 's/^/  /'
  rc=${PIPESTATUS[0]}; set -e
  (( rc == 0 )) || die "The health check reported problems (see above)." "Fix them, then: sudo $APP_DIR/scripts/doctor.sh"
fi

lan_ip=$(ip -o -4 addr show dev "$(ip route show default | awk '!_d {_d=1; print $5}')" | awk '!_d {_d=1; split($4,a,"/"); print a[1]}')
ts_ip=$(ip -o -4 addr show dev tailscale0 2>/dev/null | awk '!_d {_d=1; split($4,a,"/"); print a[1]}' || true)
printf '\n%s%s✓ Data Catalog Portal %s is %s.%s\n\n' "$B" "$G" "$APP_VERSION" "$([[ $UPGRADE == 1 ]] && echo upgraded || echo installed)" "$N"
printf '  LAN:        %shttp://%s:%s/data-catalog/%s\n' "$B" "$lan_ip" "$PORT" "$N"
[[ -n "$ts_ip" ]] && printf '  Tailscale:  http://%s:%s/data-catalog/\n' "$ts_ip" "$PORT"
[[ -n "$ADMIN_PASSWORD" ]] && printf '  Sign in:    %s / %s   (also in %s)\n' "$ADMIN_USER" "$ADMIN_PASSWORD" "$CRED_FILE"
printf '  Import from: %s/incoming\n' "$DATA_DIR"
printf '  Check:      sudo %s/scripts/doctor.sh\n' "$APP_DIR"
printf '  Logs:       journalctl -u "data-catalog-*" -f\n'
printf '  Update:     cd <repo> && git pull && sudo ./install-aapanel.sh\n\n'
