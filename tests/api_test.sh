#!/usr/bin/env bash
# Phase 4 API acceptance: keys, both search scopes, permissions, empty results, revocation, rate limits, log hygiene.
#   ADMIN_USER=admin ADMIN_PASS=... tests/api_test.sh [base_url]
# Needs: curl, jq, and the sample "Retail Split" + "Sales History" databases imported.
set -euo pipefail
BASE=${1:-http://localhost/data-catalog}
U=${ADMIN_USER:-admin}; P=${ADMIN_PASS:-admin12345}
JAR=$(mktemp); trap 'rm -f "$JAR"' EXIT
pass=0; fail=0
ok()   { echo "PASS  $*"; pass=$((pass+1)); }
bad()  { echo "FAIL  $*"; fail=$((fail+1)); }
check() { local name=$1 cond=$2; if [ "$cond" = true ]; then ok "$name"; else bad "$name"; fi; }

# --- admin session (UI API) to create keys
CSRF=$(curl -sf -c "$JAR" -H 'Content-Type: application/json' -d "{\"username\":\"$U\",\"password\":\"$P\"}" "$BASE/ui-api/login" | jq -r .csrf)
ui() { curl -s -b "$JAR" -H "X-CSRF-Token: $CSRF" -H 'Content-Type: application/json' "$@"; }

ALL=$(ui -d '{"name":"test all","all_databases":true,"rate_limit_per_minute":1000}' "$BASE/ui-api/api-keys")
KEY_ALL=$(jq -r .key <<<"$ALL"); ID_ALL=$(jq -r .id <<<"$ALL")
ONE=$(ui -d '{"name":"test sales only","databases":["db_sales_history"],"rate_limit_per_minute":5}' "$BASE/ui-api/api-keys")
KEY_ONE=$(jq -r .key <<<"$ONE"); ID_ONE=$(jq -r .id <<<"$ONE")
check "keys created and shown once (dck_ prefix)" "$([[ $KEY_ALL == dck_* && $KEY_ONE == dck_* ]] && echo true || echo false)"
check "key list never returns the secret" "$(ui "$BASE/ui-api/api-keys" | grep -q "${KEY_ALL#*_*_}" && echo false || echo true)"

api() { local key=$1; shift; curl -s -w '\n%{http_code} %{time_total}' -H "Authorization: Bearer $key" -H 'Content-Type: application/json' "$@"; }
body() { sed '$d' <<<"$1"; }
code() { tail -1 <<<"$1" | cut -d' ' -f1; }
ms()   { tail -1 <<<"$1" | awk '{printf "%.0f", $2*1000}'; }

# --- GET /api/v1/databases
R=$(api "$KEY_ALL" "$BASE/api/v1/databases")
check "GET /databases (all-db key) lists both sample databases [$(ms "$R") ms]" "$(body "$R" | jq '[.databases[].database_id] | (index("db_sales_history") != null) and (index("db_retail_split") != null)')"
R=$(api "$KEY_ONE" "$BASE/api/v1/databases")
check "GET /databases (scoped key) lists only db_sales_history" "$(body "$R" | jq '[.databases[].database_id] == ["db_sales_history"]')"

# --- mobile, scope all: the same number written 3 ways in contacts + local format → one result per record
R=$(api "$KEY_ALL" -d '{"type":"mobile","value":"+919876543210","scope":"all","limit":25}' "$BASE/api/v1/search")
echo "      mobile/all → $(body "$R" | jq -c '[.results[] | {database_id, table, record_id, matched_fields, value, stored_values}]')"
check "mobile scope=all finds records [$(ms "$R") ms]" "$(body "$R" | jq '.results | length > 0')"
check "one result per record (no duplicate record ids)" "$(body "$R" | jq '[.results[] | "\(.database_id)/\(.table)/\(.record_id)"] | length == (unique | length)')"
# file imports use <file seq>-<line> record ids: contact id 1 is line 2 of contacts.csv
check "contact id 1 matched both mobile and alt_mobile in one result" "$(body "$R" | jq '[.results[] | select(.table=="Contacts" and .record_id=="001-000000002") | .matched_fields | sort] == [["alt_mobile","mobile"]]')"
check "full matched value returned (no masking)" "$(body "$R" | jq '.results[0].value == "+919876543210"')"
check "result fields match contract" "$(body "$R" | jq '.results[0] | has("database_id") and has("database_name") and has("table") and has("record_id") and has("matched_fields") and has("value") and has("stored_values")')"
R2=$(api "$KEY_ALL" -d '{"type":"mobile","value":"098765 43210","scope":"all","limit":25}' "$BASE/api/v1/search")
check "local-format query normalizes to the same results" "$( [ "$(body "$R" | jq -c '.results')" = "$(body "$R2" | jq -c '.results')" ] && echo true || echo false)"

# --- email, scope database (case-insensitive)
R=$(api "$KEY_ALL" -d '{"type":"email","value":"orders@example.com","scope":"database","database_id":"db_sales_history","limit":25}' "$BASE/api/v1/search")
echo "      email/database → $(body "$R" | jq -c '[.results[] | {table, record_id, matched_fields, value, stored_values}]')"
check "email scope=database finds Orders@Example.com and orders@example.com [$(ms "$R") ms]" "$(body "$R" | jq '[.results[].record_id] | (index("001-000000002") != null) and (index("001-000000003") != null)')"
check "scope=database returns only that database" "$(body "$R" | jq '[.results[].database_id] | unique == ["db_sales_history"]')"

# --- pagination with cursor
R=$(api "$KEY_ALL" -d '{"type":"email","value":"orders@example.com","scope":"all","limit":1}' "$BASE/api/v1/search")
CUR=$(body "$R" | jq -r .next_cursor)
R2=$(api "$KEY_ALL" -d "{\"type\":\"email\",\"value\":\"orders@example.com\",\"scope\":\"all\",\"limit\":1,\"cursor\":\"$CUR\"}" "$BASE/api/v1/search")
check "next_cursor pages to a different record" "$( [ "$CUR" != null ] && [ "$(body "$R" | jq -c '.results[0]')" != "$(body "$R2" | jq -c '.results[0]')" ] && echo true || echo false)"

# --- no match → empty array, 200
R=$(api "$KEY_ALL" -d '{"type":"email","value":"nobody-at-all@example.org","scope":"all","limit":25}' "$BASE/api/v1/search")
check "no match → 200 with empty results" "$( [ "$(code "$R")" = 200 ] && [ "$(body "$R" | jq -c .results)" = "[]" ] && echo true || echo false)"

# --- validation errors
R=$(api "$KEY_ALL" -d '{"type":"email","value":"orders@example.com","scope":"database","limit":25}' "$BASE/api/v1/search")
check "scope=database without database_id → 422" "$( [ "$(code "$R")" = 422 ] && echo true || echo false)"
R=$(api "$KEY_ALL" -d '{"type":"fax","value":"1","scope":"all"}' "$BASE/api/v1/search")
check "unknown type → 422" "$( [ "$(code "$R")" = 422 ] && echo true || echo false)"

# --- permissions
R=$(api "$KEY_ONE" -d '{"type":"email","value":"orders@example.com","scope":"database","database_id":"db_retail_split","limit":25}' "$BASE/api/v1/search")
check "scoped key on ungranted database → 404 (existence not revealed)" "$( [ "$(code "$R")" = 404 ] && echo true || echo false)"
R=$(api "$KEY_ONE" -d '{"type":"mobile","value":"+919876543210","scope":"all","limit":25}' "$BASE/api/v1/search")
check "scoped key scope=all only returns granted databases" "$(body "$R" | jq '[.results[].database_id] | unique | . == [] or . == ["db_sales_history"]')"
R=$(api "dck_deadbeef_notarealkeynotarealkeynotarealkey1234" "$BASE/api/v1/databases")
check "invalid key → 401" "$( [ "$(code "$R")" = 401 ] && echo true || echo false)"
R=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/api/v1/databases")
check "missing key → 401" "$( [ "$R" = 401 ] && echo true || echo false)"

# --- rate limit (scoped key: 5/min; it already made 3 requests)
codes=""; for i in 1 2 3 4; do codes+="$(code "$(api "$KEY_ONE" "$BASE/api/v1/databases")") "; done
check "rate limit returns 429 after 5 requests/min ($codes)" "$(grep -q 429 <<<"$codes" && echo true || echo false)"

# --- revocation
ui -X POST "$BASE/ui-api/api-keys/$ID_ALL/revoke" >/dev/null
R=$(api "$KEY_ALL" "$BASE/api/v1/databases")
check "revoked key → 401" "$( [ "$(code "$R")" = 401 ] && echo true || echo false)"
ui -X POST "$BASE/ui-api/api-keys/$ID_ONE/revoke" >/dev/null

# --- no raw search values in logs
LOGS=$(ui "$BASE/ui-api/api-logs")
check "API request log has entries" "$(jq '(.logs // .rows // []) | length > 0' <<<"$LOGS")"
check "API request log holds no raw search values" "$(grep -Eq '9876543210|orders@example|nobody-at-all' <<<"$LOGS" && echo false || echo true)"
if [ -r /opt/lampp/logs/access_log ] || [ -r /var/log/apache2/access.log ]; then
  L=$(cat /opt/lampp/logs/access_log /var/log/apache2/access.log 2>/dev/null | tail -200 || true)
  check "Apache access log holds no raw search values" "$(grep -Eq '9876543210|orders@example' <<<"$L" && echo false || echo true)"
fi

echo; echo "$pass passed, $fail failed"
[ "$fail" = 0 ]
