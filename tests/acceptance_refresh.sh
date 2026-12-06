#!/usr/bin/env bash
# Acceptance: refreshing a database stages a new version; until it is published, the UI API and the REST API
# keep serving the prior version. Publishing switches data and search index together; rollback restores v-1.
#   tests/acceptance_refresh.sh
# Uses the same /ui-api/imports/start payload the wizard sends (auto_publish=false to hold the staged version).
set -euo pipefail
cd "$(dirname "$0")/.."
BASE=${BASE_URL:-http://localhost/data-catalog}
DB=db_sales_history
SRC=/data/incoming/sample/sales_history
NEW=/data/incoming/sample/sales_history_refresh
JAR=$(mktemp); trap 'rm -f "$JAR"' EXIT
CSRF=$(curl -sf -c "$JAR" -H 'Content-Type: application/json' -d "{\"username\":\"${ADMIN_USER:-admin}\",\"password\":\"${ADMIN_PASS:-admin12345}\"}" "$BASE/ui-api/login" | jq -r .csrf)
ui() { curl -s -b "$JAR" -H "X-CSRF-Token: $CSRF" -H 'Content-Type: application/json' "$@"; }
pass=0; fail=0
waitjob() { local j=$1 s; for _ in $(seq 1 120); do s=$(ui "$BASE/ui-api/jobs/$j" | jq -r .job.status); [ "$s" = succeeded ] || [ "$s" = failed ] && break; sleep 0.25; done; echo "$s"; }
publish() { local j; j=$(ui -X POST "$BASE/ui-api/databases/$DB/versions/$1/publish" | jq -r .job_id); echo "  publish version $1 → job #$j $(waitjob "$j")"; }
check() { if [ "$2" = true ]; then echo "PASS  $1"; pass=$((pass+1)); else echo "FAIL  $1"; fail=$((fail+1)); fi; }

# refreshed source: contact 1 gets a new (random) mobile, 500 contacts added
NEWNUM="+9198$(shuf -i 10000000-99999999 -n 1)"
CUR=$(ui "$BASE/ui-api/databases/$DB/tables/4/records/001-000000002" | jq -r '.record.fields[] | select(.col=="mobile") | .value')
mkdir -p "$NEW"
awk -F';' -v n="$NEWNUM" 'BEGIN{OFS=";"} NR==2{$4=n; $5=""} {print}' "$SRC/contacts.csv" > "$NEW/contacts.csv"
last=$(tail -1 "$SRC/contacts.csv" | cut -d';' -f1)
RUN=$(date +%s)
for i in $(seq 1 500); do echo "$((last+i));Refresh $RUN Person $i;refresh$i@example.org;+9198200$(printf %05d "$i");;Pune"; done >> "$NEW/contacts.csv"
cp "$SRC/invoices.csv" "$NEW/invoices.csv"

KEY=$(ui -d '{"name":"refresh test","databases":["db_sales_history"],"rate_limit_per_minute":1000}' "$BASE/ui-api/api-keys")
APIKEY=$(jq -r .key <<<"$KEY"); KID=$(jq -r .id <<<"$KEY")
api() { curl -s -H "Authorization: Bearer $APIKEY" -H 'Content-Type: application/json' -d "$1" "$BASE/api/v1/search"; }
OLD_Q=$(jq -nc --arg v "$CUR" '{type:"mobile",value:$v,scope:"database",database_id:"db_sales_history",limit:25}')
NEW_Q=$(jq -nc --arg v "$NEWNUM" '{type:"mobile",value:$v,scope:"database",database_id:"db_sales_history",limit:25}')
echo "contact 1 current mobile: masked in API; new number: ${NEWNUM:0:3}********${NEWNUM: -2}"
rid_matches() { jq -r '[.results[] | select(.record_id=="001-000000002") | .matched_fields | sort | join(",")] | join("")'; }

INFO=$(ui "$BASE/ui-api/databases/$DB")
V_OLD=$(jq -r .database.active_version_id <<<"$INFO")
ROWS_OLD=$(jq '[.tables[] | select(.name=="Contacts") | .row_count][0]' <<<"$INFO")
echo "before: active version id $V_OLD, Contacts rows $ROWS_OLD, contact 1 matches old number on: $(api "$OLD_Q" | rid_matches)"

PAYLOAD=$(jq -n --arg db "$DB" --arg c "$NEW/contacts.csv" --arg i "$NEW/invoices.csv" '{
  target: {mode: "refresh", database_id: $db}, auto_publish: false, keep_other: false,
  tables: [
    {name: "Contacts", kind: "csv", format: {delimiter: ";", encoding: "utf-8", has_header: true, quotechar: "\""},
     columns: [{source:"id",name:"id",col:"id",type:"Int64"},{source:"full_name",name:"full_name",col:"full_name",type:"String"},
               {source:"email",name:"email",col:"email",type:"String"},{source:"mobile",name:"mobile",col:"mobile",type:"String"},
               {source:"alt_mobile",name:"alt_mobile",col:"alt_mobile",type:"String"},{source:"city",name:"city",col:"city",type:"String"}],
     inputs: [{path: $c, column_map: {}}],
     search: [{col:"email",id_type:"email"},{col:"mobile",id_type:"mobile"},{col:"alt_mobile",id_type:"mobile"}]},
    {name: "Invoices", kind: "csv", format: {delimiter: ",", encoding: "utf-8", has_header: true, quotechar: "\""},
     columns: [{source:"invoice_no",name:"invoice_no",col:"invoice_no",type:"String"},{source:"contact_id",name:"contact_id",col:"contact_id",type:"Int64"},
               {source:"total",name:"total",col:"total",type:"Float64"},{source:"invoice_date",name:"invoice_date",col:"invoice_date",type:"Date"},
               {source:"billing_email",name:"billing_email",col:"billing_email",type:"String"}],
     inputs: [{path: $i, column_map: {}}],
     search: [{col:"billing_email",id_type:"email"}]}]}')
START=$(ui -d "$PAYLOAD" "$BASE/ui-api/imports/start")
JOB=$(jq -r .job_id <<<"$START")
check "refresh job queued immediately (job #$JOB)" "$([[ $JOB =~ ^[0-9]+$ ]] && echo true || echo false)"
for _ in $(seq 1 240); do S=$(ui "$BASE/ui-api/jobs/$JOB" | jq -r .job.status); [ "$S" = succeeded ] || [ "$S" = failed ] && break; sleep 0.5; done
check "refresh job finished staging ($S)" "$([ "$S" = succeeded ] && echo true || echo false)"
VERS=$(ui "$BASE/ui-api/databases/$DB/versions")
V_NEW=$(jq -r '[.versions[] | select(.status=="ready")][0].id' <<<"$VERS")
echo "staged version: $(jq -c '[.versions[] | {id, version_no, status}]' <<<"$VERS")"

INFO=$(ui "$BASE/ui-api/databases/$DB")
check "staged: active version unchanged ($V_OLD)" "$([ "$(jq -r .database.active_version_id <<<"$INFO")" = "$V_OLD" ] && echo true || echo false)"
check "staged: UI row count still $ROWS_OLD" "$([ "$(jq '[.tables[] | select(.name=="Contacts") | .row_count][0]' <<<"$INFO")" = "$ROWS_OLD" ] && echo true || echo false)"
check "staged: API still finds contact 1 by its OLD number" "$([ -n "$(api "$OLD_Q" | rid_matches)" ] && echo true || echo false)"
check "staged: API does not find the NEW number yet" "$([ "$(api "$NEW_Q" | jq '.results | length')" = 0 ] && echo true || echo false)"
R=$(ui -d '{"page":1,"per_page":5,"filters":[{"col":"city","op":"eq","value":"Pune"},{"col":"full_name","op":"starts","value":"Refresh '"$RUN"'"}]}' "$BASE/ui-api/databases/$DB/tables/4/records")
check "staged: records view shows none of the new rows" "$([ "$(jq .total <<<"$R")" = 0 ] && echo true || echo false)"

publish "$V_NEW"
INFO=$(ui "$BASE/ui-api/databases/$DB")
check "publish: active version switched to $V_NEW" "$([ "$(jq -r .database.active_version_id <<<"$INFO")" = "$V_NEW" ] && echo true || echo false)"
NEWROWS=$(($(wc -l < "$NEW/contacts.csv") - 1))
check "publish: Contacts rows $ROWS_OLD → $NEWROWS" "$([ "$(jq '[.tables[] | select(.name=="Contacts") | .row_count][0]' <<<"$INFO")" = "$NEWROWS" ] && echo true || echo false)"
check "publish: API finds contact 1 by the NEW number" "$([ "$(api "$NEW_Q" | rid_matches)" = mobile ] && echo true || echo false)"
check "publish: contact 1's mobile field no longer matches the OLD number" "$(api "$OLD_Q" | rid_matches | grep -qw mobile && echo false || echo true)"

publish "$V_OLD"
check "rollback: prior version $V_OLD active again and OLD number found" "$([ "$(ui "$BASE/ui-api/databases/$DB" | jq -r .database.active_version_id)" = "$V_OLD" ] && [ -n "$(api "$OLD_Q" | rid_matches)" ] && echo true || echo false)"
publish "$V_NEW"
check "re-publish refreshed version $V_NEW" "$([ "$(ui "$BASE/ui-api/databases/$DB" | jq -r .database.active_version_id)" = "$V_NEW" ] && echo true || echo false)"
ui -X POST "$BASE/ui-api/api-keys/$KID/revoke" >/dev/null

# leave the database as the sample generator made it (other tests rely on contact 1's original numbers)
RESTORE=$(jq --arg c "$SRC/contacts.csv" --arg i "$SRC/invoices.csv" '.auto_publish = true | .tables[0].inputs = [{path:$c, column_map:{}}] | .tables[1].inputs = [{path:$i, column_map:{}}]' <<<"$PAYLOAD")
RJ=$(ui -d "$RESTORE" "$BASE/ui-api/imports/start" | jq -r .job_id)
echo "  restore original sample data → job #$RJ $(waitjob "$RJ")"
echo; echo "$pass passed, $fail failed"; [ "$fail" = 0 ]
