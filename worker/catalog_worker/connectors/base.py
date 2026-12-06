"""Common import interface implemented by every source connector.

    discover(**opts)            -> list of sources   [{ref, name, kind, size_bytes?, rows_estimate?}]
    preview(ref, fmt, limit)    -> {format, columns:[{source, type, format?, search?}], rows:[{source: value}]}
    headers(ref, fmt)           -> list of source column names (used to validate file groups)
    read(ref, fmt, cursor, n)   -> iterator of Batch, bounded memory (n rows per batch)

A Batch carries the cursor where the *next* batch starts, so the importer can checkpoint
after each committed chunk and resume exactly there. Reading the same source from the same
cursor must yield the same batches (deterministic), which makes chunk retries idempotent.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from typing import Iterator


@dataclass
class Row:
    ref: str            # human reference: line number / primary key / _id
    rid: str            # stable record id within the table
    values: dict        # source column name -> raw value
    line: int = 0


@dataclass
class Reject:
    ref: str
    reason: str
    raw: str | None = None


@dataclass
class Batch:
    rows: list[Row]
    rejects: list[Reject]
    start_cursor: dict
    end_cursor: dict
    bytes_pos: int | None = None     # bytes consumed so far (files) for progress
    rows_pos: int | None = None


@dataclass
class Source:
    ref: str
    name: str
    kind: str
    size_bytes: int | None = None
    rows_estimate: int | None = None
    extra: dict = field(default_factory=dict)

    def to_dict(self) -> dict:
        d = {"ref": self.ref, "name": self.name, "kind": self.kind}
        if self.size_bytes is not None:
            d["size_bytes"] = self.size_bytes
        if self.rows_estimate is not None:
            d["rows_estimate"] = self.rows_estimate
        d.update(self.extra)
        return d


class Connector:
    kind = "base"

    def discover(self, **opts) -> list[Source]:
        raise NotImplementedError

    def preview(self, ref: str, fmt: dict | None = None, limit: int = 20) -> dict:
        raise NotImplementedError

    def headers(self, ref: str, fmt: dict) -> list[str]:
        return [c["source"] for c in self.preview(ref, fmt, limit=1)["columns"]]

    def read(self, ref: str, fmt: dict, cursor: dict, batch_rows: int) -> Iterator[Batch]:
        raise NotImplementedError

    def total(self, ref: str, fmt: dict) -> dict:
        """Known totals for progress: {'bytes': n} or {'rows': n} or {}."""
        return {}

    def close(self) -> None:
        pass


def get_path(doc, path: str):
    """Resolve a dotted path (contact.mobile, items.0.sku) in nested dicts/lists."""
    cur = doc
    for part in path.split("."):
        if isinstance(cur, dict):
            if part not in cur:
                return None
            cur = cur[part]
        elif isinstance(cur, list) and part.isdigit() and int(part) < len(cur):
            cur = cur[int(part)]
        else:
            return None
    return cur


def flatten_paths(doc, prefix: str = "", out: dict | None = None, depth: int = 0, max_depth: int = 6) -> dict:
    """Leaf paths of a nested document -> sample value. Lists of scalars are kept as one value."""
    out = {} if out is None else out
    if isinstance(doc, dict) and depth < max_depth:
        for k, v in doc.items():
            p = f"{prefix}.{k}" if prefix else str(k)
            if isinstance(v, dict) and v:
                flatten_paths(v, p, out, depth + 1, max_depth)
            elif isinstance(v, list) and v and isinstance(v[0], dict):
                out.setdefault(p, v)                 # expose the array as JSON
                flatten_paths(v[0], p + ".0", out, depth + 1, max_depth)
            else:
                out.setdefault(p, v)
    return out
