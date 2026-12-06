#!/usr/bin/env bash
# Phase 5: import from a live database connection (MySQL/MariaDB or PostgreSQL) through the same UI API calls
# the wizard makes: save connection (password encrypted) → test → discover → preview → start → wait → search.
#   tests/acceptance_db_connector.sh <type> <host> <port> <user> <password> <database> <table> <db name> [mobile col] [email col]
set -euo pipefail
cd "$(dirname "$0")/.."
TYPE=$1 HOST=$2 PORT=$3 DBU=$4 DBP=$5 DBN=$6 TABLE=$7 NAME=$8 MCOL=${9:-phone} ECOL=${10:-email}
BASE=${BASE_URL:-http://localhost/data-catalog}
JAR=$(mktemp); trap 'rm -f "$JAR"' EXIT
CSRF=$(curl -sf -c "$JAR" -H 'Content-Type: application/json' -d "{\"username\":\"${ADMIN_USER:-admin}\",\"password\":\"${ADMIN_PASS:-admin12345}\"}" "$BASE/ui-api/login" | jq -r .csrf)
ui() { curl -s -b "$JAR" -H "X-CSRF-Token: $CSRF" -H 'Content-Type: application/json' "$@"; }

# CID=<id> reuses an existing connection (e.g. one registered by a dump restore into a staging instance)
if [ -n "${CID:-}" ]; then CID_GIVEN=1; echo "using existing connection #$CID"; else
C=$(ui -d "$(jq -nc --arg t "$TYPE" --arg n "$NAME source" --arg h "$HOST" --arg p "$PORT" --arg u "$DBU" --arg pw "$DBP" --arg d "$DBN" \
  '{type:$t,name:$n,host:$h,port:$p,user:$u,password:$pw,database:$d}')" "$BASE/ui-api/connections")
CID=$(jq -r '.id // .connection.id' <<<"$C"); echo "connection #$CID saved"; fi
echo "test:     $(ui -X POST "$BASE/ui-api/connections/$CID/test" | jq -c .)"
[ -z "${CID_GIVEN:-}" ] && echo "password not returned by the API: $(ui "$BASE/ui-api/connections" | grep -qF -- "$DBP" && echo NO || echo yes)"
D=$(ui -d "{\"connection_id\":$CID}" "$BASE/ui-api/imports/discover")
echo "discover: $(jq -c '[.sources[].ref]' <<<"$D" | head -c 300)"
REF=$(jq -r --arg t "$TABLE" '[.sources[] | select(.ref | test($t + "$"))][0].ref' <<<"$D")
P=$(ui -d "$(jq -nc --argjson c "$CID" --arg r "$REF" '{connection_id:$c, ref:$r}')" "$BASE/ui-api/imports/preview")
echo "preview:  $(jq -c '[.columns[] | "\(.source):\(.type)\(if .search then "("+.search+")" else "" end)"]' <<<"$P")"
COLS=$(jq -c '[.columns[] | {source: .source, name: .source, col: (.source | ascii_downcase | gsub("[^a-z0-9_]"; "_")), type: .type, format: .format}]' <<<"$P")
PAY=$(jq -nc --arg n "$NAME" --argjson cid "$CID" --arg r "$REF" --arg t "$TABLE" --argjson cols "$COLS" --arg m "$MCOL" --arg e "$ECOL" \
  '{target:{mode:"create", name:$n, tags:["connector"]}, connection_id:$cid, auto_publish:true,
    tables:[{name:($t|ascii_upcase[0:1] + $t[1:]), kind:"db", format:{}, source_ref:$r, columns:$cols, inputs:[{ref:$r}],
             search:[{col:$m,id_type:"mobile"},{col:$e,id_type:"email"}]}]}')
S=$(ui -d "$PAY" "$BASE/ui-api/imports/start"); JOB=$(jq -r .job_id <<<"$S"); echo "start:    $S"
T0=$(date +%s.%N)
for _ in $(seq 1 600); do J=$(ui "$BASE/ui-api/jobs/$JOB"); st=$(jq -r .job.status <<<"$J"); [ "$st" = succeeded ] || [ "$st" = failed ] && break; sleep 0.5; done
echo "job #$JOB $st in $(echo "$(date +%s.%N) - $T0" | bc | cut -c1-5)s: $(jq -c '.job | {error, rows: .progress.rows, rejected: .progress.rejected}' <<<"$J")"
DBID=$(jq -r .job.database_id <<<"$J")
echo "catalog:  $(ui "$BASE/ui-api/databases/$DBID" | jq -c '[.tables[] | {name,row_count}]')"
