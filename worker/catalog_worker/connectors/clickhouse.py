"""ClickHouse source: tables in other databases on the portal's own ClickHouse server.

Used for data that is already in ClickHouse (for example a table attached from a copied data
directory). The portal's ClickHouse account must be allowed to read the database:
CH_IMPORT_DATABASES in .env, applied by the installer.

Rows are not pulled through Python: the importer copies them with INSERT ... SELECT inside
ClickHouse and builds the lookup index there too (see importer._ingest_clickhouse), which is
orders of magnitude faster for tables with hundreds of millions of rows.
"""
from __future__ import annotations

import re

from .. import ch
from ..types import infer
from .base import Connector, Source

HIDDEN_DBS = {"system", "information_schema", "INFORMATION_SCHEMA"}
_IDENT = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
_NUMERIC = re.compile(r"^(U?Int\d+|Float\d+|Decimal.*)$")


class ClickHouseConnector(Connector):
    kind = "clickhouse"

    def __init__(self, config: dict, _secret=None):
        self.cfg = config or {}

    def split(self, ref: str) -> tuple[str, str]:
        dbn, _, tbl = ref.partition(".")
        if not (_IDENT.match(dbn) and _IDENT.match(tbl)):
            raise ValueError(f"invalid ClickHouse table reference {ref!r}")
        if dbn in HIDDEN_DBS or dbn == ch.db():
            raise ValueError("the portal's own and system databases cannot be imported from")
        if self.cfg.get("database") and dbn != self.cfg["database"]:
            raise ValueError(f"this connection only covers database {self.cfg['database']}")
        return dbn, tbl

    def fq(self, ref: str) -> str:
        d, t = self.split(ref)
        return f"{ch.ident(d)}.{ch.ident(t)}"

    def discover(self, **_) -> list[Source]:
        params = {"own": ch.db()}
        sql = ("SELECT database, name, total_rows, total_bytes, engine FROM system.tables "
               "WHERE database NOT IN ('system','information_schema','INFORMATION_SCHEMA') AND database != {own:String} "
               "AND engine LIKE '%MergeTree%'")
        if self.cfg.get("database"):
            sql += " AND database = {db:String}"
            params["db"] = self.cfg["database"]
        rows = ch.client().query(sql + " ORDER BY database, name", parameters=params).result_rows
        return [Source(f"{r[0]}.{r[1]}", f"{r[0]}.{r[1]}", "table", int(r[3] or 0), int(r[2] or 0),
                       {"schema": r[0], "engine": r[4]}) for r in rows]

    def source_columns(self, ref: str) -> dict:
        """Readable columns and their ClickHouse types (MATERIALIZED/ALIAS columns are included)."""
        d, t = self.split(ref)
        rows = ch.client().query("SELECT name, type FROM system.columns WHERE database = {d:String} AND table = {t:String} "
                                 "ORDER BY position", parameters={"d": d, "t": t}).result_rows
        return {r[0]: r[1] for r in rows}

    def preview(self, ref: str, fmt=None, limit: int = 20) -> dict:
        types = self.source_columns(ref)
        names = list(types)
        sel = ", ".join(ch.ident(n) for n in names)
        rows = ch.client().query(f"SELECT {sel} FROM {self.fq(ref)} LIMIT 200").result_rows
        dicts = [{n: (v if isinstance(v, (int, float, str)) or v is None else str(v)) for n, v in zip(names, r)} for r in rows]
        cols = []
        for n in names:
            col = {"source": n, **infer([d[n] for d in dicts], n)}
            if col.get("search") and "domain" in n.lower():
                col["search"] = None        # e.g. email_domain: a domain is not an email address
            base = re.sub(r"^(Nullable|LowCardinality)\((.*)\)$", r"\2", re.sub(r"^LowCardinality\((.*)\)$", r"\1", types[n]))
            if col.get("search") is None:
                if re.match(r"^U?Int\d+$", base):
                    col["type"] = "Int64"
                elif base.startswith("Float"):
                    col["type"] = "Float64"
                elif base.startswith("Decimal"):
                    col["type"] = "Decimal"
                elif base.startswith("Date") and not base.startswith("DateTime"):
                    col["type"], col["format"] = "Date", "%Y-%m-%d"
                elif base.startswith("DateTime"):
                    col["type"], col["format"] = "DateTime", "%Y-%m-%d %H:%M:%S"
                elif base == "Bool":
                    col["type"] = "Bool"
                elif base in ("String", "UUID") or base.startswith("FixedString") or base.startswith("Enum"):
                    col["type"] = "String"
                    col.pop("format", None)
            cols.append(col)
        return {"format": {"kind": "table"}, "columns": cols, "rows": dicts[:limit], "primary_key": []}

    def headers(self, ref, fmt=None):
        return list(self.source_columns(ref))

    def total(self, ref, fmt=None):
        return {"rows": int(ch.client().command(f"SELECT count() FROM {self.fq(ref)}"))}

    def read(self, *a, **k):
        raise RuntimeError("ClickHouse sources are copied inside ClickHouse by the importer, not read row by row")

    def test(self) -> dict:
        n = len(self.discover())
        return {"ok": True, "message": f"Connected. {n} importable table(s) visible to the portal."}

    def close(self):
        pass
