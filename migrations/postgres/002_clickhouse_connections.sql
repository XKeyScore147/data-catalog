-- Allow ClickHouse source connections (tables in other databases on the portal's own ClickHouse).
ALTER TABLE connections DROP CONSTRAINT IF EXISTS connections_type_check;
ALTER TABLE connections ADD CONSTRAINT connections_type_check
    CHECK (type IN ('mysql','mongodb','postgresql','sqlserver','clickhouse'));
