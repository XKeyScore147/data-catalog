"""File connectors: CSV/TSV (incl. split CSV groups), JSON/JSONL, Parquet.

All readers work from server-side paths inside the configured import roots and keep
memory bounded to one batch. CSV/JSONL cursors are byte offsets (+ line numbers), so a
resumed import seeks straight to the checkpoint.
"""
from __future__ import annotations

import csv
import io
import json
import os
import re
from pathlib import Path
from typing import Iterator

from .. import config
from ..types import infer
from .base import Batch, Connector, Reject, Row, Source, flatten_paths, get_path

csv.field_size_limit(64 * 1024 * 1024)

SNIFF_BYTES = 256 * 1024
MAX_RECORD_BYTES = 16 * 1024 * 1024
DATA_EXT = {".csv", ".tsv", ".txt", ".psv", ".json", ".jsonl", ".ndjson", ".parquet"}


def check_inside_roots(path: str) -> str:
    real = os.path.realpath(path)
    p = config.paths()
    for root in (p["incoming"], p["staging"]):
        r = os.path.realpath(root)
        if real == r or real.startswith(r.rstrip("/") + "/"):
            return real
    raise PermissionError(f"{path} is outside the configured import directories")


def file_kind(path: str) -> str:
    ext = Path(path).suffix.lower()
    if ext in (".jsonl", ".ndjson"):
        return "jsonl"
    if ext == ".json":
        return _sniff_json(path)
    if ext == ".parquet":
        return "parquet"
    return "csv"


# ---------------------------------------------------------------------------------
# JSON flavours: a ".json" file may be an array, one object, JSON Lines (mongoexport's
# default) or documents simply concatenated. MongoDB Extended JSON wrappers are unwrapped.
# ---------------------------------------------------------------------------------
_SNIFF_CACHE: dict = {}
_DECODER = json.JSONDecoder()


def _sniff_json(path: str) -> str:
    """'jsonl' when the file holds one JSON object per line, else 'json'."""
    try:
        st = os.stat(path)
    except OSError:
        return "json"
    key = (path, st.st_mtime_ns, st.st_size)
    if key in _SNIFF_CACHE:
        return _SNIFF_CACHE[key]
    kind = "json"
    with open(path, "rb") as f:
        head = f.read(4096).lstrip(b"\xef\xbb\xbf \t\r\n")
        if head[:1] == b"{":
            f.seek(0)
            line = f.readline(16 * 1024 * 1024)
            if line.endswith(b"\n"):
                try:
                    docs = _decode_line(line)
                    rest = f.read(4096).strip()
                    if docs and all(isinstance(d, dict) for d in docs) and rest[:1] == b"{":
                        kind = "jsonl"
                except ValueError:
                    pass
    _SNIFF_CACHE[key] = kind
    return kind


def _decode_line(raw: bytes) -> list:
    """All JSON values on one line ("{...} {...}" included)."""
    text = raw.decode("utf-8-sig", "strict").strip()
    out, i, n = [], 0, len(text)
    while i < n:
        doc, i = _DECODER.raw_decode(text, i)
        out.append(doc)
        while i < n and text[i] in " \t\r\n,":
            i += 1
    return out


def _ms_to_iso(ms) -> str | None:
    try:
        from datetime import datetime, timezone
        return datetime.fromtimestamp(int(ms) / 1000, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"
    except (ValueError, OverflowError, OSError, TypeError):
        return None


def unwrap_extjson(v):
    """MongoDB Extended JSON (mongoexport) -> plain values: {"$oid": x} -> x, {"$date": ...} -> ISO text, ..."""
    if isinstance(v, list):
        return [unwrap_extjson(x) for x in v]
    if not isinstance(v, dict):
        return v
    if len(v) in (1, 2) and all(isinstance(k, str) and k.startswith("$") for k in v):
        k = next(iter(v))
        x = v[k]
        if k in ("$oid", "$symbol", "$uuid", "$numberDecimal"):
            return str(x)
        if k in ("$numberLong", "$numberInt"):
            try:
                return int(x)
            except (TypeError, ValueError):
                return x
        if k == "$numberDouble":
            try:
                f = float(x)
                return None if f != f or f in (float("inf"), float("-inf")) else f
            except (TypeError, ValueError):
                return x
        if k == "$date":
            if isinstance(x, dict) and "$numberLong" in x:
                return _ms_to_iso(x["$numberLong"])
            if isinstance(x, (int, float)):
                return _ms_to_iso(x)
            return x
        if k == "$binary":
            return x.get("base64") if isinstance(x, dict) else x
        if k == "$timestamp" and isinstance(x, dict):
            return x.get("t")
        if k == "$regularExpression" and isinstance(x, dict):
            return x.get("pattern")
        if k == "$regex":
            return x
        if k in ("$minKey", "$maxKey", "$undefined"):
            return None
    return {k: unwrap_extjson(x) for k, x in v.items()}


# ---------------------------------------------------------------------------------
# File grouping: customers_001.csv ... customers_050.csv -> "Customers"
# ---------------------------------------------------------------------------------
_PART = re.compile(r"(?:[_\-. ]?(?:part|chunk|split|file)?[_\-. ]?\d+)$", re.I)


def group_key(path: str) -> tuple[str, str]:
    p = Path(path)
    stem = p.stem
    if p.suffix.lower() in (".gz",):
        stem = Path(stem).stem
    base = _PART.sub("", stem) or stem
    return base.lower(), p.suffix.lower()


def table_name_from(base: str) -> str:
    words = re.split(r"[_\-. ]+", base.strip())
    return " ".join(w.capitalize() for w in words if w) or "Table"


def suggest_groups(paths: list[str]) -> list[dict]:
    groups: dict[tuple, list[str]] = {}
    for path in sorted(paths, key=_natural_key):
        groups.setdefault(group_key(path), []).append(path)
    out = []
    for (base, ext), files in sorted(groups.items()):
        out.append({"table_name": table_name_from(base), "key": base, "ext": ext, "files": files,
                    "kind": file_kind(files[0])})
    return out


def _natural_key(s: str):
    return [int(t) if t.isdigit() else t.lower() for t in re.split(r"(\d+)", s)]


# ---------------------------------------------------------------------------------
# CSV
# ---------------------------------------------------------------------------------
def _detect_encoding(head: bytes) -> str:
    if head.startswith(b"\xef\xbb\xbf"):
        return "utf-8-sig"
    if head.startswith((b"\xff\xfe", b"\xfe\xff")):
        return "utf-16"
    try:
        head.decode("utf-8")
        return "utf-8"
    except UnicodeDecodeError as e:
        # truncated multibyte char at the end of the sample is fine
        if e.start > len(head) - 4:
            return "utf-8"
        return "cp1252"


def _detect_delimiter(text: str, ext: str) -> str:
    if ext == ".tsv":
        return "\t"
    if ext == ".psv":
        return "|"
    lines = [l for l in text.splitlines()[:50] if l.strip()]
    best, best_score = ",", -1.0
    for d in [",", ";", "\t", "|"]:
        counts = [len(next(csv.reader([l], delimiter=d))) for l in lines[:30]]
        if not counts or max(counts) < 2:
            continue
        mode = max(set(counts), key=counts.count)
        score = counts.count(mode) / len(counts) * 100 + min(mode, 50)
        if score > best_score:
            best, best_score = d, score
    return best


def _looks_like_header(first: list[str], second: list[str] | None) -> bool:
    if not first or len(set(first)) != len(first):
        return False
    if any(re.fullmatch(r"[+-]?\d+([.,]\d+)?", c.strip()) for c in first if c.strip()):
        return False
    if second is None:
        return True
    # header if some column is numeric in data but not in the first row
    return True


class CsvConnector(Connector):
    kind = "csv"

    def discover(self, path: str = "", **_) -> list[Source]:
        path = check_inside_roots(path)
        if os.path.isfile(path):
            return [Source(path, os.path.basename(path), file_kind(path), os.path.getsize(path))]
        out = []
        for root, _dirs, files in os.walk(path):
            for f in files:
                fp = os.path.join(root, f)
                if Path(f).suffix.lower() in DATA_EXT:
                    out.append(Source(fp, os.path.relpath(fp, path), file_kind(fp), os.path.getsize(fp)))
                if len(out) >= 20000:
                    break
        return sorted(out, key=lambda s: _natural_key(s.ref))

    def sniff(self, ref: str) -> dict:
        ref = check_inside_roots(ref)
        with open(ref, "rb") as f:
            head = f.read(SNIFF_BYTES)
        enc = _detect_encoding(head)
        text = head.decode(enc, errors="replace")
        delim = _detect_delimiter(text, Path(ref).suffix.lower())
        rows = list(csv.reader(io.StringIO(text), delimiter=delim))[:3]
        has_header = _looks_like_header(rows[0], rows[1] if len(rows) > 1 else None) if rows else True
        return {"delimiter": delim, "encoding": enc, "has_header": has_header, "quotechar": '"'}

    def _fmt(self, ref: str, fmt: dict | None) -> dict:
        base = self.sniff(ref)
        if fmt:
            base.update({k: v for k, v in fmt.items() if v not in (None, "")})
        if base.get("delimiter") in ("\\t", "tab"):
            base["delimiter"] = "\t"
        return base

    def headers(self, ref: str, fmt: dict | None) -> list[str]:
        fmt = self._fmt(ref, fmt)
        for batch in self._records(ref, fmt, {"offset": 0, "line": 0}, 1, header_only=True):
            return batch
        return []

    def preview(self, ref: str, fmt: dict | None = None, limit: int = 20) -> dict:
        fmt = self._fmt(ref, fmt)
        header = self.headers(ref, fmt)
        rows: list[dict] = []
        rejects = []
        sample_limit = max(limit, 500)
        for b in self.read(ref, fmt, {"offset": 0, "line": 0}, sample_limit, header=header):
            rows = [r.values for r in b.rows]
            rejects = [r.__dict__ for r in b.rejects[:20]]
            break
        cols = []
        for h in header:
            inf = infer([r.get(h) for r in rows[:500]], h)
            cols.append({"source": h, **inf})
        return {"format": fmt, "columns": cols, "rows": rows[:limit], "rejects": rejects,
                "size_bytes": os.path.getsize(ref)}

    def total(self, ref: str, fmt: dict) -> dict:
        return {"bytes": os.path.getsize(ref)}

    # -- low level record reader --------------------------------------------------
    def _records(self, ref, fmt, cursor, n, header_only=False):
        """Yield header (header_only) or lists of (line_no, start_offset, end_offset, text|Reject)."""
        enc = fmt.get("encoding") or "utf-8"
        if enc.lower().replace("_", "-") in ("utf-16", "utf-16le", "utf-16be"):
            raise ValueError("UTF-16 files are transcoded to UTF-8 in staging before import")
        quote = (fmt.get("quotechar") or '"').encode()
        offset = int(cursor.get("offset", 0))
        line_no = int(cursor.get("line", 0))
        with open(ref, "rb", buffering=1024 * 1024) as f:
            f.seek(offset)
            if offset == 0:
                bom = f.read(3)
                if bom != b"\xef\xbb\xbf":
                    f.seek(0)
                offset = f.tell()
            batch = []
            while True:
                start = f.tell()
                raw = f.readline()
                if not raw:
                    break
                line_no += 1
                first_line = line_no
                # quoted fields may contain newlines: keep reading while quotes are unbalanced
                while raw.count(quote) % 2 == 1:
                    more = f.readline()
                    if not more or len(raw) > MAX_RECORD_BYTES:
                        break
                    raw += more
                    line_no += 1
                end = f.tell()
                if raw.strip(b"\r\n") == b"":
                    continue
                try:
                    text = raw.decode(enc.replace("utf-8-sig", "utf-8"))
                except UnicodeDecodeError as e:
                    batch.append((first_line, start, end, Reject(str(first_line), f"invalid {enc} bytes at position {e.start}", raw[:500].decode("latin-1")), line_no))
                    text = None
                if text is not None:
                    if header_only:
                        yield next(csv.reader([text], delimiter=fmt["delimiter"], quotechar=fmt.get("quotechar") or '"'))
                        return
                    batch.append((first_line, start, end, text, line_no))
                if len(batch) >= n:
                    yield batch
                    batch = []
            if batch:
                yield batch

    def read(self, ref: str, fmt: dict, cursor: dict, batch_rows: int, header: list[str] | None = None,
             column_map: dict | None = None, seq: int = 0) -> Iterator[Batch]:
        fmt = self._fmt(ref, fmt)
        has_header = bool(fmt.get("has_header", True))
        if header is None:
            header = self.headers(ref, fmt)
        if not has_header:
            header = [f"column_{i + 1}" for i in range(len(header))]
        names = [(column_map or {}).get(h, h) for h in header]
        width = len(names)
        delim = fmt["delimiter"]
        qc = fmt.get("quotechar") or '"'
        name = os.path.basename(ref)
        cur = dict(cursor or {})
        cur.setdefault("offset", 0)
        cur.setdefault("line", 0)
        skip_header = has_header and int(cur["offset"]) == 0
        # Fixed record count per batch (the header counts as a record of the first batch), so a resumed read
        # produces exactly the same chunk boundaries as the first attempt; chunk dedup tokens rely on that.
        for recs in self._records(ref, fmt, cur, batch_rows):
            start_cursor = dict(cur)
            if skip_header and recs:
                recs = recs[1:]
                skip_header = False
            rows, rejects = [], []
            for line_no, _s, _e, item, _last in recs:
                if isinstance(item, Reject):
                    rejects.append(item)
                    continue
                try:
                    vals = next(csv.reader([item], delimiter=delim, quotechar=qc, strict=True))
                except (csv.Error, StopIteration) as e:
                    rejects.append(Reject(str(line_no), f"malformed CSV: {e}", item[:500]))
                    continue
                if len(vals) != width:
                    rejects.append(Reject(str(line_no), f"expected {width} fields, got {len(vals)}", item[:500]))
                    continue
                rows.append(Row(ref=f"{name}:{line_no}", rid=f"{seq:03d}-{line_no:09d}", values=dict(zip(names, vals)), line=line_no))
            last = recs[-1] if recs else None
            if last is not None:
                cur = {"offset": last[2], "line": last[4]}
            yield Batch(rows, rejects, start_cursor, dict(cur), bytes_pos=cur["offset"])


# ---------------------------------------------------------------------------------
# JSON Lines / JSON array
# ---------------------------------------------------------------------------------
class JsonConnector(Connector):
    kind = "json"

    def discover(self, path: str = "", **_):
        return CsvConnector().discover(path=path)

    def _iter_docs(self, ref: str, cursor: dict):
        """Yield (doc|Reject, line_no/index, end_offset)."""
        if file_kind(ref) == "jsonl":
            with open(ref, "rb", buffering=1024 * 1024) as f:
                line = 0
                for raw in f:
                    line += 1
                    if not raw.strip():
                        continue
                    try:
                        for doc in _decode_line(raw):
                            yield unwrap_extjson(doc), line, None
                    except ValueError as e:
                        yield Reject(str(line), f"invalid JSON: {e}", raw[:500].decode("utf-8", "replace")), line, None
            return
        # JSON array (or object with a list): streamed with ijson when available
        try:
            import ijson  # type: ignore
        except ImportError:  # pragma: no cover
            ijson = None
        start = int(cursor.get("index", 0))
        with open(ref, "rb") as f:
            head = f.read(4096).lstrip(b"\xef\xbb\xbf \t\r\n")
            f.seek(0)
            f.seek(3 if f.read(3) == b"\xef\xbb\xbf" else 0)
            if head[:1] == b"[":
                if ijson is not None:
                    items = ijson.items(f, "item", use_float=True)
                else:
                    items = json.load(f)
            else:
                items = self._top_level_docs(f, ijson)
            for i, doc in enumerate(items):
                if i < start:
                    continue
                yield unwrap_extjson(doc), i + 1, None

    @staticmethod
    def _top_level_docs(f, ijson):
        """Concatenated documents ({..}{..} / {..}\\n{..}), or one object (its first list of objects, if any)."""
        if ijson is not None:
            values = ijson.items(f, "", multiple_values=True, use_float=True)
        else:
            text = f.read().decode("utf-8", "strict")
            values = _decode_line(text.encode())
        it = iter(values)
        first = next(it, None)
        if first is None:
            return
        second = next(it, None)
        if second is None:   # a single object: {"data": [ {...}, ... ]} -> its records
            if isinstance(first, dict):
                inner = next((v for v in first.values() if isinstance(v, list) and v and isinstance(v[0], dict)), None)
                if inner is not None:
                    yield from inner
                    return
            yield first
            return
        yield first
        yield second
        yield from it

    def preview(self, ref: str, fmt: dict | None = None, limit: int = 20) -> dict:
        ref = check_inside_roots(ref)
        docs = []
        for doc, _n, _ in self._iter_docs(ref, {}):
            if isinstance(doc, Reject):
                continue
            docs.append(doc)
            if len(docs) >= 200:
                break
        paths: dict = {}
        for d in docs:
            flatten_paths(d, out=paths)
        cols = [{"source": p, **infer([get_path(d, p) for d in docs], p)} for p in paths]
        return {"format": {"kind": file_kind(ref)}, "columns": cols, "rows": [
            {p: get_path(d, p) for p in paths} for d in docs[:limit]], "nested": True,
            "size_bytes": os.path.getsize(ref)}

    def total(self, ref, fmt):
        return {"bytes": os.path.getsize(ref)}

    def read(self, ref, fmt, cursor, batch_rows, header=None, column_map=None, seq=0, paths=None):
        name = os.path.basename(ref)
        cur = dict(cursor or {})
        if file_kind(ref) == "jsonl":
            # byte-offset cursor for JSONL
            with open(ref, "rb", buffering=1024 * 1024) as f:
                f.seek(int(cur.get("offset", 0)))
                line = int(cur.get("line", 0))
                while True:
                    start_cursor = {"offset": f.tell(), "line": line}
                    rows, rejects = [], []
                    while len(rows) + len(rejects) < batch_rows:
                        raw = f.readline()
                        if not raw:
                            break
                        line += 1
                        if not raw.strip():
                            continue
                        try:
                            docs = _decode_line(raw)
                        except ValueError as e:
                            rejects.append(Reject(str(line), f"invalid JSON: {e}", raw[:500].decode("utf-8", "replace")))
                            continue
                        for k, doc in enumerate(docs):
                            rows.append(self._row(unwrap_extjson(doc), name, line, seq, paths, sub=k))
                    if not rows and not rejects:
                        return
                    end = {"offset": f.tell(), "line": line}
                    yield Batch(rows, rejects, start_cursor, end, bytes_pos=end["offset"])
        else:
            idx = int(cur.get("index", 0))
            rows, rejects, start_idx = [], [], idx
            for doc, n, _ in self._iter_docs(ref, {"index": idx}):
                rows.append(self._row(doc, name, n, seq, paths))
                idx = n
                if len(rows) >= batch_rows:
                    yield Batch(rows, rejects, {"index": start_idx}, {"index": idx}, rows_pos=idx)
                    rows, start_idx = [], idx
            if rows:
                yield Batch(rows, rejects, {"index": start_idx}, {"index": idx}, rows_pos=idx)

    @staticmethod
    def _row(doc, name, n, seq, paths, sub=0):
        vals = {p: get_path(doc, p) for p in paths} if paths else flatten_paths(doc)
        vals["__doc__"] = doc
        tail = f".{sub}" if sub else ""   # several documents on one line
        return Row(ref=f"{name}:{n}{tail}", rid=f"{seq:03d}-{n:09d}{tail}", values=vals, line=n)


# ---------------------------------------------------------------------------------
# Parquet
# ---------------------------------------------------------------------------------
class ParquetConnector(Connector):
    kind = "parquet"

    def discover(self, path: str = "", **_):
        return CsvConnector().discover(path=path)

    def preview(self, ref, fmt=None, limit=20):
        import pyarrow.parquet as pq

        ref = check_inside_roots(ref)
        pf = pq.ParquetFile(ref)
        batch = next(pf.iter_batches(batch_size=200), None)
        rows = batch.to_pylist() if batch is not None else []
        cols = []
        for field in pf.schema_arrow:
            t = str(field.type)
            inferred = infer([r.get(field.name) for r in rows], field.name)
            if t.startswith(("int", "uint")):
                inferred["type"] = "Int64"
            elif t.startswith(("double", "float")):
                inferred["type"] = "Float64"
            elif t.startswith("decimal"):
                inferred["type"] = "Decimal"
            elif t.startswith("date32"):
                inferred["type"] = "Date"
            elif t.startswith("timestamp"):
                inferred["type"] = "DateTime"
            elif t == "bool":
                inferred["type"] = "Bool"
            elif t.startswith(("struct", "list", "map")):
                inferred["type"] = "JSON"
            cols.append({"source": field.name, "arrow_type": t, **inferred})
        return {"format": {"kind": "parquet"}, "columns": cols, "rows": rows[:limit],
                "rows_total": pf.metadata.num_rows, "size_bytes": os.path.getsize(ref)}

    def total(self, ref, fmt):
        import pyarrow.parquet as pq

        return {"rows": pq.ParquetFile(ref).metadata.num_rows}

    def read(self, ref, fmt, cursor, batch_rows, header=None, column_map=None, seq=0, paths=None):
        import pyarrow.parquet as pq

        pf = pq.ParquetFile(ref)
        start = int((cursor or {}).get("row", 0))
        name = os.path.basename(ref)
        # skip whole row groups before the cursor, then rows within the group
        pos = 0
        groups = []
        for g in range(pf.num_row_groups):
            n = pf.metadata.row_group(g).num_rows
            if pos + n > start:
                groups.append(g)
            else:
                pos += n
        row_no = pos
        pending: list = []
        for b in pf.iter_batches(batch_size=batch_rows, row_groups=groups or [], columns=None):
            for rec in b.to_pylist():
                row_no += 1
                if row_no <= start:
                    continue
                vals = {(column_map or {}).get(k, k): v for k, v in rec.items()}
                pending.append(Row(ref=f"{name}:row {row_no}", rid=f"{seq:03d}-{row_no:09d}", values=vals, line=row_no))
                if len(pending) >= batch_rows:
                    yield Batch(pending, [], {"row": row_no - len(pending)}, {"row": row_no}, rows_pos=row_no)
                    pending = []
        if pending:
            yield Batch(pending, [], {"row": row_no - len(pending)}, {"row": row_no}, rows_pos=row_no)
