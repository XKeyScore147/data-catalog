"""Connector registry."""
from __future__ import annotations

from .base import Batch, Connector, Reject, Row, Source  # noqa: F401
from .files import CsvConnector, JsonConnector, ParquetConnector, file_kind  # noqa: F401


def for_file(path: str) -> Connector:
    k = file_kind(path)
    if k in ("json", "jsonl"):
        return JsonConnector()
    if k == "parquet":
        return ParquetConnector()
    return CsvConnector()


def for_connection(conn_row: dict) -> Connector:
    from ..secrets import decrypt

    cfg = conn_row["config"] or {}
    secret = decrypt(conn_row.get("secret"))
    t = conn_row["type"]
    if t == "mysql":
        from .dbs import MySqlConnector
        return MySqlConnector(cfg, secret)
    if t == "postgresql":
        from .dbs import PostgresConnector
        return PostgresConnector(cfg, secret)
    if t == "sqlserver":
        from .dbs import SqlServerConnector
        return SqlServerConnector(cfg, secret)
    if t == "mongodb":
        from .mongo import MongoConnector
        return MongoConnector(cfg, secret)
    if t == "clickhouse":
        from .clickhouse import ClickHouseConnector
        return ClickHouseConnector(cfg)
    raise ValueError(f"unknown connection type {t}")
