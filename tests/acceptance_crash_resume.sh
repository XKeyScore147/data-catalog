#!/usr/bin/env bash
# Acceptance: while a large import runs, interactive UI/API calls stay fast; the import worker is killed
# (SIGKILL, no graceful shutdown) mid-import and restarted; the import resumes from its checkpoint and
# the published table has no duplicate or missing rows.
#   tests/acceptance_crash_resume.sh [folder] [database name] [worker_id]
# Dev setup uses scripts/dev_worker.sh; under systemd use: systemctl kill -s KILL data-catalog-worker@1
set -euo pipefail
cd "$(dirname "$0")/.."
FOLDER=${1:-/data/incoming/sample/big}
NAME=${2:-Events Big}
WID=${3:-dev-worker-1}
BASE=${BASE_URL:-http://localhost/data-catalog}
set -a; . ./.env; set +a
export PGPASSWORD=$PG_PASSWORD
psqlq() { psql -h "$PG_HOST" -p "${PG_PORT:-5432}" -U "$PG_USER" -d "$PG_DATABASE" -Atc "$1"; }
chq() { curl -s -u "$CH_USER:$CH_PASSWORD" "$CH_URL/" --data-binary "$1"; }
SHOTS=${SHOTS:-/tmp}
LAST=$(psqlq "SELECT coalesce(max(id),0) FROM jobs")

echo "== starting wizard import of $FOLDER as '$NAME'"
SHOT_PREFIX=big- SHOTS=$SHOTS NODE_PATH=$(npm root -g) node tests/e2e/import_split_csv.js "$FOLDER" "$NAME" > "$SHOTS/big-import.log" 2>&1 &
WIZ=$!

JOB=""
for _ in $(seq 1 120); do
  JOB=$(psqlq "SELECT id FROM jobs WHERE type='import' AND id > $LAST ORDER BY id LIMIT 1")
  [ -n "$JOB" ] && [ "$(psqlq "SELECT count(*) FROM import_chunks WHERE job_id=$JOB")" -ge 2 ] && break
  sleep 0.25
done
[ -n "$JOB" ] || { echo "import job did not start"; cat "$SHOTS/big-import.log"; exit 1; }
echo "== import job #$JOB running: $(psqlq "SELECT count(*) FROM import_chunks WHERE job_id=$JOB") chunk(s) committed"

echo "== interactive calls during the import (session cookie)"
JAR=$(mktemp); trap 'rm -f "$JAR"' EXIT
CSRF=$(curl -sf -c "$JAR" -H 'Content-Type: application/json' -d "{\"username\":\"${ADMIN_USER:-admin}\",\"password\":\"${ADMIN_PASS:-admin12345}\"}" "$BASE/ui-api/login" | jq -r .csrf)
t() { curl -s -o /dev/null -w "%{http_code} %{time_total}" -b "$JAR" -H "X-CSRF-Token: $CSRF" -H 'Content-Type: application/json' "$@"; }
printf "  %-48s %s\n" "dashboard widget (bar, city, Chennai filter)" "$(t -d '{"widget":{"type":"bar","table_id":1,"group_by":"city","measure":{"agg":"count"}},"filters":[{"col":"city","op":"eq","value":"Chennai"}],"refresh":true}' "$BASE/ui-api/databases/db_retail_split/widget")"
printf "  %-48s %s\n" "records page 40 (sorted by name)" "$(t -d '{"page":40,"per_page":50,"sort":{"col":"name","dir":"asc"}}' "$BASE/ui-api/databases/db_retail_split/tables/1/records")"
printf "  %-48s %s\n" "search mobile scope=all" "$(t -d '{"type":"mobile","value":"+919876543210","scope":"all","limit":25}' "$BASE/ui-api/search")"
printf "  %-48s %s\n" "search email scope=database" "$(t -d '{"type":"email","value":"orders@example.com","scope":"database","database_id":"db_sales_history","limit":25}' "$BASE/ui-api/search")"
printf "  %-48s %s\n" "queue CSV export (filtered)" "$(t -d '{"table_id":1,"format":"csv","scope":"filtered","filters":[{"col":"city","op":"eq","value":"Delhi"}]}' "$BASE/ui-api/databases/db_retail_split/exports")"

BEFORE=$(psqlq "SELECT count(*) FROM import_chunks WHERE job_id=$JOB")
echo "== SIGKILL worker $WID after $BEFORE committed chunk(s)"
scripts/dev_worker.sh kill "$WID" >/dev/null
sleep 1
echo "   job status after kill: $(psqlq "SELECT status||' attempts='||attempts||' lease_until='||coalesce(lease_expires_at::text,'-') FROM jobs WHERE id=$JOB")"
echo "== restarting worker (lease must expire before another worker may claim; own leases are reclaimed at startup)"
scripts/dev_worker.sh start "$WID" >/dev/null
T0=$(date +%s.%N)
for _ in $(seq 1 600); do
  S=$(psqlq "SELECT status FROM jobs WHERE id=$JOB")
  [ "$S" = succeeded ] || [ "$S" = failed ] && break
  sleep 0.5
done
echo "   job #$JOB: $S, attempts=$(psqlq "SELECT attempts FROM jobs WHERE id=$JOB"), resumed run took $(echo "$(date +%s.%N) - $T0" | bc | cut -c1-5)s"
psqlq "SELECT '   log: '||message FROM job_logs WHERE job_id=$JOB AND (message ILIKE '%resum%' OR message ILIKE '%checkpoint%' OR message ILIKE '%interrupt%' OR message ILIKE '%lease%') ORDER BY id" || true
wait $WIZ || true
sed 's/^/   wizard: /' "$SHOTS/big-import.log" | grep -v 'status of 401' || true

echo "== verifying published data"
DB=$(psqlq "SELECT database_id FROM jobs WHERE id=$JOB")
psql -h "$PG_HOST" -p "${PG_PORT:-5432}" -U "$PG_USER" -d "$PG_DATABASE" -At -F $'\t' -c "SELECT t.name, tv.ch_table, tv.row_count FROM catalog_databases d JOIN table_versions tv ON tv.version_id=d.active_version_id JOIN catalog_tables t ON t.id=tv.table_id WHERE d.id='$DB'" | while IFS=$'\t' read -r name ch rows; do
  CNT=$(chq "SELECT count(), uniqExact(_rid), count() - uniqExact(_rid) FROM ${CH_DATABASE:-catalog}.$ch FORMAT TSV")
  SRC=$(($(wc -l < "$FOLDER/$(ls "$FOLDER" | head -1)") - 1))
  REJ=$(psqlq "SELECT coalesce(sum(rejected),0) FROM import_chunks WHERE job_id=$JOB")
  echo "   $name ($ch): catalog rows=$rows; ClickHouse count/unique/_rid duplicates = $(tr '\t' '/' <<<"$CNT"); source data rows=$SRC, rejected=$REJ"
done
echo "   chunk checkpoints: $(psqlq "SELECT count(*)||' chunks, '||count(DISTINCT (file_id, chunk_no))||' distinct' FROM import_chunks WHERE job_id=$JOB")"
