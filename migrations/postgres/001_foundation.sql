-- Portal metadata, durable job queue, catalog, dashboards, exports, API keys.
-- Applied by scripts/migrate.php (tracked in schema_migrations).

CREATE TABLE users (
    id            bigserial PRIMARY KEY,
    username      text NOT NULL UNIQUE,
    display_name  text NOT NULL DEFAULT '',
    password_hash text NOT NULL,
    role          text NOT NULL CHECK (role IN ('admin','analyst','viewer')),
    -- analysts/viewers only see databases granted in user_databases; admins see all
    is_active     boolean NOT NULL DEFAULT true,
    created_at    timestamptz NOT NULL DEFAULT now(),
    last_login_at timestamptz
);

CREATE TABLE settings (
    key        text PRIMARY KEY,
    value      jsonb NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now()
);

-- Saved source connections (MySQL/MariaDB, MongoDB, PostgreSQL, SQL Server).
-- secret is AES-256-GCM encrypted with APP_KEY (base64 nonce|tag|ciphertext).
CREATE TABLE connections (
    id         bigserial PRIMARY KEY,
    name       text NOT NULL,
    type       text NOT NULL CHECK (type IN ('mysql','mongodb','postgresql','sqlserver')),
    config     jsonb NOT NULL DEFAULT '{}',
    secret     text,
    created_by bigint REFERENCES users(id),
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE catalog_databases (
    id                 text PRIMARY KEY,           -- e.g. db_sales_history
    name               text NOT NULL,
    description        text NOT NULL DEFAULT '',
    source_type        text NOT NULL,              -- csv, mysql, mongodb, json, parquet, sql_dump, ...
    tags               text[] NOT NULL DEFAULT '{}',
    status             text NOT NULL DEFAULT 'empty' CHECK (status IN ('empty','importing','ready','error','archived')),
    search_enabled     boolean NOT NULL DEFAULT true,
    phone_country      text,                       -- default country for local phone numbers in this database
    active_version_id  bigint,                     -- FK added below (published version)
    created_by         bigint REFERENCES users(id),
    created_at         timestamptz NOT NULL DEFAULT now(),
    updated_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX catalog_databases_tags_idx ON catalog_databases USING gin (tags);

CREATE TABLE user_databases (
    user_id     bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    database_id text NOT NULL REFERENCES catalog_databases(id) ON DELETE CASCADE,
    can_export  boolean NOT NULL DEFAULT true,
    PRIMARY KEY (user_id, database_id)
);

-- Logical tables / collections of a catalog database. Column definitions are versioned
-- in table_versions.columns; this row holds the latest definition.
CREATE TABLE catalog_tables (
    id           bigserial PRIMARY KEY,
    database_id  text NOT NULL REFERENCES catalog_databases(id) ON DELETE CASCADE,
    name         text NOT NULL,
    source_ref   text NOT NULL DEFAULT '',
    columns      jsonb NOT NULL DEFAULT '[]',   -- [{name, col, type, hidden}]
    created_at   timestamptz NOT NULL DEFAULT now(),
    UNIQUE (database_id, name)
);

CREATE TABLE import_versions (
    id            bigserial PRIMARY KEY,
    database_id   text NOT NULL REFERENCES catalog_databases(id) ON DELETE CASCADE,
    version_no    int NOT NULL,
    status        text NOT NULL CHECK (status IN ('staging','validating','ready','published','superseded','failed','discarded','dropped')),
    job_id        bigint,
    mode          text NOT NULL DEFAULT 'create',
    summary       jsonb NOT NULL DEFAULT '{}',
    created_by    bigint REFERENCES users(id),
    created_at    timestamptz NOT NULL DEFAULT now(),
    published_at  timestamptz,
    UNIQUE (database_id, version_no)
);
ALTER TABLE catalog_databases
    ADD CONSTRAINT catalog_databases_active_version_fk FOREIGN KEY (active_version_id) REFERENCES import_versions(id);

-- Physical ClickHouse table holding one logical table for one import version.
-- index_version_id: lookup_index rows for this table carry this version id. It equals
-- data_version_id after an import and changes when a reindex builds a new index generation.
-- data_version_id is the version that loaded the rows (tables carried forward on a partial
-- refresh point to the earlier physical table and keep their original data_version_id).
CREATE TABLE table_versions (
    version_id       bigint NOT NULL REFERENCES import_versions(id) ON DELETE CASCADE,
    table_id         bigint NOT NULL REFERENCES catalog_tables(id) ON DELETE CASCADE,
    data_version_id  bigint NOT NULL REFERENCES import_versions(id),
    index_version_id bigint NOT NULL REFERENCES import_versions(id),  -- version tag of this table's lookup rows
    ch_table         text NOT NULL,
    columns          jsonb NOT NULL,
    row_count        bigint NOT NULL DEFAULT 0,
    rejected_count   bigint NOT NULL DEFAULT 0,
    PRIMARY KEY (version_id, table_id)
);

-- Fields exposed to Global Search / API lookups.
CREATE TABLE search_fields (
    id          bigserial PRIMARY KEY,
    table_id    bigint NOT NULL REFERENCES catalog_tables(id) ON DELETE CASCADE,
    col         text NOT NULL,
    id_type     text NOT NULL CHECK (id_type IN ('mobile','email')),
    country     text,           -- phone country for local-format numbers (NULL = database / global default)
    enabled     boolean NOT NULL DEFAULT true,
    UNIQUE (table_id, col, id_type)
);

-- ---------------------------------------------------------------------------
-- Durable job queue
-- ---------------------------------------------------------------------------
CREATE TABLE jobs (
    id               bigserial PRIMARY KEY,
    type             text NOT NULL,      -- import, extract_archive, reindex, analytics_refresh, export, restore_dump, cleanup
    status           text NOT NULL DEFAULT 'queued'
                     CHECK (status IN ('queued','running','succeeded','failed','cancelling','cancelled')),
    heavy            boolean NOT NULL DEFAULT true,   -- counts against WORKER_MAX_HEAVY_JOBS
    priority         int NOT NULL DEFAULT 100,        -- lower runs first
    database_id      text REFERENCES catalog_databases(id) ON DELETE SET NULL,
    title            text NOT NULL DEFAULT '',
    payload          jsonb NOT NULL DEFAULT '{}',
    progress         jsonb NOT NULL DEFAULT '{}',     -- {rows, bytes, total_bytes, rejected, phase, percent?}
    checkpoint       jsonb NOT NULL DEFAULT '{}',
    result           jsonb NOT NULL DEFAULT '{}',
    error            text,
    attempts         int NOT NULL DEFAULT 0,
    max_attempts     int NOT NULL DEFAULT 5,
    lease_owner      text,
    lease_expires_at timestamptz,
    run_after        timestamptz NOT NULL DEFAULT now(),
    created_by       bigint REFERENCES users(id),
    created_at       timestamptz NOT NULL DEFAULT now(),
    started_at       timestamptz,
    heartbeat_at     timestamptz,
    finished_at      timestamptz
);
CREATE INDEX jobs_claim_idx ON jobs (priority, id) WHERE status IN ('queued','running','cancelling');
CREATE INDEX jobs_db_idx ON jobs (database_id, id DESC);
CREATE INDEX jobs_created_idx ON jobs (id DESC);

CREATE TABLE job_logs (
    id      bigserial PRIMARY KEY,
    job_id  bigint NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
    ts      timestamptz NOT NULL DEFAULT now(),
    level   text NOT NULL DEFAULT 'info',
    message text NOT NULL
);
CREATE INDEX job_logs_job_idx ON job_logs (job_id, id);

-- Per-file import tracking
CREATE TABLE import_files (
    id             bigserial PRIMARY KEY,
    job_id         bigint NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
    version_id     bigint NOT NULL REFERENCES import_versions(id) ON DELETE CASCADE,
    table_id       bigint NOT NULL REFERENCES catalog_tables(id) ON DELETE CASCADE,
    seq            int NOT NULL,                 -- file sequence within the job (used in record ids)
    path           text NOT NULL,
    size_bytes     bigint NOT NULL DEFAULT 0,
    status         text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','running','done','failed','skipped')),
    rows_committed bigint NOT NULL DEFAULT 0,
    rows_rejected  bigint NOT NULL DEFAULT 0,
    bytes_done     bigint NOT NULL DEFAULT 0,
    next_chunk     int NOT NULL DEFAULT 0,
    cursor         jsonb NOT NULL DEFAULT '{}',  -- connector cursor where the next chunk starts
    source_kind    text NOT NULL DEFAULT 'file', -- file | connection
    connection_id  bigint REFERENCES connections(id) ON DELETE SET NULL,
    column_map     jsonb NOT NULL DEFAULT '{}',
    UNIQUE (job_id, seq)
);

-- One row per committed chunk: written in the same transaction as the file checkpoint,
-- after the (deduplicated) ClickHouse inserts succeeded.
CREATE TABLE import_chunks (
    job_id       bigint NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
    file_id      bigint NOT NULL REFERENCES import_files(id) ON DELETE CASCADE,
    chunk_no     int NOT NULL,
    start_offset bigint NOT NULL,
    end_offset   bigint NOT NULL,
    rows         int NOT NULL,
    rejected     int NOT NULL,
    committed_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (file_id, chunk_no)
);

CREATE TABLE rejected_rows (
    id        bigserial PRIMARY KEY,
    job_id    bigint NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
    file_id   bigint REFERENCES import_files(id) ON DELETE CASCADE,
    chunk_no  int,
    source    text NOT NULL,     -- file name / table name
    ref       text NOT NULL,     -- line number or record reference
    reason    text NOT NULL,
    raw       text,
    UNIQUE (file_id, chunk_no, ref)
);
CREATE INDEX rejected_rows_job_idx ON rejected_rows (job_id, id);

-- ---------------------------------------------------------------------------
-- Dashboards, saved views, relationships, analytics cache, profiles
-- ---------------------------------------------------------------------------
CREATE TABLE dashboards (
    id          bigserial PRIMARY KEY,
    database_id text NOT NULL REFERENCES catalog_databases(id) ON DELETE CASCADE,
    name        text NOT NULL,
    is_summary  boolean NOT NULL DEFAULT false,
    widgets     jsonb NOT NULL DEFAULT '[]',
    filters     jsonb NOT NULL DEFAULT '[]',
    created_by  bigint REFERENCES users(id),
    created_at  timestamptz NOT NULL DEFAULT now(),
    updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX dashboards_db_idx ON dashboards (database_id);

CREATE TABLE saved_views (
    id          bigserial PRIMARY KEY,
    database_id text NOT NULL REFERENCES catalog_databases(id) ON DELETE CASCADE,
    table_id    bigint NOT NULL REFERENCES catalog_tables(id) ON DELETE CASCADE,
    user_id     bigint REFERENCES users(id) ON DELETE CASCADE,
    name        text NOT NULL,
    config      jsonb NOT NULL,        -- {columns, filters, sort}
    created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE relationships (
    id             bigserial PRIMARY KEY,
    database_id    text NOT NULL REFERENCES catalog_databases(id) ON DELETE CASCADE,
    name           text NOT NULL,
    left_table_id  bigint NOT NULL REFERENCES catalog_tables(id) ON DELETE CASCADE,
    left_col       text NOT NULL,
    right_table_id bigint NOT NULL REFERENCES catalog_tables(id) ON DELETE CASCADE,
    right_col      text NOT NULL
);

CREATE TABLE widget_cache (
    cache_key   text PRIMARY KEY,           -- sha256(spec + data versions)
    database_id text NOT NULL REFERENCES catalog_databases(id) ON DELETE CASCADE,
    result      jsonb NOT NULL,
    computed_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE table_profiles (
    table_id     bigint NOT NULL REFERENCES catalog_tables(id) ON DELETE CASCADE,
    version_id   bigint NOT NULL REFERENCES import_versions(id) ON DELETE CASCADE,
    profile      jsonb NOT NULL,
    computed_at  timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (table_id, version_id)
);

-- ---------------------------------------------------------------------------
-- Exports
-- ---------------------------------------------------------------------------
CREATE TABLE exports (
    id           bigserial PRIMARY KEY,
    job_id       bigint REFERENCES jobs(id) ON DELETE SET NULL,
    database_id  text NOT NULL REFERENCES catalog_databases(id) ON DELETE CASCADE,
    table_id     bigint REFERENCES catalog_tables(id) ON DELETE SET NULL,
    dashboard_id bigint REFERENCES dashboards(id) ON DELETE SET NULL,
    format       text NOT NULL CHECK (format IN ('csv','xlsx','parquet','pdf')),
    scope        text NOT NULL CHECK (scope IN ('selected','filtered','full','dashboard')),
    spec         jsonb NOT NULL,       -- frozen: physical table, version, columns, filters, sort, ids
    file_path    text,
    size_bytes   bigint,
    row_count    bigint,
    status       text NOT NULL DEFAULT 'queued',
    created_by   bigint REFERENCES users(id),
    created_at   timestamptz NOT NULL DEFAULT now(),
    finished_at  timestamptz
);
CREATE INDEX exports_db_idx ON exports (database_id, id DESC);

-- ---------------------------------------------------------------------------
-- API keys
-- ---------------------------------------------------------------------------
CREATE TABLE api_keys (
    id                    bigserial PRIMARY KEY,
    name                  text NOT NULL,
    key_prefix            text NOT NULL UNIQUE,   -- shown in UI (dck_xxxxxxxx)
    key_hash              text NOT NULL,          -- sha256 hex of the full key
    all_databases         boolean NOT NULL DEFAULT false,
    rate_limit_per_minute int NOT NULL DEFAULT 120,
    created_by            bigint REFERENCES users(id),
    created_at            timestamptz NOT NULL DEFAULT now(),
    last_used_at          timestamptz,
    revoked_at            timestamptz
);

CREATE TABLE api_key_databases (
    key_id      bigint NOT NULL REFERENCES api_keys(id) ON DELETE CASCADE,
    database_id text NOT NULL REFERENCES catalog_databases(id) ON DELETE CASCADE,
    PRIMARY KEY (key_id, database_id)
);

-- No raw search values are stored here.
CREATE TABLE api_request_log (
    id           bigserial PRIMARY KEY,
    key_id       bigint REFERENCES api_keys(id) ON DELETE CASCADE,
    user_id      bigint REFERENCES users(id) ON DELETE SET NULL,
    ts           timestamptz NOT NULL DEFAULT now(),
    method       text NOT NULL,
    path         text NOT NULL,
    status       int NOT NULL,
    duration_ms  int NOT NULL,
    search_type  text,
    scope        text,
    database_id  text,
    result_count int,
    error        text
);
CREATE INDEX api_request_log_key_ts_idx ON api_request_log (key_id, ts DESC);
CREATE INDEX api_request_log_ts_idx ON api_request_log (ts DESC);
