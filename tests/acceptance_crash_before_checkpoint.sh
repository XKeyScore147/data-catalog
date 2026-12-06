#!/usr/bin/env bash
# Idempotency: the worker dies after a chunk's rows reached ClickHouse but before the chunk was checkpointed
# in PostgreSQL. On restart the chunk is re-read and re-inserted with the same deduplication token, so the
# published table must still hold every source row exactly once.
#   tests/acceptance_crash_before_checkpoint.sh [folder] [database name] [chunk_no]
set -euo pipefail
cd "$(dirname "$0")/.."
FOLDER=${1:-/data/incoming/sample/big}
NAME=${2:-Events Idempotency}
CHUNK=${3:-5}
WID=dev-worker-1
set -a; . ./.env; set +a
export PGPASSWORD=$PG_PASSWORD
psqlq() { psql -h "$PG_HOST" -p "${PG_PORT:-5432}" -U "$PG_USER" -d "$PG_DATABASE" -Atc "$1"; }
chq() { curl -s -u "$CH_USER:$CH_PASSWORD" "$CH_URL/" --data-binary "$1"; }
SHOTS=${SHOTS:-/tmp}
rm -f /tmp/.catalog-test-crash-CATALOG_TEST_CRASH_BEFORE_CHECKPOINT
LAST=$(psqlq "SELECT coalesce(max(id),0) FROM jobs")

scripts/dev_worker.sh stop "$WID" >/dev/null
CATALOG_TEST_CRASH_BEFORE_CHECKPOINT=$CHUNK scripts/dev_worker.sh start "$WID" >/dev/null
echo "== worker armed to crash before checkpointing chunk $CHUNK"
SHOT_PREFIX=idem- SHOTS=$SHOTS NODE_PATH=$(npm root -g) node tests/e2e/import_split_csv.js "$FOLDER" "$NAME" > "$SHOTS/idem-import.log" 2>&1 &
WIZ=$!
for _ in $(seq 1 240); do scripts/dev_worker.sh status "$WID" | grep -q 'not running' && break; sleep 0.25; done
JOB=$(psqlq "SELECT id FROM jobs WHERE type='import' AND id > $LAST ORDER BY id LIMIT 1")
echo "== worker exited by itself; job #$JOB has $(psqlq "SELECT count(*) FROM import_chunks WHERE job_id=$JOB") checkpointed chunk(s)"
TV=$(psqlq "SELECT ch_table FROM table_versions tv JOIN import_versions v ON v.id=tv.version_id WHERE v.job_id=$JOB LIMIT 1" 2>/dev/null || true)
[ -n "$TV" ] && echo "   rows already in ClickHouse staging table $TV: $(chq "SELECT count() FROM ${CH_DATABASE:-catalog}.$TV")"
scripts/dev_worker.sh start "$WID" >/dev/null
for _ in $(seq 1 600); do S=$(psqlq "SELECT status FROM jobs WHERE id=$JOB"); [ "$S" = succeeded ] || [ "$S" = failed ] && break; sleep 0.5; done
wait $WIZ || true
echo "== job #$JOB: $S (attempts $(psqlq "SELECT attempts FROM jobs WHERE id=$JOB"))"
psqlq "SELECT '   log: '||message FROM job_logs WHERE job_id=$JOB AND message ILIKE '%resum%' ORDER BY id"
DB=$(psqlq "SELECT database_id FROM jobs WHERE id=$JOB")
CHT=$(psqlq "SELECT tv.ch_table FROM catalog_databases d JOIN table_versions tv ON tv.version_id=d.active_version_id WHERE d.id='$DB' LIMIT 1")
SRC=$(($(cat "$FOLDER"/*.csv | wc -l) - $(ls "$FOLDER"/*.csv | wc -l)))
echo "   published $CHT: count/unique _rid = $(chq "SELECT count(), uniqExact(_rid) FROM ${CH_DATABASE:-catalog}.$CHT FORMAT TSV" | tr '\t' '/'), source rows = $SRC"
echo "   lookup entries for this version: $(chq "SELECT count(), uniqExact(id_type, norm_value, record_id, field) FROM ${CH_DATABASE:-catalog}.lookup_index WHERE database_id='$DB' FORMAT TSV" | tr '\t' '/') (count/unique)"
