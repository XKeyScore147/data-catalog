#!/usr/bin/env bash
# Health check for an installed Data Catalog Portal. Read-only, except that it queues one harmless
# 'cleanup' job to prove a worker picks up work (and, with --smoke, imports the sample dataset).
#   sudo /opt/data-catalog/scripts/doctor.sh
#   sudo ADMIN_PASS=... /opt/data-catalog/scripts/doctor.sh --smoke admin   # + import & search end to end
# Exit code: 0 all checks passed, 1 at least one failed.
set -uo pipefail
APP_DIR=${APP_DIR:-$(cd "$(dirname "$0")/.." && pwd)}
ENV_FILE=${ENV_FILE:-$APP_DIR/.env}
SMOKE_USER=""
[[ "${1:-}" == --smoke ]] && SMOKE_USER=${2:-admin}

if [[ -t 1 ]]; then G=$'\e[32m'; R=$'\e[31m'; Y=$'\e[33m'; N=$'\e[0m'; else G= R= Y= N=; fi
pass=0; fail=0
ok()  { printf '%s✓%s %s\n' "$G" "$N" "$1"; pass=$((pass + 1)); }
bad() { printf '%s✗%s %s\n' "$R" "$N" "$1"; [[ -n "${2:-}" ]] && printf '    → %s\n' "$2"; fail=$((fail + 1)); }
note() { printf '%s·%s %s\n' "$Y" "$N" "$1"; }
check() { local label=$1 hint=$2; shift 2; if "$@" >/dev/null 2>&1; then ok "$label"; else bad "$label" "$hint"; fi; }

[[ -r "$ENV_FILE" ]] || { bad "configuration $ENV_FILE readable" "Run as root (sudo), or reinstall."; exit 1; }
envv() { grep -E "^$1=" "$ENV_FILE" | tail -1 | cut -d= -f2-; }
PG_HOST=$(envv PG_HOST); PG_PORT=$(envv PG_PORT); PG_DB=$(envv PG_DATABASE); PG_USER=$(envv PG_USER); PG_PASSWORD=$(envv PG_PASSWORD)
CH_URL=$(envv CH_URL); CH_USER=$(envv CH_USER); CH_PASSWORD=$(envv CH_PASSWORD); CH_DB=$(envv CH_DATABASE)
PHP_BIN=$(envv PHP_BIN); PHP_BIN=${PHP_BIN:-/opt/lampp/bin/php}
BASE=${BASE_URL:-$(envv APP_LOCAL_URL)}; BASE=${BASE:-http://127.0.0.1/data-catalog}
DROOT=$(envv DATA_ROOT); DROOT=${DROOT:-/data}
INCOMING=$(envv DATA_INCOMING); INCOMING=${INCOMING:-/data/incoming}
WEB_CONF=/opt/lampp/etc/extra/httpd-data-catalog.conf
[[ -f /www/server/panel/vhost/nginx/data-catalog.conf ]] && WEB_CONF=/www/server/panel/vhost/nginx/data-catalog.conf
psqlq() { PGPASSWORD="$PG_PASSWORD" psql -X -h "${PG_HOST:-127.0.0.1}" -p "${PG_PORT:-5432}" -U "$PG_USER" -d "$PG_DB" -Atq -v ON_ERROR_STOP=1 "$@"; }
chq() { curl -sf -u "$CH_USER:$CH_PASSWORD" "${CH_URL:-http://127.0.0.1:8123}/" --data-binary "$1"; }

echo "Data Catalog health check ($(cat "$APP_DIR/VERSION" 2>/dev/null || echo dev), $(date -Is))"

# --- storage
if out=$("$APP_DIR/scripts/check_storage.sh" 2>&1); then ok "storage: $(df -h --output=avail,size "$DROOT" | tail -1 | awk '{print $1" free of "$2}') on $DROOT"
else bad "storage check" "$(echo "$out" | head -2 | tr '\n' ' ')"; fi

# --- services
web_units=""
for u in xampp-apache.service data-catalog-php-fpm.service; do systemctl cat "$u" >/dev/null 2>&1 && web_units+=" $u"; done
[[ -n "$web_units" ]] || bad "web service installed" "Re-run the installer."
if [[ "$web_units" == *php-fpm* ]]; then pgrep -x nginx >/dev/null && ok "nginx running" || bad "nginx running" "Start Nginx in aaPanel."; fi
for u in $(systemctl list-units --plain --no-legend --all 'postgresql@*-main.service' | awk '{print $1}') clickhouse-server.service $web_units; do
  check "service $u active" "journalctl -u $u -n 50" systemctl is-active -q "$u"
done
workers=$(systemctl list-units --plain --no-legend --all 'data-catalog-worker@*.service' | awk '{print $1}')
[[ -n "$workers" ]] || bad "worker services installed" "Re-run the installer."
for u in $workers; do check "service $u active" "journalctl -u $u -n 50" systemctl is-active -q "$u"; done

# --- databases
if v=$(psqlq -c 'select count(*) from schema_migrations' 2>/dev/null) || v=$(psqlq -c 'select 1' 2>/dev/null); then
  ok "PostgreSQL: $PG_USER@$PG_DB reachable ($(psqlq -c 'show server_version' 2>/dev/null | cut -d' ' -f1), data in $(sudo -n -u postgres psql -XAtc 'show data_directory' 2>/dev/null || echo '?'))"
else bad "PostgreSQL login as $PG_USER" "Check PG_* in $ENV_FILE and: systemctl status 'postgresql@*'"; fi
if [[ "$(chq 'SELECT 1')" == 1 ]]; then
  ok "ClickHouse: $CH_USER reachable ($(chq 'SELECT version()'), database $CH_DB: $(chq "SELECT count() FROM system.tables WHERE database = '$CH_DB'") tables)"
else bad "ClickHouse login as $CH_USER" "Check CH_* in $ENV_FILE and: journalctl -u clickhouse-server"; fi
code=$(curl -s -o /dev/null -w '%{http_code}' 'http://127.0.0.1:8123/' -u default: --data-binary 'SELECT 1')
[[ "$code" != 200 ]] && ok "ClickHouse 'default' user requires a password" || bad "ClickHouse 'default' user has no password" "Re-run the installer (writes users.d/default-user.xml)."

# --- web
code=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/")
[[ "$code" == 200 ]] && ok "portal page $BASE/ → 200" || bad "portal page $BASE/ → $code" "journalctl -u '${web_units# }'; $WEB_CONF"
code=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/ui-api/me")
[[ "$code" == 401 ]] && ok "UI API requires sign-in (401)" || bad "UI API /ui-api/me → $code (expected 401)" "see the web server error log ($WEB_CONF)"
code=$(curl -s -o /dev/null -w '%{http_code}' -H 'Content-Type: application/json' -d '{"type":"email","value":"x@example.org"}' "$BASE/api/v1/search")
[[ "$code" == 401 ]] && ok "REST API requires an API key (401)" || bad "REST API without key → $code (expected 401)" "Authorization header must reach PHP (check $WEB_CONF)"
leak=0  # unknown paths return the portal page (200), so look at the content, not the status
for path in .env ../.env %2e%2e/.env src/Config.php ../src/Config.php; do
  curl -s --path-as-is "$BASE/$path" | grep -E 'PG_PASSWORD=|<\?php' >/dev/null && { leak=1; bad "$path is downloadable over HTTP!" "Only $APP_DIR/public may be served (check $WEB_CONF)."; }
done
(( leak == 0 )) && ok "secrets and source files are not served over HTTP"

# --- worker round trip
if [[ -n "$workers" ]]; then
  jid=$(psqlq -c "INSERT INTO jobs (type, heavy, priority, title, payload) VALUES ('cleanup', false, 5, 'Health check (doctor.sh)', '{}'::jsonb) RETURNING id" 2>/dev/null | head -1)
  st=""
  for _ in $(seq 1 60); do st=$(psqlq -c "select status from jobs where id = ${jid:-0}" 2>/dev/null); [[ "$st" == succeeded || "$st" == failed ]] && break; sleep 1; done
  [[ "$st" == succeeded ]] && ok "a worker ran a test job (#$jid)" || bad "test job #${jid:-?} status: ${st:-not queued}" "journalctl -u 'data-catalog-worker@*' -n 80"
fi

# --- optional end-to-end smoke test: import the sample, then search through the REST API
if [[ -n "$SMOKE_USER" ]]; then
  SRC=$INCOMING/sample/sales_history
  JAR=$(mktemp); trap 'rm -f "$JAR"' EXIT
  login=$(curl -s -c "$JAR" -H 'Content-Type: application/json' \
    -d "$(jq -nc --arg u "$SMOKE_USER" --arg p "${ADMIN_PASS:-}" '{username:$u,password:$p}')" "$BASE/ui-api/login")
  CSRF=$(jq -r '.csrf // empty' <<<"$login")
  if [[ -z "$CSRF" ]]; then bad "sign in as $SMOKE_USER" "Set ADMIN_PASS to that account's password."
  elif [[ ! -f "$SRC/contacts.csv" ]]; then bad "sample files in $SRC" "Run the installer with --with-sample."
  else
    ok "signed in as $SMOKE_USER"
    ui() { curl -s -b "$JAR" -H "X-CSRF-Token: $CSRF" -H 'Content-Type: application/json' "$@"; }
    t0=$(date +%s.%N)
    info=$(ui "$BASE/ui-api/databases/db_sales_history")
    # import when the sample is missing (create) or exists without a published version, e.g. a failed earlier try (refresh)
    mode=create; [[ -n "$(jq -r '.database.status // empty' <<<"$info")" ]] && mode=refresh
    if [[ $mode == create || -z "$(jq -r '.database.active_version_id // empty' <<<"$info")" ]]; then
      payload=$(jq -n --arg c "$SRC/contacts.csv" --arg i "$SRC/invoices.csv" --arg mode "$mode" '{
        target: {mode: $mode, database_id: "db_sales_history", name: "Sample Sales History", description: "Generated sample data (installer smoke test)", tags: ["sample"]},
        auto_publish: true,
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
      start=$(ui -d "$payload" "$BASE/ui-api/imports/start"); job=$(jq -r '.job_id // empty' <<<"$start")
      if [[ -z "$job" ]]; then bad "queue sample import" "$(jq -c . <<<"$start" 2>/dev/null || echo "$start")"
      else
        for _ in $(seq 1 300); do s=$(ui "$BASE/ui-api/jobs/$job" | jq -r .job.status); [[ $s == succeeded || $s == failed ]] && break; sleep 1; done
        pj=""; for _ in $(seq 1 60); do pj=$(ui "$BASE/ui-api/databases/db_sales_history" | jq -r '.database.active_version_id // empty'); [[ -n "$pj" ]] && break; sleep 1; done
        [[ $s == succeeded && -n "$pj" ]] && ok "sample import job #$job $s and published ($(awk -v a="$t0" -v b="$(date +%s.%N)" 'BEGIN {printf "%.1f", b - a}') s)" \
          || bad "sample import job #$job: $s" "Open Jobs in the portal or: journalctl -u 'data-catalog-worker@*'"
      fi
    else
      note "Sample Sales History already imported; searching it"
    fi
    rows=$(ui "$BASE/ui-api/databases/db_sales_history" | jq '[.tables[].row_count] | add // 0')
    expect=$(( $(wc -l <"$SRC/contacts.csv") - 1 + $(wc -l <"$SRC/invoices.csv") - 1 ))
    [[ "$rows" == "$expect" ]] && ok "row counts match the source files ($rows rows)" || bad "row count $rows, source files have $expect" ""
    key=$(ui -d '{"name":"doctor smoke test","databases":["db_sales_history"],"rate_limit_per_minute":100}' "$BASE/ui-api/api-keys")
    apikey=$(jq -r '.key // empty' <<<"$key"); kid=$(jq -r '.id // empty' <<<"$key")
    mobile=$(awk -F';' 'NR==2 {print $4}' "$SRC/contacts.csv")
    res=$(curl -s -H "Authorization: Bearer $apikey" -H 'Content-Type: application/json' \
      -d "$(jq -nc --arg v "$mobile" '{type:"mobile",value:$v,scope:"database",database_id:"db_sales_history",limit:5}')" "$BASE/api/v1/search")
    n=$(jq '.results | length' <<<"$res" 2>/dev/null || echo 0)
    (( n > 0 )) && ok "REST API search by mobile found $n record(s) in $(jq -r '.took_ms // "?"' <<<"$res") ms" || bad "REST API search by mobile found nothing" "$(head -c 300 <<<"$res")"
    [[ -n "$kid" ]] && ui -X POST "$BASE/ui-api/api-keys/$kid/revoke" >/dev/null
  fi
fi

echo
if (( fail == 0 )); then printf '%sAll %d checks passed.%s\n' "$G" "$pass" "$N"; exit 0
else printf '%s%d check(s) failed%s, %d passed.\n' "$R" "$fail" "$N" "$pass"; exit 1; fi
