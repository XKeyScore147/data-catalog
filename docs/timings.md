# Measured timings

Everything in **Part A** was measured on 2026-12-06 with the sample data and the test scripts in this repository.
**Part B** lists the targets for the real 500 GB – 5 TB workload. None of Part B has been measured.
Do not read Part A as a forecast for Part B.

## Test environment (not the target hardware)

| | |
|---|---|
| Machine | Cloud VM container: 4 vCPU, 15 GiB RAM |
| Disk | One virtual block device (`vda`, 256 GB). The kernel reports it as rotational, but it is network-backed virtual storage, **not a local 7200 rpm HDD**. `/data` is a directory on it, not a separate mount, so `DATA_REQUIRE_MOUNT=false` was set for development. |
| Software | PHP 8.3.6 behind Apache 2.4.58 (Ubuntu's Apache, configured like the XAMPP include), PostgreSQL 16.15, ClickHouse 25.3.6, Python 3.13, MariaDB (Ubuntu package) |
| Workers | One worker process with 3 slots and `WORKER_MAX_HEAVY_JOBS=2`. `IMPORT_CHUNK_ROWS=50000`. |
| Timing method | Job times are `finished_at − started_at` from the `jobs` table, so queue wait is excluded. Interactive times are end-to-end HTTP through Apache (`curl time_total`), median of 7 runs, with the widget cache bypassed (`refresh: true`). |

## Part A — measured

### Imports (worker, including lookup-index build and validation)

| Source | Size | Rows | Job time | Throughput |
|---|---|---|---|---|
| 50 split CSVs (customers ×30, orders ×15, products ×5) → 3 tables, 120 malformed rows rejected, 1 header mismatch mapped | 6.8 MB | 90,500 (+120 rejected) | 2.59 s | ~35k rows/s |
| `sales_history`: 2 CSVs, semicolon delimiter auto-detected, 4 search fields | 0.43 MB | 7,000 | 0.39 s | |
| `events_big.csv`: 1 CSV, 7 columns, 2 search fields (2M lookup entries) | 85.7 MB | 1,000,000 | 21.5 s / 23.6 s / 22.5 s / 22.3 s (4 runs) | ~45k rows/s, ~3.9 MB/s |
| JSONL (nested, 1 malformed line) + Parquet | 0.8 MB | 25,000 (+1 rejected) | 0.24 s | |
| MariaDB table over TCP (keyset pagination by PK) | 12 MB table | 120,000 | 2.08 s | ~58k rows/s |
| PostgreSQL table over TCP | — | 80,000 | 1.11 s | ~72k rows/s |
| `pg_dump -Fc` restored into a staging PostgreSQL cluster | 1.4 MB dump | — | 0.66 s (restore), then 1.51 s (import) | |
| `mysqldump` restored into a staging MariaDB instance | — | — | 1.79 s (restore), then 1.99 s (import) | |
| Analytics refresh (summary dashboard + data-quality profile) for the 1M-row table | | | ~1.0 s | |

The 1M-row CSV import is CPU-bound in the Python worker (CSV parsing, type casting, normalization).
ClickHouse insert time is a small share of it.

### Crash recovery and idempotency

| Scenario | Result |
|---|---|
| Worker SIGKILLed after 2 of 20 chunks of the 1M-row import, then restarted | Resumed at chunk 2 from its byte-offset cursor. Resumed run took 18.7 s. Published: 1,000,000 rows, 1,000,000 unique `_rid`, 0 duplicates. (`tests/acceptance_crash_resume.sh`) |
| Worker killed **after** chunk 5 was inserted into ClickHouse but **before** its PostgreSQL checkpoint (299,999 rows already in ClickHouse) | Restart re-read chunk 5. The deduplication token dropped the repeated insert. Published: 1,000,000 rows, 2,000,000 lookup entries, 0 duplicates. (`tests/acceptance_crash_before_checkpoint.sh`) |
| Archive extraction (bundle.zip split into `.001/.002`; spanned `.z01/.zip`; ambiguous `backup_001.zip`/`backup_002.zip` correctly identified as independent archives) | 0.01–0.08 s for 3.6 MB. Extracted files are byte-identical (md5) to the originals. |

### Interactive latency while a 1M-row import was running (UI API, end-to-end)

| Call | Time |
|---|---|
| Dashboard bar widget with a filter (60k-row table) | 18–21 ms |
| Records page 40, sorted by name | 23–29 ms |
| Global search, mobile, scope all | 16–21 ms |
| Global search, email, scope database | 16–23 ms |
| Queue a filtered CSV export | 11–14 ms |

### Interactive latency on the 1,000,000-row table (idle system, median of 7)

| Call | Time |
|---|---|
| KPI `count()` | 12 ms |
| Bar: count by city | 16 ms |
| Bar: sum(amount) by event_type, filter city = Delhi | 20 ms |
| Line: count per day over 151 days | 20 ms |
| Records page 1 (50 rows) + exact total | 16 ms |
| Records page 1000, sorted by amount desc | 113 ms |
| Records filter `contains` on an email column | 34 ms |
| Global search mobile, scope all (5 databases, 4 hits) | 19 ms |
| Global search email, scope database | 16 ms |
| REST API `POST /api/v1/search` (sales history) | 18–20 ms |
| Browser: summary dashboard, all 6 widgets painted | ~100 ms |
| Browser: apply a dashboard filter | ~105 ms |

Reproduce with `tests/bench_interactive.sh <database_id> <table_id>`.

### Exports (worker)

| Export | Rows | Size | Job time |
|---|---|---|---|
| CSV, filtered (city = Pune) | 5,967 | 614 KB | 0.07 s |
| XLSX, full table | 60,000 | 3.4 MB | 3.07 s |
| Parquet, full table | 60,000 | 2.2 MB | 0.18 s |
| PDF dashboard summary (6 widgets) | — | 5 KB | 0.17 s |

XLSX is about 17× slower than CSV or Parquet. That is why it is capped (`export_xlsx_max_rows`, default 200,000).

## Part B — targets for the real workload (NOT measured)

These figures are design assumptions and estimates. They have **not** been validated, and nothing at 500 GB or 5 TB scale was run.

| Target | Basis / risk |
|---|---|
| Import 500 GB of CSV on one HDD | At the measured ~4 MB/s per CPU-bound import stream, 500 GB takes about 35 hours per stream. With `WORKER_MAX_HEAVY_JOBS=2` and the HDD shared between source reads and ClickHouse writes, expect **1–3 days**, depending on HDD sequential throughput (~120–200 MB/s for one spindle) and on how much CPU the casting takes. Needs a benchmark on the real disk. Raise worker slots only if the disk is not saturated. |
| Interactive dashboard queries under 2 s on 1–5 billion rows | ClickHouse scan speed on an HDD is limited by I/O: about 150 MB/s of compressed column data. A single-column aggregate over 1B rows (~2–4 GB compressed) will take **10–30 s cold** and less from page cache. Plan for pre-aggregated views, the `approximate` / `sampled` labels already in the profiler, and more RAM for page cache. Not verified. |
| Global search under 100 ms at 5 TB | The lookup index is sorted by `(id_type, norm_value, …)`, so point lookups read a few granules. That should stay fast from an HDD (a handful of seeks). The index size at billions of identifiers was not measured. |
| Exports of 100M+ rows | Streamed (no full materialization), so memory stays bounded. Time is limited by disk throughput. Not measured. |
| ClickHouse merges during large imports | Many 50k-row inserts create many parts. At TB scale, larger `IMPORT_CHUNK_ROWS` (250k–1M) will probably be needed to keep part counts manageable. Untested. |
