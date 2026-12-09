"""ClickHouse access for workers (clickhouse-connect over HTTP)."""
from __future__ import annotations

import threading

import clickhouse_connect

from . import config

_local = threading.local()

# Background work runs at lower priority and with fewer threads than interactive queries
WORKER_SETTINGS = {
    "max_threads": 2,
    "priority": 10,
    "max_insert_threads": 1,
}


def client():
    c = getattr(_local, "client", None)
    if c is None:
        url = config.get("CH_URL", "http://127.0.0.1:8123")
        from urllib.parse import urlparse

        u = urlparse(url)
        c = clickhouse_connect.get_client(
            host=u.hostname,
            port=u.port or 8123,
            username=config.get("CH_USER", "default"),
            password=config.get("CH_PASSWORD", "") or "",
            database=db(),
            secure=u.scheme == "https",
            settings=WORKER_SETTINGS,
            send_receive_timeout=600,
            compress=True,
        )
        _local.client = c
    return c


def bulk_client():
    """Separate client for long INSERT ... SELECT copies: no read timeout, more threads (CH_BULK_THREADS)."""
    c = getattr(_local, "bulk", None)
    if c is None:
        from urllib.parse import urlparse

        u = urlparse(config.get("CH_URL", "http://127.0.0.1:8123"))
        c = clickhouse_connect.get_client(
            host=u.hostname, port=u.port or 8123, username=config.get("CH_USER", "default"),
            password=config.get("CH_PASSWORD", "") or "", database=db(), secure=u.scheme == "https",
            settings={"priority": 10, "send_progress_in_http_headers": 1, "http_headers_progress_interval_ms": 10000},
            send_receive_timeout=24 * 3600, compress=False)
        _local.bulk = c
    return c


def db() -> str:
    return config.get("CH_DATABASE", "catalog")


def ident(name: str) -> str:
    import re

    if not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", name):
        raise ValueError(f"invalid identifier {name!r}")
    return f"`{name}`"


def table(name: str) -> str:
    return f"{ident(db())}.{ident(name)}"


CH_TYPES = {
    "String": "Nullable(String)",
    "Int64": "Nullable(Int64)",
    "Float64": "Nullable(Float64)",
    "Decimal": "Nullable(Decimal(38, 6))",
    "Date": "Nullable(Date32)",
    "DateTime": "Nullable(DateTime64(3))",
    "Bool": "Nullable(Bool)",
    "JSON": "Nullable(String)",
}


def create_data_table(name: str, columns: list[dict]) -> None:
    cols = ",\n  ".join(f"{ident(c['col'])} {CH_TYPES[c['type']]}" for c in columns)
    client().command(
        f"""CREATE TABLE IF NOT EXISTS {table(name)} (
  `_rid` String,
  `_src` LowCardinality(String),
  `_line` UInt64,
  {cols}
) ENGINE = MergeTree ORDER BY `_rid`
SETTINGS non_replicated_deduplication_window = 100000"""
    )
