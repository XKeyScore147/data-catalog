# Local Database Catalog, Analytics & Search Portal

A single-machine portal served at **http://localhost/data-catalog/** under XAMPP on Ubuntu:

- **Catalog**: CSV/TSV (incl. 50+ split files grouped into one table), JSON/JSONL, Parquet, multipart archives,
  MySQL/MariaDB, PostgreSQL, MongoDB and SQL Server sources, and SQL/Mongo dumps restored into isolated staging instances.
- **Analytics**: per-database dashboards (KPI/bar/line/table widgets, drag/resize, filters, drill-down, saved relationships),
  data quality profiles, server-side record browsing with saved views, exports (CSV/XLSX/Parquet/PDF).
- **Search**: one shared mobile/email lookup index used by Global Search and `POST /api/v1/search`, with API keys,
  per-database permissions, rate limits and no raw search values in logs.

| Layer | Technology | Holds |
|---|---|---|
| Web UI + REST API | PHP 8.2+ (XAMPP Apache), vanilla JS single-page app | nothing heavy runs in Apache |
| Metadata + job queue | PostgreSQL 16 (data dir on `/data/postgres`) | users, catalog, versions, jobs, checkpoints, dashboards, API keys |
| Records + lookup index | ClickHouse (data on `/data/clickhouse`) | one MergeTree table per table version, `catalog.lookup_index` |
| Background work | Python 3.11+ workers under systemd | imports, extraction, restores, indexing, analytics, exports, cleanup |

`docs/timings.md` has the measured timings. It keeps them separate from the unverified 500 GB / 5 TB targets.

---

## 0a. Install on an existing aaPanel server

`install-aapanel.sh` is for a server that already runs aaPanel's Nginx and PHP, PostgreSQL and ClickHouse,
and has its data disk at `/data`. It only adds the portal's own pieces:

| Piece | Where |
|---|---|
| Code | `/www/wwwroot/data-catalog` |
| Settings and private `php.ini` | `/etc/data-catalog` |
| Data (incoming, staging, exports) | `/data/apps/data-catalog` |
| PHP | `data-catalog-php-fpm.service`, using aaPanel PHP with the `pdo_pgsql` extension loaded only for this pool |
| Web | one Nginx vhost on port 8088 that answers only the LAN, Tailscale and localhost, plus matching UFW rules |
| Databases | its own PostgreSQL database and role, and its own ClickHouse user, limited to its own database |
| Workers | `data-catalog-worker@N.service` |

aaPanel's `php.ini` and php-fpm, other vhosts, `postgresql.conf`/`pg_hba.conf`, the ClickHouse configs, MySQL and
cloudflared are not modified. The portal is not reachable through a Cloudflare tunnel that targets port 80.

```bash
sudo ./install-aapanel.sh --with-sample
```

Options:

| Option | Meaning |
|---|---|
| `--php 83` | aaPanel PHP version |
| `--port 8088` | Port of the portal's vhost |
| `--allow CIDR,…` | Networks allowed to open the portal (default: the LAN subnet, plus Tailscale) |
| `--workers N` | Number of worker services |
| `--uninstall [--purge]` | Remove the portal; `--purge` also drops its databases and files |

Re-running the script upgrades the installation. It was tested on an Ubuntu 26.04 stand-in with aaPanel-built
PHP 8.3.37 (without pdo_pgsql and with `proc_open` disabled), Nginx with aaPanel vhosts, PostgreSQL 18 and
ClickHouse 26.8. The tests covered:

- install, re-run, restart, and purge followed by reinstall
- sample import, API search, all four export formats, and MySQL 8 and PostgreSQL dump restores
- before/after checksums of the other apps' configs and data

## 0. One-command install on a fresh server

On a fresh Ubuntu 22.04/24.04 x86_64 server with the data HDD attached:

```bash
sudo bash data-catalog-installer-0.1.0.run --data-device /dev/sdb1 --with-sample
```

The installer is one self-extracting file. Build it from this repository with `scripts/build_installer.sh`; it is
written to `dist/`. In about 5 minutes it:

1. Checks the machine: Ubuntu version, x86_64, systemd, RAM and port 80.
2. Mounts the HDD at `/data` by UUID in `/etc/fstab`, with `nofail` plus a mount guard on every data service.
3. Installs the apt packages.
4. Installs the app into `/opt/data-catalog` with a Python venv, and generates secrets in `.env` (mode 640).
5. Puts the PostgreSQL cluster on `/data/postgres`.
6. Installs ClickHouse 25.3 LTS on `/data/clickhouse`, pinned and sha512-verified, and locks the built-in `default` user.
7. Installs XAMPP 8.2.12, pinned and sha256-verified, with a systemd unit for Apache only.
8. Runs migrations and creates an admin. The password is printed and saved to `/root/data-catalog-credentials.txt`.
9. Starts the worker services.
10. Runs the health check. With `--with-sample` it also imports the sample dataset and searches it through the REST API.

| Option | Meaning |
|---|---|
| `--data-device DEV` | Partition to mount at `/data` (`/dev/sdb1`, `UUID=…`, `LABEL=…`). Not needed if `/data` is already mounted. The installer refuses the system disk, a disk that is mounted elsewhere, and a whole disk that has partitions. |
| `--format` | Create ext4 on `--data-device`, **only if it is blank**. A disk that has a filesystem is never formatted. |
| `--no-hdd` | Development only: data stays on the system disk and the mount check is off. |
| `--listen 0.0.0.0` | Serve the portal and API to the network. The default is `127.0.0.1`, this machine only. |
| `--admin-user`, `--admin-password` | Initial admin. Defaults: `admin` and a generated password. On an upgrade, `--admin-password` resets the password. |
| `--workers N` | Worker services to run (default 2). |
| `--with-sample` | Generate the sample data and run an end-to-end import and search check. |
| `--replace-webserver` | Stop and disable a system apache2 or nginx that holds port 80. |
| `--uninstall [--purge]` | Remove services, units and Apache config. `--purge` also drops the portal database, the ClickHouse tables, `/opt/data-catalog` and `/data/{staging,exports,logs}`. `/data/incoming` and the installed packages are always kept. |

**Upgrade:** run a newer installer the same way, with no options. Secrets, accounts and data are kept. Migrations
are applied, and workers restart gracefully: running jobs checkpoint and resume.

**Reinstalled OS, same HDD:** run the installer with `--data-device` on the new system. It finds the existing
PostgreSQL cluster and the root-only copy of the settings that it keeps in `/data/.data-catalog/`, so the
databases, accounts, API keys and stored connection passwords all keep working.

**Health check at any time:**

```bash
sudo /opt/data-catalog/scripts/doctor.sh
```

**Bundled build:** `scripts/build_installer.sh --bundle` builds a ~310 MB variant with the XAMPP installer and the
ClickHouse packages inside. The server then needs no access to GitHub or SourceForge. It still needs the Ubuntu apt
mirror and PyPI, so this is not a fully air-gapped install.

Tested on fresh Ubuntu 24.04 systemd containers, each run ending with a green health check:

- fresh install on a blank disk with `--format`
- upgrade re-run (14 s)
- restart, including the HDD-missing case: PostgreSQL, ClickHouse and the workers refuse to start
- reinstall onto a disk from a previous installation
- uninstall, purge, and reinstall after a purge
- `--no-hdd`
- the bundled build with GitHub and SourceForge unreachable

Not tested: Ubuntu 22.04, real hardware, and boot-time mounting by udev (containers have no udev).

The manual steps below do the same thing by hand.

## 1. Manual install (Ubuntu 22.04/24.04 + XAMPP)

Every command below is meant to be run in order. Paths assume the code is at `/opt/data-catalog` and the HDD is mounted at `/data`.

### 1.1 Mount the HDD at /data

```bash
sudo blkid                      # find the HDD partition's UUID, e.g. /dev/sdb1
```
```bash
sudo mkdir -p /data
```
```bash
echo 'UUID=<your-hdd-uuid> /data ext4 defaults,noatime,nofail 0 2' | sudo tee -a /etc/fstab
```
```bash
sudo mount /data && findmnt /data
```

`nofail` lets the machine boot without the disk. The storage services and workers then refuse to start (see §4) instead of writing to the system SSD.

### 1.2 Code, service user and directories

```bash
sudo git clone <this repository> /opt/data-catalog      # or copy the directory
```
```bash
sudo useradd --system --home /opt/data-catalog --shell /usr/sbin/nologin datacatalog
```
```bash
sudo mkdir -p /data/incoming /data/staging /data/exports /data/logs
```
```bash
sudo chown -R datacatalog:datacatalog /data/staging /data/exports /data/logs && sudo chmod 2775 /data/staging /data/exports
```
```bash
sudo usermod -aG datacatalog daemon     # XAMPP's Apache runs as 'daemon': it reads exports and .env
```

Put source files under `/data/incoming`. Only `DATA_INCOMING` and `DATA_STAGING` can be browsed or imported.

### 1.3 PostgreSQL 16 on /data/postgres

```bash
sudo apt-get install -y postgresql-16 postgresql-client-16
```
```bash
sudo systemctl stop postgresql
```
```bash
sudo mkdir -p /data/postgres && sudo chown postgres:postgres /data/postgres && sudo chmod 700 /data/postgres
```
```bash
sudo rsync -a /var/lib/postgresql/16/main/ /data/postgres/main/
```
```bash
sudo sed -i "s#^data_directory.*#data_directory = '/data/postgres/main'#" /etc/postgresql/16/main/postgresql.conf
```
```bash
sudo systemctl start postgresql
```
```bash
sudo -u postgres psql -c "CREATE ROLE catalog LOGIN PASSWORD 'choose-a-password'" -c "CREATE DATABASE data_catalog OWNER catalog"
```

### 1.4 ClickHouse on /data/clickhouse

Install the official packages (https://clickhouse.com/docs/install, "Debian/Ubuntu"), then:

```bash
sudo mkdir -p /data/clickhouse && sudo chown clickhouse:clickhouse /data/clickhouse
```
```bash
sudo cp /opt/data-catalog/deploy/clickhouse/config.d/data-catalog.xml /etc/clickhouse-server/config.d/
```
```bash
sudo cp /opt/data-catalog/deploy/clickhouse/users.d/data-catalog.xml /etc/clickhouse-server/users.d/
```
```bash
echo -n 'choose-a-password' | sha256sum      # paste the hash into users.d/data-catalog.xml (password_sha256_hex)
```
```bash
sudo systemctl restart clickhouse-server && curl -s http://127.0.0.1:8123/ping
```

### 1.5 Guard storage services and install the worker unit

```bash
sudo mkdir -p /etc/systemd/system/postgresql@.service.d /etc/systemd/system/clickhouse-server.service.d
```
```bash
sudo cp /opt/data-catalog/deploy/systemd/postgresql@.service.d/data-catalog.conf /etc/systemd/system/postgresql@.service.d/
```
```bash
sudo cp /opt/data-catalog/deploy/systemd/clickhouse-server.service.d/data-catalog.conf /etc/systemd/system/clickhouse-server.service.d/
```
```bash
sudo cp /opt/data-catalog/deploy/systemd/data-catalog-worker@.service /etc/systemd/system/
```
```bash
sudo systemctl daemon-reload
```

### 1.6 Python worker environment

```bash
sudo apt-get install -y python3-venv p7zip-full postgresql-client-16 mariadb-client
```
```bash
sudo python3 -m venv /opt/data-catalog/venv && sudo /opt/data-catalog/venv/bin/pip install -r /opt/data-catalog/worker/requirements.txt
```

`p7zip-full` extracts spanned `.z01/.zip` archives. `pg_restore`/`mysql` are needed only to restore dumps.
To restore MySQL dumps, also install `mariadb-server` but keep its service disabled (`sudo systemctl disable --now mariadb`). The worker starts private, temporary instances.

### 1.7 XAMPP (Apache + PHP)

```bash
/opt/lampp/bin/php -v && /opt/lampp/bin/php -m | grep -E 'pdo_pgsql|curl|openssl'
```

PHP 8.2+ with `pdo_pgsql`, `curl` and `openssl` is required. The XAMPP for Linux builds include them. If `pdo_pgsql` is missing, enable `extension=pdo_pgsql` in `/opt/lampp/etc/php.ini`.

```bash
sudo cp /opt/data-catalog/deploy/xampp/httpd-data-catalog.conf /opt/lampp/etc/extra/
```
```bash
echo 'Include etc/extra/httpd-data-catalog.conf' | sudo tee -a /opt/lampp/etc/httpd.conf
```
```bash
sudo /opt/lampp/lampp restart
```

`mod_rewrite` and `mod_headers` must be loaded. They are on by default in XAMPP.

### 1.8 Configure

```bash
sudo cp /opt/data-catalog/.env.example /opt/data-catalog/.env
```
```bash
/opt/lampp/bin/php -r 'echo base64_encode(random_bytes(32)),"\n";'     # → APP_KEY
```
```bash
sudo editor /opt/data-catalog/.env    # APP_KEY, PG_PASSWORD, CH_PASSWORD, DATA_DEVICE=UUID=<your-hdd-uuid>
```
```bash
sudo chown root:datacatalog /opt/data-catalog/.env && sudo chmod 640 /opt/data-catalog/.env
```

`APP_KEY` encrypts saved connection passwords (AES-256-GCM). If you lose it, saved connections must be re-entered.
Set `DATA_REQUIRE_MOUNT=false` only on a development machine without a separate disk.

### 1.9 Migrate, create the admin and start workers

```bash
sudo /opt/data-catalog/scripts/check_storage.sh --create-dirs
```
```bash
cd /opt/data-catalog && sudo -u datacatalog /opt/lampp/bin/php scripts/migrate.php
```
```bash
sudo -u datacatalog /opt/lampp/bin/php scripts/create_user.php admin admin      # prints a generated password
```
```bash
sudo systemctl enable --now data-catalog-worker@1 data-catalog-worker@2
```
```bash
journalctl -u 'data-catalog-worker@*' -f
```

Open **http://localhost/data-catalog/** and sign in.

---

## 2. Sample data and verification

### 2.1 Generate the sample dataset

```bash
sudo -u datacatalog /opt/data-catalog/venv/bin/python /opt/data-catalog/sample/generate_sample.py --out /data/incoming/sample
```

This creates:
- `retail_split/`: 50 CSVs (customers_001…030, orders_001…015, products_001…005). It includes 120 malformed rows and one file (`customers_017.csv`) whose header says "Phone Number" instead of "Mobile".
- `sales_history/`: a semicolon-delimited `contacts.csv` (the same number written as `+919876543210`, `09876543210`, `9876543210`; `Orders@Example.com` in mixed case) and `invoices.csv`.
- `big/events_big.csv`: 1,000,000 rows (86 MB).

### 2.2 Walk through the UI

1. **Imports → Files & folders** → `/data/incoming/sample/retail_split` → *Select all files here* → Next.
2. Target: *Create new database* "Retail Split" → Next.
3. Preview & map: groups Customers/Orders/Products are suggested. Click *Validate all files* on each group, map `Phone Number → Mobile` for `customers_017.csv`, then *Confirm mapping*.
4. Search: Mobile/Email fields are pre-selected → Next → *Start import*. A job id is returned immediately, with a Job Center link.
5. The database opens on its summary dashboard. Try Records, Data Quality, Exports and Import History (rejected rows with file/line/reason).
6. Import `sales_history` the same way as "Sales History" (its id becomes `db_sales_history`).
7. **Global Search** → Mobile `9876543210` → results are grouped by database/table, with the matched value and all matched fields per record.
8. **API Access** → create a key (shown once) → use the built-in tester or the cURL example.

### 2.3 Automated acceptance tests

The browser tests need Node 18+ and Playwright with Chromium (`npm i -g playwright && npx playwright install chromium`).
Set `ADMIN_USER`/`ADMIN_PASS` (and `BASE_URL` if the portal is not at http://localhost/data-catalog).

| Command | Verifies |
|---|---|
| `php tests/normalization_test.php` | PHP normalization agrees with the shared vectors |
| `cd worker && python3 tests/test_normalize.py` | Python normalization agrees with the same vectors |
| `cd worker && python3 tests/test_resume_boundaries.py` | A resumed read yields exactly the chunks of the first attempt (CSV with multi-line quoted fields, JSONL) |
| `node tests/e2e/import_split_csv.js /data/incoming/sample/retail_split "Retail Split"` | Phase 2: the 50-CSV wizard import, end to end in the browser |
| `node tests/e2e/phase3_analytics.js db_retail_split` | Phase 3: dashboard loads and filters, drill-down, records paging/filters/drawer, CSV/XLSX/Parquet/PDF exports and downloads, data quality |
| `tests/api_test.sh` | Phase 4: 25 API checks (both scopes, normalization, one result per record, matched values, cursor, 401/404/422/429, revocation, logs without raw values) |
| `tests/acceptance_crash_resume.sh` | While a 1M-row import runs: widget, records, both searches and an export stay fast. The worker is SIGKILLed and restarted, and the import resumes with no duplicates |
| `tests/acceptance_crash_before_checkpoint.sh` | Crash after the ClickHouse insert but before the checkpoint: no duplicate rows or index entries |
| `tests/acceptance_refresh.sh` | A refresh stays invisible in UI, records and API until publish. Publish switches data and index together. Rollback works |
| `tests/acceptance_db_connector.sh mysql 127.0.0.1 3306 <user> <pass> <db> <table> "<name>"` | MySQL/MariaDB (or `postgresql`) connector through the wizard's API calls |
| `tests/bench_interactive.sh <database_id> <table_id>` | Median interactive latencies |

The crash scripts use `scripts/dev_worker.sh` (a development worker without systemd). On a systemd install, simulate the crash with
`sudo systemctl kill -s KILL data-catalog-worker@1`, then wait for `Restart=always`.

### 2.4 REST API by hand

```bash
KEY='dck_xxxxxxxx_...'     # from API Access (shown once)
```
```bash
curl -s -H "Authorization: Bearer $KEY" http://localhost/data-catalog/api/v1/databases | jq
```
```bash
curl -s -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' -d '{"type":"mobile","value":"+919876543210","scope":"all","limit":25}' http://localhost/data-catalog/api/v1/search | jq
```
```bash
curl -s -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' -d '{"type":"email","value":"orders@example.com","scope":"database","database_id":"db_sales_history","limit":25}' http://localhost/data-catalog/api/v1/search | jq
```

A response has `results[]` with `database_id, database_name, table, record_id, matched_fields, value, stored_values`, plus `next_cursor`. `value` is the full normalized identifier (e.g. `+919876543210`); `stored_values` is how it is written in the record. `masked_value` is still sent for older clients and now holds the same full value.
A search with no match returns `200` with `"results": []`. Error responses:
- `401`: missing, invalid or revoked key.
- `404`: database not granted to the key. The response does not reveal whether the database exists.
- `422`: invalid request.
- `429`: rate limit exceeded (per key, per minute).

`record_id` is the source primary key for database imports. For file imports it is `<file#>-<line#>` (e.g. `001-000000002` = line 2 of the group's first file).

---

## 3. How it works (operational notes)

- **Jobs** live in PostgreSQL. Workers claim them atomically (`FOR UPDATE SKIP LOCKED` under one advisory lock that also enforces the global heavy-job limit), hold a lease renewed by a heartbeat, and checkpoint after every chunk.
  - **SIGTERM**: the current chunk finishes, then the job is requeued without counting an attempt.
  - **Crash**: the lease expires, or the same worker id reclaims its jobs when it restarts.
  - **Duplicate worker ids**: a second process with the same worker id refuses to start (session advisory lock).
- **Idempotent chunks**: each chunk is one ClickHouse insert with `insert_deduplication_token = j<job>-f<file>-c<chunk>`, followed by one PostgreSQL checkpoint. A chunk replayed after a crash is dropped by ClickHouse. Validation compares `count()` with the checkpointed totals and checks `_rid` uniqueness before anything is published.
- **Versions**: every import writes new physical tables `t<table>_v<version>` and new lookup-index rows. Publishing flips `active_version_id` in one transaction, so data and search switch together. The previously live version stays as a rollback target (`version_retention`, ordered by when versions were last live). Exports frozen on an old version keep its tables until they finish.
- **Interactive queries** run with `readonly=2`, `max_execution_time`, `max_memory_usage`, `max_threads` and `priority=1`. Worker queries use `priority=10` and 2 threads. The worker unit runs at `Nice=10` with best-effort I/O priority 7.
- **Storage guard**: `scripts/check_storage.sh` runs before PostgreSQL, ClickHouse and every worker (systemd `ExecStartPre`).
  - Exit 2: `/data` is not mounted, or the wrong device is mounted.
  - Exit 3: free space is below `DATA_MIN_FREE_GB`.
  - Exit 4: a directory is missing.

  The web UI shows the same checks under Settings → Storage. Heavy jobs are refused with an actionable message while storage is not ready.
- **Secrets**: connection passwords are AES-256-GCM encrypted with `APP_KEY`. API keys are stored as SHA-256 hashes and shown once. The API request log stores endpoint, key, status, duration and result count, never the searched value.

## 4. Troubleshooting

| Symptom | Fix |
|---|---|
| Worker/PostgreSQL/ClickHouse won't start, journal shows `STORAGE CHECK FAILED: /data is not a mount point` | `sudo mount /data` (check `/etc/fstab`), then `sudo systemctl restart postgresql clickhouse-server 'data-catalog-worker@*'` |
| `Only N GiB free on /data` | Delete old exports (Exports tab) or staging data under `/data/staging/job_*`. Old versions are dropped automatically after a publish. |
| Worker log: `another worker process is already running with id …` | Two processes share a worker id. Stop the duplicate. Each systemd instance gets a unique `%H-%i` id. |
| Dump restore fails with `cannot be run as root` | Run the worker as its service user (systemd unit) or set `STAGING_RUN_AS` to an unprivileged user |
| Widget shows "exceeded the interactive time limit" | Add filters, or raise `CH_INTERACTIVE_MAX_EXECUTION_SECONDS`. On very large tables, use approximate/sampled profiles. |
| `401` from the API with a valid key under XAMPP | Make sure `CGIPassAuth On` is in the Alias block and that `public/.htaccess` is honoured (`AllowOverride All`) |

## 5. What is not verified

- **MongoDB** and **SQL Server** connectors, and **Mongo dump** restore, were implemented but not run. No servers were available in the test environment.
- All timings come from a 4-vCPU VM on virtual storage, **not** a local HDD, and with up to 1M rows per table. Nothing was run at 500 GB – 5 TB. See `docs/timings.md`, Part B.
- The XAMPP include was exercised with Ubuntu's Apache 2.4 and PHP 8.3 using the same configuration, not with an actual XAMPP install. The systemd units were checked with `systemd-analyze verify` but not run under systemd in the test container.

## Repository layout

```
public/            front controller (index.php), .htaccess, assets/ (SPA: app.js, pages.js, workspace.js, imports.js, app.css)
src/               PHP: config, DB/ClickHouse clients, auth, catalog, query builder, lookup service, analytics, controllers
templates/         SPA shell
worker/            Python workers: queue, connectors/, jobs/ (importer, publish, analytics, reindex, export, extract, restore, cleanup)
migrations/        PostgreSQL and ClickHouse schema
deploy/            XAMPP include, ClickHouse config, systemd units and drop-ins
scripts/           migrate, create_user, check_storage, render_dashboard (PDF), dev helpers
sample/            sample dataset generator
tests/             normalization vectors, browser (Playwright) and shell acceptance tests, benchmark
docs/timings.md    measured timings vs. unverified targets
```
