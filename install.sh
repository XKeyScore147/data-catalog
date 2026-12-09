#!/usr/bin/env bash
# =====================================================================================
#  Data Catalog Portal: one-command installer for Ubuntu 22.04 / 24.04 (x86_64)
#
#    sudo ./install.sh                         # fresh install, or upgrade an existing one
#    sudo ./install.sh --data-device /dev/sdb1 # mount this HDD partition at /data first
#    sudo ./install.sh --uninstall [--purge]   # remove services (and with --purge, data)
#    ./install.sh --help
#
#  Installs and configures, on this machine:
#    PostgreSQL (data on /data/postgres), ClickHouse (data on /data/clickhouse),
#    XAMPP Apache + PHP serving http://localhost/data-catalog/, the Python worker
#    services, generated secrets in /opt/data-catalog/.env and an admin account.
#  Safe to re-run: secrets, accounts and data are kept, and migrations are applied.
# =====================================================================================
set -Eeuo pipefail
umask 022

SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_VERSION="$(cat "$SRC/VERSION" 2>/dev/null || echo dev)"
PREFIX=/opt/data-catalog
DATA_ROOT=/data
SVC_USER=datacatalog
LAMPP=/opt/lampp
LOG=/var/log/data-catalog-install.log
CRED_FILE=/root/data-catalog-credentials.txt

# Pinned third-party downloads (checksums verified before anything is executed)
CH_VERSION=25.3.6.56
CH_TAG="v${CH_VERSION}-lts"
CH_BASE_URL="https://github.com/ClickHouse/ClickHouse/releases/download/${CH_TAG}"
XAMPP_VERSION=8.2.12
XAMPP_FILE="xampp-linux-x64-${XAMPP_VERSION}-0-installer.run"
XAMPP_URL="https://sourceforge.net/projects/xampp/files/XAMPP%20Linux/${XAMPP_VERSION}/${XAMPP_FILE}/download"
XAMPP_SHA256=df0774e7a6d0d0754a5f0132015411234b5f953df2365b693d3758fc35a30374

# ---- options -------------------------------------------------------------------------
DATA_DEVICE_ARG="" FORMAT=0 NO_HDD=0 ASSUME_YES=0 WITH_SAMPLE=0 WORKERS=2
LISTEN=127.0.0.1 ADMIN_USER=admin ADMIN_PASSWORD="" OFFLINE_DIR="" XAMPP_INSTALLER=""
REPLACE_WEBSERVER=0 UNINSTALL=0 PURGE=0 FORCE_OS=0 MYSQL_RESTORE=1 SKIP_VERIFY=0
ORIG_ARGS=("$@")

usage() {
  cat <<EOF
Data Catalog Portal installer ${APP_VERSION}

Usage: sudo $0 [options]

Storage (all data lives on an HDD mounted at ${DATA_ROOT}):
  --data-device DEV       Partition to mount at ${DATA_ROOT} (/dev/sdb1, UUID=..., LABEL=...).
                          It is added to /etc/fstab. Not needed if ${DATA_ROOT} is already mounted.
  --format                Create an ext4 filesystem on --data-device, but only if the device is
                          blank (no filesystem or partition signature). Never erases existing data.
  --no-hdd                Development only: keep data on the system disk, without the mount check.

Portal:
  --listen ADDR           Address Apache listens on (default 127.0.0.1 = this machine only;
                          use 0.0.0.0 to serve the portal and API to your network).
  --admin-user NAME       Initial admin account (default: admin).
  --admin-password PASS   Its password (default: generated). On an upgrade, this resets it.
  --workers N             Background worker services to run (default: 2).
  --with-sample           Generate the sample dataset and import "Sample Sales History" as an
                          end-to-end check (import, index, search through the API).
  --no-mysql-restore      Don't install MariaDB server binaries (only needed to restore MySQL dumps).

Downloads / offline:
  --offline-dir DIR       Take the XAMPP installer and the ClickHouse .tgz files from DIR
                          instead of downloading them (the bundled .run installer sets this).
  --xampp-installer FILE  Use this XAMPP ${XAMPP_VERSION} installer (.run) instead of downloading it.

Other:
  --replace-webserver     Stop and disable a system apache2/nginx that occupies port 80.
  --force-os              Continue on an untested Linux distribution.
  --skip-verify           Skip the final health check.
  --yes, -y               Don't ask questions (fail instead where a choice is required).
  --uninstall [--purge]   Remove the services, units and Apache config. --purge also deletes the
                          portal database, ClickHouse tables, ${PREFIX} and ${DATA_ROOT}/{staging,exports,logs}.
                          ${DATA_ROOT}/incoming, the HDD mount, XAMPP, PostgreSQL and ClickHouse stay installed.
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --data-device) DATA_DEVICE_ARG="${2:?}"; shift ;;
    --format) FORMAT=1 ;;
    --no-hdd) NO_HDD=1 ;;
    --listen) LISTEN="${2:?}"; shift ;;
    --admin-user) ADMIN_USER="${2:?}"; shift ;;
    --admin-password) ADMIN_PASSWORD="${2:?}"; shift ;;
    --workers) WORKERS="${2:?}"; shift ;;
    --with-sample) WITH_SAMPLE=1 ;;
    --no-mysql-restore) MYSQL_RESTORE=0 ;;
    --offline-dir) OFFLINE_DIR="${2:?}"; shift ;;
    --xampp-installer) XAMPP_INSTALLER="${2:?}"; shift ;;
    --replace-webserver) REPLACE_WEBSERVER=1 ;;
    --force-os) FORCE_OS=1 ;;
    --skip-verify) SKIP_VERIFY=1 ;;
    --yes|-y) ASSUME_YES=1 ;;
    --uninstall) UNINSTALL=1 ;;
    --purge) PURGE=1 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1 (see --help)" >&2; exit 64 ;;
  esac
  shift
done

# ---- output helpers ------------------------------------------------------------------
if [[ -t 1 ]]; then B=$'\e[1m'; G=$'\e[32m'; Y=$'\e[33m'; R=$'\e[31m'; D=$'\e[2m'; N=$'\e[0m'; else B= G= Y= R= D= N=; fi
STEP=0 STEPS=12 CURRENT="starting"
step() { STEP=$((STEP + 1)); CURRENT="$*"; printf '\n%s[%d/%d] %s%s\n' "$B" "$STEP" "$STEPS" "$*" "$N"; }
info() { printf '  %s\n' "$*"; }
ok()   { printf '  %s✓%s %s\n' "$G" "$N" "$*"; }
warn() { printf '  %s!%s %s\n' "$Y" "$N" "$*"; }
die()  { # die "what went wrong" "how to fix it"
  printf '\n%s✗ %s%s\n' "$R" "$1" "$N" >&2
  [[ -n "${2:-}" ]] && printf '  Fix: %s\n' "$2" >&2
  printf '  Full log: %s\n' "$LOG" >&2
  exit 1
}
on_error() {
  local rc=$? line=$1
  (( BASH_SUBSHELL > 0 )) && exit "$rc"   # report once, from the main shell
  printf '\n%s✗ Installation failed during "%s" (line %s, exit %s).%s\n' "$R" "$CURRENT" "$line" "$rc" "$N" >&2
  printf '  The last lines of %s show the failing command. Fix the cause and re-run the installer:\n' "$LOG" >&2
  printf '  it resumes safely (completed steps are skipped or repeated harmlessly).\n' >&2
  exit "$rc"
}
trap 'on_error $LINENO' ERR
run() { # run a command, output to the log only; on failure show its tail
  echo "+ $*" >>"$LOG"
  if ! "$@" >>"$LOG" 2>&1; then
    printf '  %s✗ command failed:%s %s\n' "$R" "$N" "$*" >&2
    tail -n 15 "$LOG" | sed 's/^/    /' >&2
    return 1
  fi
}
confirm() { # confirm "question" -> 0 yes / 1 no ; non-interactive => no
  [[ $ASSUME_YES == 1 || ! -t 0 ]] && return 1
  local a; read -r -p "  $1 [y/N] " a; [[ "$a" =~ ^[Yy]$ ]]
}
randstr() { tr -dc 'A-Za-z0-9' </dev/urandom | head -c "${1:-32}" || true; }
env_get() { grep -E "^$1=" "$PREFIX/.env" 2>/dev/null | tail -1 | cut -d= -f2- || true; }
env_set() { # env_set KEY VALUE: replace the line or append it
  local k=$1 v=$2 f="$PREFIX/.env"
  if grep -qE "^$k=" "$f"; then
    python3 - "$f" "$k" "$v" <<'PY'
import sys
f, k, v = sys.argv[1:]
lines = open(f).read().splitlines()
lines = [f"{k}={v}" if l.startswith(k + "=") else l for l in lines]
open(f, "w").write("\n".join(lines) + "\n")
PY
  else
    printf '%s=%s\n' "$k" "$v" >>"$f"
  fi
}
pg() { (cd / && sudo -u postgres psql -X -q -v ON_ERROR_STOP=1 "$@"); }
fetch() { # fetch URL DEST (resumable, retried)
  local url=$1 dest=$2
  run curl -fL --retry 4 --retry-delay 3 --connect-timeout 20 -o "$dest.part" "$url"
  mv "$dest.part" "$dest"
}

[[ $EUID -eq 0 ]] || { echo "Please run as root: sudo $0 $*" >&2; exit 1; }
mkdir -p "$(dirname "$LOG")"; touch "$LOG"; chmod 600 "$LOG"
echo "===== $(date -Is) data-catalog installer ${APP_VERSION}: $0 $* =====" >>"$LOG"

# =====================================================================================
#  Uninstall
# =====================================================================================
if [[ $UNINSTALL == 1 ]]; then
  STEPS=1; step "Uninstall Data Catalog$([[ $PURGE == 1 ]] && echo ' (purge)' || true)"
  if [[ $PURGE == 1 && $ASSUME_YES != 1 ]]; then
    [[ -t 0 ]] || die "--purge deletes the portal database and ClickHouse tables." "Re-run with --purge --yes to confirm."
    read -r -p "  Type 'delete' to delete the portal database, ClickHouse tables, ${PREFIX}, ${DATA_ROOT}/{staging,exports,logs} and the settings backup: " a
    [[ "$a" == delete ]] || die "Not confirmed; nothing was removed."
  fi
  units=$(systemctl list-units --all --plain --no-legend 'data-catalog-worker@*' | awk '{print $1}')
  for u in $units xampp-apache.service; do systemctl disable --now "$u" >>"$LOG" 2>&1 || true; done
  rm -f /etc/systemd/system/data-catalog-worker@.service /etc/systemd/system/xampp-apache.service \
        /etc/systemd/system/postgresql@.service.d/data-catalog.conf /etc/systemd/system/clickhouse-server.service.d/data-catalog.conf
  if [[ -f $LAMPP/etc/httpd.conf ]]; then
    sed -i '\#Include etc/extra/httpd-data-catalog.conf#d' "$LAMPP/etc/httpd.conf"
    rm -f "$LAMPP/etc/extra/httpd-data-catalog.conf"
  fi
  run systemctl daemon-reload
  ok "services, units and Apache configuration removed"
  if [[ $PURGE == 1 ]]; then
    db=$(env_get PG_DATABASE); db=${db:-data_catalog}; role=$(env_get PG_USER); role=${role:-catalog}
    chdb=$(env_get CH_DATABASE); chdb=${chdb:-catalog}
    if systemctl is-active -q 'postgresql@*' 2>/dev/null || pg -Atc 'select 1' >/dev/null 2>&1; then
      pg -c "DROP DATABASE IF EXISTS \"$db\" WITH (FORCE)" -c "DROP ROLE IF EXISTS \"$role\"" >>"$LOG" 2>&1 && ok "PostgreSQL database $db and role $role dropped"
    fi
    if command -v clickhouse-client >/dev/null && curl -sf http://127.0.0.1:8123/ping >/dev/null; then
      clickhouse-client --user "$(env_get CH_USER)" --password "$(env_get CH_PASSWORD)" -q "DROP DATABASE IF EXISTS \`$chdb\` SYNC" >>"$LOG" 2>&1 \
        && ok "ClickHouse database $chdb dropped" || warn "could not drop ClickHouse database $chdb (drop it manually)"
    fi
    rm -f /etc/clickhouse-server/users.d/data-catalog.xml /etc/clickhouse-server/config.d/data-catalog.xml
    rm -rf "$PREFIX" "${DATA_ROOT:?}/staging" "${DATA_ROOT:?}/exports" "${DATA_ROOT:?}/logs" "${DATA_ROOT:?}/.data-catalog"
    id "$SVC_USER" >/dev/null 2>&1 && userdel "$SVC_USER" >>"$LOG" 2>&1 || true
    if getent group "$SVC_USER" >/dev/null; then   # Apache's user was added to it
      for m in $(getent group "$SVC_USER" | cut -d: -f4 | tr ',' ' '); do gpasswd -d "$m" "$SVC_USER" >>"$LOG" 2>&1 || true; done
      groupdel "$SVC_USER" >>"$LOG" 2>&1 || true
    fi
    ok "removed $PREFIX (with its secrets and their backup on $DATA_ROOT), ${DATA_ROOT}/{staging,exports,logs} and the $SVC_USER user"
  fi
  printf '\n%sUninstalled.%s Kept: %s/incoming, the %s mount, XAMPP, PostgreSQL and ClickHouse packages%s.\n' "$B" "$N" "$DATA_ROOT" "$DATA_ROOT" \
    "$([[ $PURGE == 1 ]] || echo ", the portal database and all imported data")"
  exit 0
fi

UPGRADE=0; [[ -f "$PREFIX/.env" ]] && UPGRADE=1
printf '%sData Catalog Portal %s: %s%s\n' "$B" "$APP_VERSION" "$([[ $UPGRADE == 1 ]] && echo "upgrading the installation in $PREFIX" || echo "fresh installation")" "$N"
printf '%sProgress details: %s%s\n' "$D" "$LOG" "$N"

# =====================================================================================
step "Checking this machine"
# =====================================================================================
for f in public/index.php worker/requirements.txt migrations deploy/systemd/data-catalog-worker@.service scripts/check_storage.sh; do
  [[ -e "$SRC/$f" ]] || die "Installer files are incomplete: $SRC/$f is missing." "Use the complete release archive."
done
# shellcheck disable=SC1091
. /etc/os-release
if [[ "${ID:-}" != ubuntu || ! "${VERSION_ID:-}" =~ ^(22\.04|24\.04)$ ]]; then
  [[ $FORCE_OS == 1 ]] || die "This installer supports Ubuntu 22.04 and 24.04 (found: ${PRETTY_NAME:-unknown})." "Use Ubuntu 22.04/24.04, or pass --force-os to try anyway."
  warn "untested OS ${PRETTY_NAME:-}; continuing because of --force-os"
fi
[[ "$(uname -m)" == x86_64 ]] || die "XAMPP and the pinned ClickHouse build need x86_64 (found $(uname -m))."
[[ -d /run/systemd/system ]] || die "systemd is not running; the worker and database services need it."
[[ "$WORKERS" =~ ^[1-9][0-9]?$ ]] || die "--workers must be a number from 1 to 99."
mem_gb=$(awk '/MemTotal/ {printf "%d", $2/1024/1024}' /proc/meminfo)
(( mem_gb >= 4 )) || warn "only ${mem_gb} GiB RAM; 8 GiB or more is recommended for ClickHouse."
# Port 80: must be free or already XAMPP's own Apache
port80_foreign() { # prints "name (pid N)" of a non-XAMPP process listening on :80, if any
  local pids p exe
  if command -v ss >/dev/null; then pids=$(ss -ltnpH 'sport = :80' 2>/dev/null | grep -o 'pid=[0-9]*' | cut -d= -f2 | sort -u || true)
  elif command -v fuser >/dev/null; then pids=$(fuser -n tcp 80 2>/dev/null || true)
  else return 0; fi
  for p in $pids; do
    exe=$(readlink -f "/proc/$p/exe" 2>/dev/null || true)
    [[ "$exe" == "$LAMPP"/* ]] && continue
    echo "$(cat "/proc/$p/comm" 2>/dev/null || echo "${exe:-?}") (pid $p)"; return 0
  done
}
holder=$(port80_foreign)
if [[ -n "$holder" ]]; then
  if [[ $REPLACE_WEBSERVER == 1 ]]; then
    for s in apache2 nginx lighttpd caddy; do systemctl disable --now "$s" >>"$LOG" 2>&1 || true; done
    holder=$(port80_foreign)
    [[ -z "$holder" ]] || die "Port 80 is still used by $holder after stopping apache2/nginx/lighttpd/caddy." "Stop it yourself, then re-run."
    ok "stopped the system web server on port 80 (--replace-webserver)"
  else
    die "Port 80 is used by $holder. XAMPP's Apache needs it." "Stop that service (e.g. sudo systemctl disable --now apache2), or re-run with --replace-webserver."
  fi
fi
ok "Ubuntu ${VERSION_ID}, $(nproc) CPUs, ${mem_gb} GiB RAM, systemd"

# =====================================================================================
step "Preparing the data disk (${DATA_ROOT})"
# =====================================================================================
root_disk() { # kernel name of the disk holding / (empty in containers / unusual layouts)
  local s; s=$(findmnt -no SOURCE / 2>/dev/null || true); [[ -b "$s" ]] || return 0
  lsblk -no PKNAME "$s" 2>/dev/null | head -1 || true
}
resolve_dev() { case "$1" in UUID=*|LABEL=*) blkid -t "$1" -o device 2>/dev/null | head -1 || true ;; *) readlink -f "$1" || true ;; esac; }
candidates() { # unmounted partitions/disks with a filesystem, excluding the system disk
  local rd; rd=$(root_disk)
  lsblk -rpno NAME,TYPE,FSTYPE,MOUNTPOINT,SIZE,PKNAME | awk -v rd="/dev/$rd" '
    ($2=="part"||$2=="disk") && $4=="" && $1!=rd && $6!=rd && $1 !~ /loop|zram|sr[0-9]/ {print $1" "$3" "$5}'
}
REQUIRE_MOUNT=true
if mountpoint -q "$DATA_ROOT"; then
  DATA_SRC=$(findmnt -no SOURCE "$DATA_ROOT")
  ok "$DATA_ROOT is already mounted from $DATA_SRC"
elif [[ -n "$DATA_DEVICE_ARG" ]]; then
  dev=$(resolve_dev "$DATA_DEVICE_ARG")
  [[ -n "$dev" && -b "$dev" ]] || die "Device '$DATA_DEVICE_ARG' was not found." "Check the name with: lsblk -f"
  rd=$(root_disk)
  if [[ -n "$rd" ]] && [[ "$(basename "$dev")" == "$rd" || "$(lsblk -no PKNAME "$dev" 2>/dev/null | head -1 || true)" == "$rd" ]]; then
    die "$dev is on the system disk." "Choose a separate HDD partition (lsblk -f)."
  fi
  [[ -z "$(findmnt -no TARGET -S "$dev" || true)" ]] || die "$dev is already mounted at $(findmnt -no TARGET -S "$dev")." "Unmount it first, or mount it at $DATA_ROOT yourself."
  if [[ "$(lsblk -no TYPE "$dev" | head -1)" == disk && $(lsblk -no NAME "$dev" | wc -l) -gt 1 ]]; then
    die "$dev has partitions." "Pass one partition, e.g. ${dev}1 (see lsblk -f)."
  fi
  fstype=$(blkid -s TYPE -o value "$dev" || true)
  if [[ -z "$fstype" ]]; then
    [[ -z "$(wipefs -n "$dev" 2>/dev/null | tail -n +2)" ]] || die "$dev has no filesystem but carries other signatures (e.g. a partition table)." "Inspect it with: sudo wipefs -n $dev"
    [[ $FORMAT == 1 ]] || die "$dev is blank (no filesystem)." "Re-run with --format to create an ext4 filesystem on it."
    info "creating ext4 on blank device $dev"
    run mkfs.ext4 -q -L dcdata -m 1 "$dev"
    fstype=ext4
  fi
  uuid=$(blkid -s UUID -o value "$dev")
  [[ -n "$uuid" ]] || die "Could not read the filesystem UUID of $dev."
  mkdir -p "$DATA_ROOT"
  if ! grep -qE "^[^#]*[[:space:]]${DATA_ROOT}[[:space:]]" /etc/fstab; then
    cp /etc/fstab "/etc/fstab.before-data-catalog.$(date +%s)"
    echo "UUID=$uuid $DATA_ROOT $fstype defaults,noatime,nofail 0 2" >>/etc/fstab
    info "added $DATA_ROOT to /etc/fstab (backup kept next to it)"
  fi
  systemctl daemon-reload
  run mount "$DATA_ROOT"
  mountpoint -q "$DATA_ROOT" || die "Mounting $dev at $DATA_ROOT failed."
  DATA_SRC=$dev
  ok "mounted $dev ($fstype, $(lsblk -dno SIZE "$dev" | tr -d ' ')) at $DATA_ROOT"
elif [[ $NO_HDD == 1 ]]; then
  REQUIRE_MOUNT=false; DATA_SRC=""
  mkdir -p "$DATA_ROOT"
  warn "--no-hdd: data stays on the system disk and the mount check is off (development only)"
else
  mapfile -t cands < <(candidates)
  echo "  $DATA_ROOT is not a mounted disk. All imported data lives there, so it must be a separate HDD." >&2
  if (( ${#cands[@]} )); then
    echo "  Unmounted disks/partitions found:" >&2
    for c in "${cands[@]}"; do echo "    $c" >&2; done
    if (( ${#cands[@]} == 1 )) && [[ -n "$(awk '{print $2}' <<<"${cands[0]}")" ]] && confirm "Mount $(awk '{print $1}' <<<"${cands[0]}") at $DATA_ROOT (added to /etc/fstab)?"; then
      exec "$0" --data-device "$(awk '{print $1}' <<<"${cands[0]}")" ${ORIG_ARGS[@]+"${ORIG_ARGS[@]}"}
    fi
  fi
  die "No HDD is mounted at $DATA_ROOT." \
      "Re-run with --data-device /dev/sdXN (add --format only for a blank disk). For a test machine without a separate disk: --no-hdd"
fi
DATA_UUID=""; [[ -n "${DATA_SRC:-}" ]] && DATA_UUID=$(blkid -s UUID -o value "$DATA_SRC" 2>/dev/null || true)
size_gb=$(df -Pk "$DATA_ROOT" | awk 'NR==2 {printf "%d", $2/1024/1024}')
free_gb=$(df -Pk "$DATA_ROOT" | awk 'NR==2 {printf "%d", $4/1024/1024}')
MIN_FREE=$(( size_gb / 10 )); (( MIN_FREE > 50 )) && MIN_FREE=50; (( MIN_FREE < 2 )) && MIN_FREE=2
(( free_gb > MIN_FREE )) || die "Only ${free_gb} GiB free on $DATA_ROOT." "Free up space on the disk first."
info "${free_gb} GiB free of ${size_gb} GiB; new jobs are refused below ${MIN_FREE} GiB"

# =====================================================================================
step "Installing system packages (apt)"
# =====================================================================================
export DEBIAN_FRONTEND=noninteractive
PKGS=(postgresql postgresql-client python3 python3-venv p7zip-full zip unzip rsync curl ca-certificates
      jq net-tools util-linux e2fsprogs bc acl tzdata sudo)
[[ $MYSQL_RESTORE == 1 ]] && PKGS+=(mariadb-server mariadb-client)
missing=(); for p in "${PKGS[@]}"; do dpkg-query -W -f='${Status}' "$p" 2>/dev/null | grep "ok installed" >/dev/null || missing+=("$p"); done
if (( ${#missing[@]} )); then
  info "installing: ${missing[*]}"
  run apt-get update
  # keep MariaDB from starting a system instance: the worker starts private ones only for dump restores
  [[ " ${missing[*]} " == *" mariadb-server "* ]] && { mkdir -p /etc/systemd/system; ln -sf /dev/null /etc/systemd/system/mariadb.service; }
  run apt-get install -y --no-install-recommends "${missing[@]}"
  [[ -L /etc/systemd/system/mariadb.service ]] && { rm -f /etc/systemd/system/mariadb.service; systemctl daemon-reload; systemctl disable mariadb >>"$LOG" 2>&1 || true; }
fi
ok "packages installed"

# =====================================================================================
step "Installing the portal into ${PREFIX}"
# =====================================================================================
if ! id "$SVC_USER" >/dev/null 2>&1; then
  getent group "$SVC_USER" >/dev/null || run groupadd --system "$SVC_USER"
  run useradd --system --gid "$SVC_USER" --home-dir "$PREFIX" --no-create-home --shell /usr/sbin/nologin "$SVC_USER"
fi
mkdir -p "$PREFIX"
run rsync -a --delete --exclude '.git/' --exclude '/.env' --exclude '/venv/' --exclude '/dist/' --exclude '/vendor-downloads/' --exclude '/vendor/' \
  --exclude '__pycache__/' --exclude 'node_modules/' "$SRC/" "$PREFIX/"
chown -R root:"$SVC_USER" "$PREFIX"
chmod -R u=rwX,g=rX,o= "$PREFIX"
chmod 755 "$PREFIX"
if [[ ! -x "$PREFIX/venv/bin/python" ]]; then run python3 -m venv "$PREFIX/venv"; fi
run "$PREFIX/venv/bin/pip" install -q --upgrade pip
run "$PREFIX/venv/bin/pip" install -q -r "$PREFIX/worker/requirements.txt"
chown -R root:"$SVC_USER" "$PREFIX/venv"; chmod -R g+rX "$PREFIX/venv"

# .env: generated once, kept on upgrades (new keys from .env.example are appended)
# A root-only copy is kept on the HDD, so reinstalling the OS and re-attaching the disk keeps the
# encryption key (stored connection passwords) and database credentials.
ENV_BACKUP="$DATA_ROOT/.data-catalog/env.backup"
if [[ ! -f "$PREFIX/.env" && -f "$ENV_BACKUP" ]]; then
  cp "$ENV_BACKUP" "$PREFIX/.env"
  info "restored settings and secrets from $ENV_BACKUP (existing data on this disk is reused)"
fi
if [[ ! -f "$PREFIX/.env" ]]; then
  cp "$PREFIX/.env.example" "$PREFIX/.env"
  env_set APP_KEY "$(python3 -c 'import base64,os;print(base64.b64encode(os.urandom(32)).decode())')"
  env_set PG_PASSWORD "$(randstr 32)"
  env_set CH_PASSWORD "$(randstr 32)"
  info "generated APP_KEY and database passwords"
else
  while IFS= read -r line; do
    k=${line%%=*}; grep -qE "^$k=" "$PREFIX/.env" || { echo "$line" >>"$PREFIX/.env"; info "added new setting $k"; }
  done < <(grep -E '^[A-Z_][A-Z0-9_]*=' "$PREFIX/.env.example")
fi
env_set APP_ENV production
env_set APP_BASE_PATH /data-catalog
env_set PYTHON_BIN "$PREFIX/venv/bin/python"
env_set PHP_BIN "$LAMPP/bin/php"
env_set DATA_REQUIRE_MOUNT "$REQUIRE_MOUNT"
env_set DATA_DEVICE "$([[ -n "$DATA_UUID" ]] && echo "UUID=$DATA_UUID" || echo "")"
env_set DATA_MIN_FREE_GB "$MIN_FREE"
chown root:"$SVC_USER" "$PREFIX/.env"; chmod 640 "$PREFIX/.env"
mkdir -p "$(dirname "$ENV_BACKUP")"; chmod 700 "$(dirname "$ENV_BACKUP")"
install -m 600 -o root -g root "$PREFIX/.env" "$ENV_BACKUP"
PG_DB=$(env_get PG_DATABASE); PG_USER=$(env_get PG_USER); PG_PASSWORD=$(env_get PG_PASSWORD)
CH_USER=$(env_get CH_USER); CH_PASSWORD=$(env_get CH_PASSWORD); CH_DB=$(env_get CH_DATABASE)
[[ -n "$PG_PASSWORD" && "$PG_PASSWORD" != change-me && -n "$CH_PASSWORD" && "$CH_PASSWORD" != change-me ]] \
  || die "$PREFIX/.env still has placeholder passwords." "Set PG_PASSWORD and CH_PASSWORD in $PREFIX/.env (or delete the file to regenerate it), then re-run."

# data directories on the HDD
run "$PREFIX/scripts/check_storage.sh" --create-dirs --no-space-check
mkdir -p "$DATA_ROOT"/{incoming,staging,exports,logs}
chown root:"$SVC_USER" "$DATA_ROOT/incoming"; chmod 2775 "$DATA_ROOT/incoming"
for d in staging exports logs; do
  # recursive only when the owner is wrong (e.g. a disk from a previous installation with other UIDs)
  [[ "$(stat -c %U "$DATA_ROOT/$d")" == "$SVC_USER" ]] || chown -R "$SVC_USER:$SVC_USER" "$DATA_ROOT/$d"
  chmod 2770 "$DATA_ROOT/$d"
done
ok "portal ${APP_VERSION} in $PREFIX, Python environment ready, secrets in $PREFIX/.env (mode 640)"

# =====================================================================================
step "PostgreSQL (metadata and job queue on ${DATA_ROOT}/postgres)"
# =====================================================================================
PGV=$(ls /usr/lib/postgresql | sort -V | tail -1)
mkdir -p /etc/systemd/system/postgresql@.service.d
sed "s#/opt/data-catalog#$PREFIX#g" "$PREFIX/deploy/systemd/postgresql@.service.d/data-catalog.conf" >/etc/systemd/system/postgresql@.service.d/data-catalog.conf
systemctl daemon-reload
cluster_dir=$(pg_lsclusters -h 2>/dev/null | awk -v v="$PGV" '$1==v && $2=="main" {print $6}')
if [[ "$cluster_dir" != "$DATA_ROOT/postgres/"* ]]; then
  user_dbs=0
  if [[ -n "$cluster_dir" ]]; then
    run systemctl start "postgresql@${PGV}-main"
    user_dbs=$(pg -Atc "select count(*) from pg_database where datname not in ('postgres','template0','template1')")
  fi
  existing=$(cat "$DATA_ROOT"/postgres/*/main/PG_VERSION 2>/dev/null | head -1 || true)
  if [[ -n "$existing" && "$existing" != "$PGV" ]]; then
    die "$DATA_ROOT/postgres holds a PostgreSQL $existing cluster, but this system has PostgreSQL $PGV." \
        "Install postgresql-$existing to reuse it (or upgrade it with pg_upgradecluster), then re-run."
  fi
  if [[ "$user_dbs" == 0 ]]; then
    [[ -n "$cluster_dir" ]] && run pg_dropcluster --stop "$PGV" main
    mkdir -p "$DATA_ROOT/postgres"; chown postgres:postgres "$DATA_ROOT/postgres"; chmod 700 "$DATA_ROOT/postgres"
    if [[ -n "$existing" ]]; then
      # disk from a previous installation: register its cluster instead of creating a new one
      # (Debian keeps the config in /etc: create it with a throwaway cluster, then point it at the data)
      chown -R postgres:postgres "$DATA_ROOT/postgres"
      tmp_pg="/var/lib/postgresql/$PGV/main-installer-tmp"; rm -rf "$tmp_pg"
      run pg_createcluster --locale C.UTF-8 -e UTF8 -d "$tmp_pg" "$PGV" main
      sed -i -E "s#^data_directory\s*=.*#data_directory = '$DATA_ROOT/postgres/$PGV/main'#" "/etc/postgresql/$PGV/main/postgresql.conf"
      rm -rf "$tmp_pg"
      ok "PostgreSQL $PGV: existing cluster on $DATA_ROOT/postgres/$PGV/main reused"
    else
      run pg_createcluster --locale C.UTF-8 -e UTF8 -d "$DATA_ROOT/postgres/$PGV/main" "$PGV" main
      ok "PostgreSQL $PGV cluster created on $DATA_ROOT/postgres/$PGV/main"
    fi
  else
    warn "PostgreSQL cluster $PGV/main already holds other databases; it stays at $cluster_dir (not on the HDD)"
  fi
else
  ok "PostgreSQL $PGV cluster already on $cluster_dir"
fi
run systemctl enable "postgresql@${PGV}-main"
run systemctl restart "postgresql@${PGV}-main"
for _ in $(seq 1 30); do pg -Atc 'select 1' >/dev/null 2>&1 && break; sleep 1; done
pg -v role="$PG_USER" -v pw="$PG_PASSWORD" -v db="$PG_DB" >>"$LOG" 2>&1 <<'SQL'
SELECT format('CREATE ROLE %I LOGIN PASSWORD %L', :'role', :'pw') WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = :'role') \gexec
SELECT format('ALTER ROLE %I LOGIN PASSWORD %L', :'role', :'pw') \gexec
SELECT format('CREATE DATABASE %I OWNER %I ENCODING ''UTF8'' TEMPLATE template0', :'db', :'role') WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = :'db') \gexec
SQL
PGPASSWORD="$PG_PASSWORD" psql -X -h 127.0.0.1 -U "$PG_USER" -d "$PG_DB" -Atc 'select 1' >/dev/null 2>>"$LOG" \
  || die "Cannot log in to PostgreSQL as $PG_USER over TCP." "Check that pg_hba.conf allows 'host all all 127.0.0.1/32 scram-sha-256'."
ok "database $PG_DB and role $PG_USER ready"

# =====================================================================================
step "ClickHouse ${CH_VERSION} (records and search index on ${DATA_ROOT}/clickhouse)"
# =====================================================================================
have_ch=$(clickhouse-server --version 2>/dev/null | grep -o '[0-9]\+\.[0-9]\+\.[0-9]\+\.[0-9]\+' | head -1 || true)
if [[ -z "$have_ch" ]]; then
  tmp=$(mktemp -d)
  for pkg in clickhouse-common-static clickhouse-server clickhouse-client; do
    f="${pkg}-${CH_VERSION}-amd64.tgz"
    if [[ -n "$OFFLINE_DIR" && -f "$OFFLINE_DIR/$f" ]]; then cp "$OFFLINE_DIR/$f" "$tmp/$f"; [[ -f "$OFFLINE_DIR/$f.sha512" ]] && cp "$OFFLINE_DIR/$f.sha512" "$tmp/"
    else
      info "downloading $f"
      fetch "$CH_BASE_URL/$f" "$tmp/$f"
      fetch "$CH_BASE_URL/$f.sha512" "$tmp/$f.sha512"
    fi
    [[ -f "$tmp/$f.sha512" ]] || die "No checksum for $f." "Put $f.sha512 next to it in --offline-dir."
    (cd "$tmp" && sha512sum -c --status "$f.sha512") || die "Checksum mismatch for $f (corrupt or tampered download)." "Delete it and re-run."
    run tar -xzf "$tmp/$f" -C "$tmp"
  done
  run env CLICKHOUSE_DATADIR="$DATA_ROOT/clickhouse" "$tmp/clickhouse-common-static-$CH_VERSION/install/doinst.sh"
  run env CLICKHOUSE_DATADIR="$DATA_ROOT/clickhouse" "$tmp/clickhouse-server-$CH_VERSION/install/doinst.sh" configure </dev/null
  run env CLICKHOUSE_DATADIR="$DATA_ROOT/clickhouse" "$tmp/clickhouse-client-$CH_VERSION/install/doinst.sh"
  rm -rf "$tmp"
  ok "ClickHouse $CH_VERSION installed (checksums verified)"
else
  ok "ClickHouse $have_ch already installed"
fi
mkdir -p "$DATA_ROOT/clickhouse" /etc/clickhouse-server/config.d /etc/clickhouse-server/users.d
chown -R clickhouse:clickhouse "$DATA_ROOT/clickhouse"; chmod 750 "$DATA_ROOT/clickhouse"
install -m 640 -o clickhouse -g clickhouse "$PREFIX/deploy/clickhouse/config.d/data-catalog.xml" /etc/clickhouse-server/config.d/data-catalog.xml
ch_hash=$(printf '%s' "$CH_PASSWORD" | sha256sum | cut -d' ' -f1)
sed -e "s/REPLACE_WITH_SHA256_OF_CH_PASSWORD/$ch_hash/" -e "/<users>/,/<\/users>/ s#<\(/\?\)catalog>#<\1${CH_USER}>#" \
  "$PREFIX/deploy/clickhouse/users.d/data-catalog.xml" >/etc/clickhouse-server/users.d/data-catalog.xml
# lock the built-in 'default' user (empty password out of the box) to a random password, local only
default_pw_file=/etc/clickhouse-server/users.d/default-user.xml
if [[ ! -f $default_pw_file ]]; then
  cat >"$default_pw_file" <<EOF
<!-- Written by the Data Catalog installer: the built-in 'default' user ships without a password. -->
<clickhouse><users><default>
  <password remove="1"/>
  <password_sha256_hex>$(randstr 40 | sha256sum | cut -d' ' -f1)</password_sha256_hex>
  <networks replace="replace"><ip>127.0.0.1</ip><ip>::1</ip></networks>
</default></users></clickhouse>
EOF
fi
chown clickhouse:clickhouse /etc/clickhouse-server/users.d/*.xml; chmod 640 /etc/clickhouse-server/users.d/*.xml
mkdir -p /etc/systemd/system/clickhouse-server.service.d
sed "s#/opt/data-catalog#$PREFIX#g" "$PREFIX/deploy/systemd/clickhouse-server.service.d/data-catalog.conf" >/etc/systemd/system/clickhouse-server.service.d/data-catalog.conf
systemctl daemon-reload
run systemctl enable clickhouse-server
run systemctl restart clickhouse-server
for _ in $(seq 1 60); do curl -sf http://127.0.0.1:8123/ping >/dev/null && break; sleep 1; done
curl -sf http://127.0.0.1:8123/ping >/dev/null || die "ClickHouse did not start." "See: journalctl -u clickhouse-server -n 50 and /var/log/clickhouse-server/clickhouse-server.err.log"
[[ "$(curl -s -u "$CH_USER:$CH_PASSWORD" 'http://127.0.0.1:8123/' --data-binary 'SELECT 1')" == 1 ]] \
  || die "ClickHouse rejects the portal user $CH_USER." "Check /etc/clickhouse-server/users.d/data-catalog.xml"
ok "ClickHouse running on 127.0.0.1:8123 with data in $DATA_ROOT/clickhouse; 'default' user locked"

# =====================================================================================
step "XAMPP ${XAMPP_VERSION} (Apache + PHP for the web UI and REST API)"
# =====================================================================================
if [[ ! -x "$LAMPP/lampp" ]]; then
  inst="$XAMPP_INSTALLER"
  [[ -z "$inst" && -n "$OFFLINE_DIR" && -f "$OFFLINE_DIR/$XAMPP_FILE" ]] && inst="$OFFLINE_DIR/$XAMPP_FILE"
  if [[ -z "$inst" ]]; then
    mkdir -p /var/cache/data-catalog; inst="/var/cache/data-catalog/$XAMPP_FILE"
    if [[ ! -f "$inst" ]] || ! echo "$XAMPP_SHA256  $inst" | sha256sum -c --status; then
      info "downloading $XAMPP_FILE (~160 MB)"
      fetch "$XAMPP_URL" "$inst"
    fi
  fi
  [[ -f "$inst" ]] || die "XAMPP installer $inst not found."
  echo "$XAMPP_SHA256  $inst" | sha256sum -c --status \
    || die "The XAMPP installer's SHA-256 does not match the pinned $XAMPP_VERSION release." "Download $XAMPP_FILE again (or pass the genuine file with --xampp-installer)."
  chmod +x "$inst"
  info "running the XAMPP installer (unattended)"
  run "$inst" --mode unattended --unattendedmodeui none
  [[ -x "$LAMPP/lampp" ]] || die "XAMPP did not install into $LAMPP."
  ok "XAMPP $XAMPP_VERSION installed (checksum verified)"
else
  ok "XAMPP already installed in $LAMPP"
fi
# The XAMPP installer starts all of its services; the portal only needs Apache, run by systemd below.
"$LAMPP/lampp" stop >>"$LOG" 2>&1 || true
php_ver=$("$LAMPP/bin/php" -r 'echo PHP_VERSION;')
"$LAMPP/bin/php" -r 'exit(version_compare(PHP_VERSION, "8.1.0", ">=") ? 0 : 1);' || die "XAMPP's PHP $php_ver is too old (8.1+ needed)." "Install XAMPP 8.2: remove $LAMPP or upgrade it."
for m in pdo_pgsql curl openssl mbstring json; do
  "$LAMPP/bin/php" -m | grep -ix "$m" >/dev/null || die "XAMPP's PHP lacks the $m extension." "Enable extension=$m in $LAMPP/etc/php.ini"
done
tz=$(timedatectl show -p Timezone --value 2>/dev/null || cat /etc/timezone 2>/dev/null || echo UTC); tz=${tz:-UTC}
sed -i "s#^;\?date.timezone\s*=.*#date.timezone = $tz#" "$LAMPP/etc/php.ini"
# Apache: portal include, listen address
sed "s#^Define DATA_CATALOG_DIR .*#Define DATA_CATALOG_DIR $PREFIX#" "$PREFIX/deploy/xampp/httpd-data-catalog.conf" >"$LAMPP/etc/extra/httpd-data-catalog.conf"
grep -q '^Include etc/extra/httpd-data-catalog.conf' "$LAMPP/etc/httpd.conf" || echo 'Include etc/extra/httpd-data-catalog.conf' >>"$LAMPP/etc/httpd.conf"
listen_line="Listen 80"; [[ "$LISTEN" != 0.0.0.0 && "$LISTEN" != "*" ]] && listen_line="Listen $LISTEN:80"
sed -i -E "s#^Listen ([0-9.]+:)?80\$#$listen_line#" "$LAMPP/etc/httpd.conf"
for mod in rewrite_module headers_module; do
  grep -qE "^LoadModule $mod" "$LAMPP/etc/httpd.conf" || sed -i -E "s/^#(LoadModule $mod .*)/\1/" "$LAMPP/etc/httpd.conf"
done
apache_user=$(awk '/^User / {print $2}' "$LAMPP/etc/httpd.conf"); apache_user=${apache_user:-daemon}
usermod -aG "$SVC_USER" "$apache_user"
run "$LAMPP/bin/apachectl" -t
cat >/etc/systemd/system/xampp-apache.service <<EOF
# Written by the Data Catalog installer: runs only XAMPP's Apache (not its MySQL/FTP).
[Unit]
Description=XAMPP Apache (Data Catalog portal)
After=network-online.target postgresql.service clickhouse-server.service
Wants=network-online.target

[Service]
Type=forking
ExecStart=$LAMPP/lampp startapache
ExecStop=$LAMPP/lampp stopapache
ExecReload=$LAMPP/lampp reloadapache
PIDFile=$LAMPP/logs/httpd.pid
TimeoutStartSec=90
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF
ok "Apache configured: http://$([[ $LISTEN == 127.0.0.1 ]] && echo localhost || echo "$LISTEN")/data-catalog/ (PHP $php_ver, timezone $tz)"

# =====================================================================================
step "Database schema and admin account"
# =====================================================================================
as_svc() { (cd / && sudo -u "$SVC_USER" "$@"); }
run as_svc "$LAMPP/bin/php" "$PREFIX/scripts/migrate.php"
n_users=$(PGPASSWORD="$PG_PASSWORD" psql -X -h 127.0.0.1 -U "$PG_USER" -d "$PG_DB" -Atc 'select count(*) from users')
NEW_ADMIN=0
if [[ "$n_users" == 0 || -n "$ADMIN_PASSWORD" ]]; then
  [[ -n "$ADMIN_PASSWORD" ]] || { ADMIN_PASSWORD=$(randstr 16); NEW_ADMIN=1; }
  (( ${#ADMIN_PASSWORD} >= 8 )) || die "--admin-password must have at least 8 characters."
  as_svc "$LAMPP/bin/php" "$PREFIX/scripts/create_user.php" "$ADMIN_USER" admin "$ADMIN_PASSWORD" >/dev/null 2>>"$LOG"
  ( umask 077; cat >"$CRED_FILE" <<EOF
Data Catalog Portal: initial administrator ($(date -Is))
URL:      http://$([[ $LISTEN == 127.0.0.1 ]] && echo localhost || echo "<this-server>")/data-catalog/
User:     $ADMIN_USER
Password: $ADMIN_PASSWORD
Change it after the first sign-in (Settings → Users). Database passwords are in $PREFIX/.env.
EOF
  )
  ok "admin account '$ADMIN_USER' ready (password saved to $CRED_FILE, readable by root only)"
else
  ok "schema up to date; existing accounts kept ($n_users user(s))"
fi

# =====================================================================================
step "Background workers"
# =====================================================================================
sed "s#/opt/data-catalog#$PREFIX#g" "$PREFIX/deploy/systemd/data-catalog-worker@.service" >/etc/systemd/system/data-catalog-worker@.service
systemctl daemon-reload
# remove instances above the requested count (upgrade with fewer --workers)
for u in $(systemctl list-units --all --plain --no-legend 'data-catalog-worker@*' | awk '{print $1}'); do
  i=${u#data-catalog-worker@}; i=${i%.service}
  [[ "$i" =~ ^[0-9]+$ ]] && (( i > WORKERS )) && run systemctl disable --now "$u"
done
for i in $(seq 1 "$WORKERS"); do
  run systemctl enable "data-catalog-worker@$i"
  run systemctl restart "data-catalog-worker@$i"   # SIGTERM: running jobs checkpoint and resume
done
sleep 3
for i in $(seq 1 "$WORKERS"); do
  systemctl is-active -q "data-catalog-worker@$i" || die "Worker $i did not start." "See: journalctl -u data-catalog-worker@$i -n 50"
done
ok "$WORKERS worker service(s) running (data-catalog-worker@1..$WORKERS)"

# =====================================================================================
step "Starting the web server"
# =====================================================================================
run systemctl enable xampp-apache
run systemctl restart xampp-apache
for _ in $(seq 1 30); do curl -sf -o /dev/null "http://127.0.0.1/data-catalog/" && break; sleep 1; done
curl -sf -o /dev/null "http://127.0.0.1/data-catalog/" || die "The portal does not answer on http://127.0.0.1/data-catalog/." "See: journalctl -u xampp-apache and $LAMPP/logs/error_log"
ok "portal answering"

# =====================================================================================
step "Sample data"
# =====================================================================================
if [[ $WITH_SAMPLE == 1 ]]; then
  if [[ ! -d "$DATA_ROOT/incoming/sample/sales_history" ]]; then
    run as_svc "$PREFIX/venv/bin/python" "$PREFIX/sample/generate_sample.py" --out "$DATA_ROOT/incoming/sample"
  fi
  ok "sample files in $DATA_ROOT/incoming/sample"
else
  info "skipped (add --with-sample to generate demo data and run an end-to-end check)"
fi

# =====================================================================================
step "Health check"
# =====================================================================================
if [[ $SKIP_VERIFY == 1 ]]; then
  warn "skipped (--skip-verify)"
else
  doctor_args=()
  if [[ $WITH_SAMPLE == 1 && -n "$ADMIN_PASSWORD" ]]; then doctor_args=(--smoke "$ADMIN_USER"); fi
  if ! ADMIN_PASS="$ADMIN_PASSWORD" "$PREFIX/scripts/doctor.sh" "${doctor_args[@]}" 2>&1 | tee -a "$LOG" | sed 's/^/  /'; then
    die "The health check reported problems (see above)." "Fix them, then run: sudo $PREFIX/scripts/doctor.sh"
  fi
  [[ ${PIPESTATUS[0]} == 0 ]] || die "The health check reported problems (see above)." "Fix them, then run: sudo $PREFIX/scripts/doctor.sh"
fi

# =====================================================================================
host_url="http://localhost/data-catalog/"; [[ $LISTEN != 127.0.0.1 ]] && host_url="http://$(hostname -I 2>/dev/null | awk '{print $1}')/data-catalog/"
printf '\n%s%s✓ Data Catalog Portal %s is %s.%s\n\n' "$B" "$G" "$APP_VERSION" "$([[ $UPGRADE == 1 ]] && echo upgraded || echo installed)" "$N"
printf '  Open:      %s%s%s\n' "$B" "$host_url" "$N"
if [[ -n "$ADMIN_PASSWORD" ]]; then
  printf '  Sign in:   %s / %s\n' "$ADMIN_USER" "$ADMIN_PASSWORD"
  printf '             (also saved in %s; change it after signing in)\n' "$CRED_FILE"
fi
printf '  Data:      %s (%s)\n' "$DATA_ROOT" "$([[ $REQUIRE_MOUNT == true ]] && echo "HDD ${DATA_SRC}" || echo "system disk, --no-hdd")"
printf '  Put files to import under %s/incoming\n' "$DATA_ROOT"
printf '  Check:     sudo %s/scripts/doctor.sh\n' "$PREFIX"
printf '  Logs:      journalctl -u "data-catalog-worker@*" -u xampp-apache -f\n'
printf '  Upgrade:   re-run the new installer · Remove: sudo %s/install.sh --uninstall\n\n' "$PREFIX"
