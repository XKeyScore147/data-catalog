"""SQL database connectors: MySQL/MariaDB, PostgreSQL, SQL Server.

Read-only usage: discovery via information_schema, previews with LIMIT, ingestion with
keyset pagination on the primary key (stable, resumable cursor = last key). Tables without
a usable single-column key fall back to ordered OFFSET pagination over all columns.
"""
from __future__ import annotations

import datetime as dt
import decimal
from typing import Iterator

from ..types import infer
from .base import Batch, Connector, Row, Source


def _native_type(values: list) -> str | None:
    """Use the driver's typed values when they are unambiguous (DECIMAL stays exact, dates stay dates)."""
    vals = [v for v in values if v is not None]
    if not vals:
        return None
    if all(isinstance(v, bool) for v in vals):
        return "Bool"
    if all(isinstance(v, decimal.Decimal) for v in vals):
        return "Decimal"
    if all(isinstance(v, dt.datetime) for v in vals):
        return "DateTime"
    if all(isinstance(v, dt.date) and not isinstance(v, dt.datetime) for v in vals):
        return "Date"
    return None


def _jsonable(v):
    if isinstance(v, (bytes, bytearray, memoryview)):
        b = bytes(v)
        try:
            return b.decode("utf-8")
        except UnicodeDecodeError:
            return b.hex()
    if isinstance(v, decimal.Decimal):
        return v
    if isinstance(v, dt.timedelta):
        return str(v)
    return v


class SqlConnector(Connector):
    quote = '"'
    param = "%s"

    def __init__(self, config: dict, password: str | None):
        self.cfg = config
        self.password = password
        self._conn = None

    # subclass hooks -------------------------------------------------------------
    def connect(self):
        raise NotImplementedError

    def list_tables(self) -> list[Source]:
        raise NotImplementedError

    def primary_key(self, schema: str, table: str) -> list[str]:
        raise NotImplementedError

    def limit_sql(self, sql: str, n: int, offset: int | None = None) -> str:
        return f"{sql} LIMIT {int(n)}" + (f" OFFSET {int(offset)}" if offset else "")

    # common ------------------------------------------------------------------------
    @property
    def conn(self):
        if self._conn is None:
            self._conn = self.connect()
        return self._conn

    def q(self, name: str) -> str:
        return self.quote + name.replace(self.quote, self.quote * 2) + self.quote

    def split(self, ref: str) -> tuple[str, str]:
        schema, _, table = ref.partition(".")
        return schema, table

    def fq(self, ref: str) -> str:
        s, t = self.split(ref)
        return f"{self.q(s)}.{self.q(t)}"

    def fetch(self, sql: str, params=()) -> tuple[list[str], list[tuple]]:
        cur = self.conn.cursor()
        cur.execute(sql, params)
        cols = [d[0] for d in cur.description]
        rows = cur.fetchall()
        cur.close()
        return cols, rows

    def discover(self, **_) -> list[Source]:
        return self.list_tables()

    def preview(self, ref: str, fmt=None, limit: int = 20) -> dict:
        cols, rows = self.fetch(self.limit_sql(f"SELECT * FROM {self.fq(ref)}", 200))
        dicts = [{c: _jsonable(v) for c, v in zip(cols, r)} for r in rows]
        out_cols = []
        for i, c in enumerate(cols):
            col = {"source": c, **infer([d[c] for d in dicts], c)}
            native = _native_type([r[i] for r in rows])
            if native and col.get("search") is None:
                col["type"] = native
                if native == "Date":
                    col["format"] = "%Y-%m-%d"
                elif native == "DateTime":
                    col["format"] = "%Y-%m-%d %H:%M:%S"
                else:
                    col.pop("format", None)
            out_cols.append(col)
        s, t = self.split(ref)
        return {"format": {"kind": "table"}, "columns": out_cols, "rows": [
            {k: (str(v) if isinstance(v, (decimal.Decimal, dt.date)) else v) for k, v in d.items()} for d in dicts[:limit]],
            "primary_key": self.primary_key(s, t)}

    def total(self, ref, fmt):
        try:
            _c, rows = self.fetch(f"SELECT COUNT(*) FROM {self.fq(ref)}")
            return {"rows": int(rows[0][0])}
        except Exception:  # noqa: BLE001 - totals are optional
            return {}

    def read(self, ref: str, fmt: dict, cursor: dict, batch_rows: int, header=None, column_map=None, seq=0,
             paths=None) -> Iterator[Batch]:
        s, t = self.split(ref)
        pk = self.primary_key(s, t)
        cur = dict(cursor or {})
        done = int(cur.get("rows", 0))
        if len(pk) == 1:
            key = pk[0]
            last = cur.get("last_key")
            while True:
                where = f" WHERE {self.q(key)} > {self.param}" if last is not None else ""
                sql = self.limit_sql(f"SELECT * FROM {self.fq(ref)}{where} ORDER BY {self.q(key)}", batch_rows)
                cols, rows = self.fetch(sql, (last,) if last is not None else ())
                if not rows:
                    return
                ki = cols.index(key)
                start = {"last_key": last, "rows": done}
                out = []
                for r in rows:
                    vals = {(column_map or {}).get(c, c): _jsonable(v) for c, v in zip(cols, r)}
                    out.append(Row(ref=f"{t}:{key}={r[ki]}", rid=str(r[ki]), values=vals))
                last = rows[-1][ki]
                if isinstance(last, (decimal.Decimal,)):
                    last = int(last) if last == int(last) else str(last)
                elif isinstance(last, (dt.date, dt.datetime)):
                    last = last.isoformat()
                done += len(rows)
                yield Batch(out, [], start, {"last_key": last, "rows": done}, rows_pos=done)
        else:
            order = ", ".join(self.q(c) for c in (pk or [])) or "1"
            while True:
                cols, rows = self.fetch(self.limit_sql(f"SELECT * FROM {self.fq(ref)} ORDER BY {order}", batch_rows, done))
                if not rows:
                    return
                out = []
                for i, r in enumerate(rows):
                    n = done + i + 1
                    vals = {(column_map or {}).get(c, c): _jsonable(v) for c, v in zip(cols, r)}
                    rid = "|".join(str(vals[c]) for c in pk) if pk else f"r{n:012d}"
                    out.append(Row(ref=f"{t}:row {n}", rid=rid, values=vals, line=n))
                start = {"rows": done}
                done += len(rows)
                yield Batch(out, [], start, {"rows": done}, rows_pos=done)

    def close(self):
        if self._conn is not None:
            try:
                self._conn.close()
            finally:
                self._conn = None


class MySqlConnector(SqlConnector):
    kind = "mysql"
    quote = "`"

    def connect(self):
        import pymysql

        c = pymysql.connect(
            host=self.cfg.get("host", "127.0.0.1"), port=int(self.cfg.get("port") or 3306),
            user=self.cfg.get("user"), password=self.password or "", database=self.cfg.get("database") or None,
            unix_socket=self.cfg.get("socket") or None, charset="utf8mb4", connect_timeout=10,
            read_timeout=600, cursorclass=pymysql.cursors.SSCursor if self.cfg.get("streaming") else pymysql.cursors.Cursor,
        )
        with c.cursor() as cur:
            # never write to the source; the account should also be read-only
            cur.execute("SET SESSION TRANSACTION READ ONLY")
        return c

    def list_tables(self) -> list[Source]:
        dbs = [self.cfg["database"]] if self.cfg.get("database") else None
        sql = ("SELECT table_schema, table_name, table_rows, data_length FROM information_schema.tables "
               "WHERE table_type = 'BASE TABLE' AND table_schema NOT IN ('mysql','information_schema','performance_schema','sys')")
        params: tuple = ()
        if dbs:
            sql += " AND table_schema = %s"
            params = (dbs[0],)
        _c, rows = self.fetch(sql + " ORDER BY table_schema, table_name", params)
        return [Source(f"{r[0]}.{r[1]}", f"{r[0]}.{r[1]}", "table", int(r[3] or 0), int(r[2] or 0),
                       {"schema": r[0], "rows_estimate_kind": "approximate"}) for r in rows]

    def primary_key(self, schema, table):
        _c, rows = self.fetch(
            "SELECT column_name FROM information_schema.key_column_usage WHERE table_schema=%s AND table_name=%s "
            "AND constraint_name='PRIMARY' ORDER BY ordinal_position", (schema, table))
        return [r[0] for r in rows]


class PostgresConnector(SqlConnector):
    kind = "postgresql"

    def connect(self):
        import psycopg

        c = psycopg.connect(host=self.cfg.get("host", "127.0.0.1"), port=int(self.cfg.get("port") or 5432),
                            user=self.cfg.get("user"), password=self.password or None,
                            dbname=self.cfg.get("database") or "postgres", connect_timeout=10, autocommit=True)
        c.execute("SET default_transaction_read_only = on")
        return c

    def list_tables(self):
        _c, rows = self.fetch(
            "SELECT n.nspname, c.relname, c.reltuples::bigint, pg_total_relation_size(c.oid) FROM pg_class c "
            "JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relkind IN ('r','p') "
            "AND n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg_toast%%' ORDER BY 1, 2")
        return [Source(f"{r[0]}.{r[1]}", f"{r[0]}.{r[1]}", "table", int(r[3] or 0), max(0, int(r[2] or 0)),
                       {"rows_estimate_kind": "approximate"}) for r in rows]

    def primary_key(self, schema, table):
        _c, rows = self.fetch(
            "SELECT a.attname FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey) "
            "WHERE i.indrelid = (quote_ident(%s) || '.' || quote_ident(%s))::regclass AND i.indisprimary ORDER BY array_position(i.indkey, a.attnum)",
            (schema, table))
        return [r[0] for r in rows]


class SqlServerConnector(SqlConnector):
    """Requires `pip install pymssql`. Uses OFFSET/FETCH paging."""
    kind = "sqlserver"
    quote = '"'

    def connect(self):
        import pymssql  # type: ignore

        return pymssql.connect(server=self.cfg.get("host", "127.0.0.1"), port=str(self.cfg.get("port") or 1433),
                               user=self.cfg.get("user"), password=self.password or "",
                               database=self.cfg.get("database") or "master", login_timeout=10, timeout=600)

    def q(self, name):
        return "[" + name.replace("]", "]]") + "]"

    def limit_sql(self, sql, n, offset=None):
        if " ORDER BY " not in sql:
            sql += " ORDER BY (SELECT NULL)"
        return f"{sql} OFFSET {int(offset or 0)} ROWS FETCH NEXT {int(n)} ROWS ONLY"

    def list_tables(self):
        _c, rows = self.fetch("SELECT s.name, t.name, SUM(p.rows) FROM sys.tables t JOIN sys.schemas s ON s.schema_id=t.schema_id "
                              "JOIN sys.partitions p ON p.object_id=t.object_id AND p.index_id IN (0,1) GROUP BY s.name, t.name ORDER BY 1,2")
        return [Source(f"{r[0]}.{r[1]}", f"{r[0]}.{r[1]}", "table", None, int(r[2] or 0)) for r in rows]

    def primary_key(self, schema, table):
        _c, rows = self.fetch(
            "SELECT c.name FROM sys.indexes i JOIN sys.index_columns ic ON ic.object_id=i.object_id AND ic.index_id=i.index_id "
            "JOIN sys.columns c ON c.object_id=ic.object_id AND c.column_id=ic.column_id "
            "WHERE i.is_primary_key=1 AND i.object_id=OBJECT_ID(%s) ORDER BY ic.key_ordinal", (f"{schema}.{table}",))
        return [r[0] for r in rows]
