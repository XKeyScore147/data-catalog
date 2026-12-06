#!/usr/bin/env bash
# Measures interactive latencies through Apache (end-to-end HTTP, server-side cache bypassed with refresh).
# Prints the median of N runs per call.   tests/bench_interactive.sh <database_id> <table_id> [runs]
set -euo pipefail
DB=$1 TID=$2 N=${3:-7}
BASE=${BASE_URL:-http://localhost/data-catalog}
JAR=$(mktemp); trap 'rm -f "$JAR"' EXIT
CSRF=$(curl -sf -c "$JAR" -H 'Content-Type: application/json' -d "{\"username\":\"${ADMIN_USER:-admin}\",\"password\":\"${ADMIN_PASS:-admin12345}\"}" "$BASE/ui-api/login" | jq -r .csrf)
ROWS=$(curl -s -b "$JAR" "$BASE/ui-api/databases/$DB" | jq --argjson t "$TID" '[.tables[] | select(.id==$t) | .row_count][0]')
echo "database $DB table $TID ($ROWS rows), median of $N runs, milliseconds end-to-end"
bench() {
  local label=$1; shift
  local ts=()
  for _ in $(seq 1 "$N"); do ts+=("$(curl -s -o /dev/null -w '%{time_total}' -b "$JAR" -H "X-CSRF-Token: $CSRF" -H 'Content-Type: application/json' "$@")"); done
  printf "  %-58s %6.0f\n" "$label" "$(printf '%s\n' "${ts[@]}" | sort -n | awk '{a[NR]=$1} END{print a[int((NR+1)/2)]*1000}')"
}
W="$BASE/ui-api/databases/$DB/widget"; R="$BASE/ui-api/databases/$DB/tables/$TID/records"
bench "KPI count(*)" -d "{\"widget\":{\"type\":\"kpi\",\"table_id\":$TID,\"measure\":{\"agg\":\"count\"}},\"refresh\":true}" "$W"
bench "bar: count by city" -d "{\"widget\":{\"type\":\"bar\",\"table_id\":$TID,\"group_by\":\"city\",\"measure\":{\"agg\":\"count\"}},\"refresh\":true}" "$W"
bench "bar: sum(amount) by event_type, filter city=Delhi" -d "{\"widget\":{\"type\":\"bar\",\"table_id\":$TID,\"group_by\":\"event_type\",\"measure\":{\"agg\":\"sum\",\"col\":\"amount\"}},\"filters\":[{\"col\":\"city\",\"op\":\"eq\",\"value\":\"Delhi\"}],\"refresh\":true}" "$W"
bench "line: count by day (event_time)" -d "{\"widget\":{\"type\":\"line\",\"table_id\":$TID,\"group_by\":\"event_time\",\"bucket\":\"day\",\"measure\":{\"agg\":\"count\"}},\"refresh\":true}" "$W"
bench "records page 1 (50 rows) + exact total" -d '{"page":1,"per_page":50}' "$R"
bench "records page 1000, sorted by amount desc" -d '{"page":1000,"per_page":50,"sort":{"col":"amount","dir":"desc"}}' "$R"
bench "records filter contains user_email '99999'" -d '{"page":1,"per_page":50,"filters":[{"col":"user_email","op":"contains","value":"99999"}]}' "$R"
bench "global search mobile, scope all" -d '{"type":"mobile","value":"+919800500000","scope":"all","limit":25}' "$BASE/ui-api/search"
bench "global search email, scope database" -d "{\"type\":\"email\",\"value\":\"user123456@example.com\",\"scope\":\"database\",\"database_id\":\"$DB\",\"limit\":25}" "$BASE/ui-api/search"
