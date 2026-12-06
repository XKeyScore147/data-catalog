-- Shared exact-match lookup index for Global Search and the REST API.
-- One row per (identifier, record, matched field). Rows of a version only become visible
-- once the portal publishes that version: every query filters (table_id, version_id)
-- against the published table versions read from PostgreSQL.
-- {db} is replaced with CH_DATABASE by scripts/migrate.php.

CREATE TABLE IF NOT EXISTS {db}.lookup_index
(
    id_type      LowCardinality(String),        -- 'mobile' | 'email'
    norm_value   String,                        -- normalized identifier (E.164 digits / lowercased email)
    database_id  LowCardinality(String),
    table_id     UInt64,
    version_id   UInt64,                        -- import version that loaded the row (data_version_id)
    record_id    String,
    field        LowCardinality(String),        -- source column the identifier came from
    raw_value    String                         -- original source value (never returned unmasked)
)
ENGINE = MergeTree
ORDER BY (id_type, norm_value, version_id, table_id, record_id, field)
SETTINGS index_granularity = 8192, non_replicated_deduplication_window = 100000;
