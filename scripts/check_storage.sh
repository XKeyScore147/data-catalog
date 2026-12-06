#!/usr/bin/env bash
# Verifies the HDD is mounted at DATA_ROOT and has enough free space before storage
# services (PostgreSQL, ClickHouse) or data workers start. Used as systemd ExecStartPre.
#
#   scripts/check_storage.sh [--create-dirs] [--no-space-check]
#
# Exit codes: 0 ok, 2 not mounted / wrong device, 3 insufficient space, 4 directory problem.
set -euo pipefail

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENV_FILE="${ENV_FILE:-$APP_DIR/.env}"
if [[ -f "$ENV_FILE" ]]; then
  # shellcheck disable=SC1090
  set -a; source <(grep -E '^[A-Z_][A-Z0-9_]*=' "$ENV_FILE"); set +a
fi

DATA_ROOT="${DATA_ROOT:-/data}"
DATA_DEVICE="${DATA_DEVICE:-}"
DATA_REQUIRE_MOUNT="${DATA_REQUIRE_MOUNT:-true}"
DATA_MIN_FREE_GB="${DATA_MIN_FREE_GB:-50}"
CREATE=0; SPACE=1
for a in "$@"; do
  case "$a" in
    --create-dirs) CREATE=1 ;;
    --no-space-check) SPACE=0 ;;
  esac
done

fail() { echo "STORAGE CHECK FAILED: $1" >&2; echo "  Fix: $2" >&2; exit "$3"; }

if [[ "$DATA_REQUIRE_MOUNT" == "true" ]]; then
  if ! mountpoint -q "$DATA_ROOT"; then
    fail "$DATA_ROOT is not a mount point, so data would be written to the system SSD." \
         "Mount the HDD (e.g. 'sudo mount /data' after adding it to /etc/fstab), then retry." 2
  fi
  if [[ -n "$DATA_DEVICE" ]]; then
    want="$DATA_DEVICE"
    case "$want" in
      UUID=*|LABEL=*) want="$(blkid -t "$want" -o device 2>/dev/null | head -1 || true)" ;;
    esac
    have="$(findmnt -n -o SOURCE --target "$DATA_ROOT" || true)"
    if [[ -z "$want" || "$(readlink -f "$have")" != "$(readlink -f "$want")" ]]; then
      fail "$DATA_ROOT is mounted from '$have' but DATA_DEVICE is '$DATA_DEVICE'." \
           "Mount the configured HDD at $DATA_ROOT or correct DATA_DEVICE in $ENV_FILE." 2
    fi
  fi
fi

for d in "${DATA_INCOMING:-$DATA_ROOT/incoming}" "${DATA_STAGING:-$DATA_ROOT/staging}" \
         "${DATA_EXPORTS:-$DATA_ROOT/exports}" "${DATA_CLICKHOUSE:-$DATA_ROOT/clickhouse}" \
         "${DATA_POSTGRES:-$DATA_ROOT/postgres}"; do
  if [[ ! -d "$d" ]]; then
    if [[ $CREATE == 1 ]]; then mkdir -p "$d"; else
      fail "Directory $d does not exist." "Run: sudo $APP_DIR/scripts/check_storage.sh --create-dirs" 4
    fi
  fi
done

if [[ $SPACE == 1 ]]; then
  free_kb="$(df -Pk "$DATA_ROOT" | awk 'NR==2 {print $4}')"
  free_gb=$(( free_kb / 1024 / 1024 ))
  if (( free_gb < DATA_MIN_FREE_GB )); then
    fail "Only ${free_gb} GiB free on $DATA_ROOT (minimum ${DATA_MIN_FREE_GB} GiB)." \
         "Delete old exports/staging data or lower DATA_MIN_FREE_GB in $ENV_FILE." 3
  fi
fi
echo "storage ok: $DATA_ROOT"
