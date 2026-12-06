"""MongoDB connector: collections, document previews with nested paths, resumable _id cursor.

The full document is preserved (exposed as the JSON column "document"); selected nested
paths such as contact.mobile become analytics/search columns.
"""
from __future__ import annotations

import datetime as dt
from typing import Iterator

from ..types import infer
from .base import Batch, Connector, Row, Source, flatten_paths, get_path


def _plain(v):
    """BSON -> JSON-friendly python values."""
    try:
        from bson import ObjectId, Decimal128  # type: ignore
    except ImportError:  # pragma: no cover
        ObjectId = Decimal128 = ()  # type: ignore
    if isinstance(v, dict):
        return {k: _plain(x) for k, x in v.items()}
    if isinstance(v, list):
        return [_plain(x) for x in v]
    if ObjectId and isinstance(v, ObjectId):
        return str(v)
    if Decimal128 and isinstance(v, Decimal128):
        return str(v.to_decimal())
    if isinstance(v, bytes):
        return v.hex()
    if isinstance(v, dt.datetime):
        return v.isoformat()
    return v


class MongoConnector(Connector):
    kind = "mongodb"

    def __init__(self, config: dict, password: str | None):
        import pymongo

        uri = password or config.get("uri")  # the URI (with credentials) is stored encrypted
        self.client = pymongo.MongoClient(uri, serverSelectionTimeoutMS=10000, readPreference="secondaryPreferred")
        self.default_db = config.get("database")

    def _coll(self, ref: str):
        db, _, coll = ref.partition(".")
        return self.client[db][coll]

    def discover(self, **_) -> list[Source]:
        out = []
        dbs = [self.default_db] if self.default_db else [d for d in self.client.list_database_names() if d not in ("admin", "local", "config")]
        for d in dbs:
            for c in sorted(self.client[d].list_collection_names()):
                if c.startswith("system."):
                    continue
                try:
                    est = self.client[d][c].estimated_document_count()
                except Exception:  # noqa: BLE001
                    est = None
                out.append(Source(f"{d}.{c}", f"{d}.{c}", "collection", None, est, {"rows_estimate_kind": "approximate"}))
        return out

    def preview(self, ref, fmt=None, limit=20):
        docs = [_plain(d) for d in self._coll(ref).find({}, limit=200).sort("_id", 1)]
        paths: dict = {}
        for d in docs:
            flatten_paths(d, out=paths)
        cols = [{"source": p, **infer([get_path(d, p) for d in docs], p)} for p in paths]
        return {"format": {"kind": "collection"}, "columns": cols, "nested": True,
                "rows": [{p: get_path(d, p) for p in paths} for d in docs[:limit]]}

    def total(self, ref, fmt):
        try:
            return {"rows": self._coll(ref).estimated_document_count(), "approximate": True}
        except Exception:  # noqa: BLE001
            return {}

    def read(self, ref, fmt, cursor, batch_rows, header=None, column_map=None, seq=0, paths=None) -> Iterator[Batch]:
        from bson import ObjectId  # type: ignore

        coll = self._coll(ref)
        cur = dict(cursor or {})
        last = cur.get("last_id")
        done = int(cur.get("rows", 0))
        name = ref.partition(".")[2]
        while True:
            q = {}
            if last is not None:
                lid = ObjectId(last["v"]) if last.get("t") == "oid" else last["v"]
                q = {"_id": {"$gt": lid}}
            docs = list(coll.find(q).sort("_id", 1).limit(batch_rows))
            if not docs:
                return
            start = {"last_id": last, "rows": done}
            rows = []
            for d in docs:
                p = _plain(d)
                vals = {k: get_path(p, k) for k in paths} if paths else flatten_paths(p)
                vals["__doc__"] = p
                rows.append(Row(ref=f"{name}:_id={p['_id']}", rid=str(p["_id"]), values=vals))
            lid = docs[-1]["_id"]
            last = {"t": "oid", "v": str(lid)} if isinstance(lid, ObjectId) else {"t": "raw", "v": lid}
            done += len(docs)
            yield Batch(rows, [], start, {"last_id": last, "rows": done}, rows_pos=done)

    def close(self):
        self.client.close()
