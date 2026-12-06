"""Column type inference (preview) and value casting (ingestion)."""
from __future__ import annotations

import datetime as dt
import json
import re
from decimal import Decimal, InvalidOperation

TYPES = ["String", "Int64", "Float64", "Decimal", "Date", "DateTime", "Bool", "JSON"]

_INT = re.compile(r"^[+-]?\d{1,18}$")
_FLOAT = re.compile(r"^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$")
_DATE_FORMATS = ["%Y-%m-%d", "%Y/%m/%d", "%d-%m-%Y", "%d/%m/%Y", "%m/%d/%Y", "%d.%m.%Y", "%Y%m%d"]
_DT_FORMATS = ["%Y-%m-%d %H:%M:%S", "%Y-%m-%dT%H:%M:%S", "%Y-%m-%d %H:%M", "%Y-%m-%dT%H:%M",
               "%Y-%m-%d %H:%M:%S.%f", "%Y-%m-%dT%H:%M:%S.%f", "%d/%m/%Y %H:%M:%S", "%d/%m/%Y %H:%M",
               "%m/%d/%Y %H:%M:%S", "%Y-%m-%dT%H:%M:%SZ", "%Y-%m-%dT%H:%M:%S.%fZ"]
_BOOL_T = {"true", "t", "yes", "y", "1"}
_BOOL_F = {"false", "f", "no", "n", "0"}

MOBILE_NAMES = re.compile(r"(mobile|phone|msisdn|cell|contact_?no|whatsapp|tel)", re.I)
EMAIL_NAMES = re.compile(r"(e[-_ ]?mail|mail_?id)", re.I)


class CastError(ValueError):
    pass


def safe_col(name: str, used: set[str]) -> str:
    base = re.sub(r"[^a-z0-9]+", "_", str(name).strip().lower()).strip("_") or "column"
    if base[0].isdigit():
        base = "c_" + base
    base = base[:60]
    if base.startswith("_"):
        base = "c" + base
    col, n = base, 2
    while col in used:
        col = f"{base}_{n}"
        n += 1
    used.add(col)
    return col


def _try_formats(v: str, formats) -> str | None:
    for f in formats:
        try:
            dt.datetime.strptime(v, f)
            return f
        except ValueError:
            continue
    return None


def infer(values: list, name: str = "") -> dict:
    """Infer a column type from sample values. Returns {type, format?, search?}."""
    vals = [v for v in values if v is not None and str(v).strip() != ""]
    out: dict = {"type": "String"}
    if vals:
        sv = [str(v).strip() for v in vals]
        if all(isinstance(v, (dict, list)) for v in vals):
            out["type"] = "JSON"
        elif all(isinstance(v, bool) for v in vals) or all(s.lower() in ("true", "false") for s in sv):
            out["type"] = "Bool"
        elif all(_INT.match(s) for s in sv) and not any(len(s) > 1 and s[0] == "0" for s in sv) \
                and not MOBILE_NAMES.search(name):
            out["type"] = "Int64"
        elif all(_FLOAT.match(s) for s in sv) and not MOBILE_NAMES.search(name):
            out["type"] = "Float64"
        else:
            f = _try_formats(sv[0], _DATE_FORMATS)
            if f and all(_try_formats(s, [f]) for s in sv):
                out = {"type": "Date", "format": f}
            else:
                f = _try_formats(sv[0], _DT_FORMATS)
                if f and all(_try_formats(s, [f]) for s in sv):
                    out = {"type": "DateTime", "format": f}
    # search role suggestion (by name, then by values)
    if EMAIL_NAMES.search(name) or (vals and sum("@" in str(v) for v in vals) >= 0.8 * len(vals)):
        out["search"] = "email"
    elif MOBILE_NAMES.search(name):
        out["search"] = "mobile"
    return out


def make_caster(col: dict):
    """Return f(value) -> python value for clickhouse-connect, raising CastError."""
    t = col["type"]
    fmt = col.get("format")

    def blank(v):
        return v is None or (isinstance(v, str) and v.strip() == "")

    if t == "String":
        def c(v):
            if v is None:
                return None
            if isinstance(v, (dict, list)):
                return json.dumps(v, default=str, ensure_ascii=False)
            if isinstance(v, bytes):
                return v.decode("utf-8", "replace")
            return str(v)
        return c
    if t == "JSON":
        def c(v):
            if v is None:
                return None
            if isinstance(v, str):
                return v
            return json.dumps(v, default=str, ensure_ascii=False)
        return c
    if t == "Int64":
        def c(v):
            if blank(v):
                return None
            if isinstance(v, bool):
                return int(v)
            if isinstance(v, int):
                return v
            s = str(v).strip().replace(",", "")
            if _INT.match(s):
                return int(s)
            if re.fullmatch(r"[+-]?\d+\.0+", s):
                return int(float(s))
            raise CastError(f"invalid integer {str(v)[:40]!r}")
        return c
    if t in ("Float64", "Decimal"):
        def c(v):
            if blank(v):
                return None
            if isinstance(v, (int, float, Decimal)) and not isinstance(v, bool):
                return Decimal(str(v)) if t == "Decimal" else float(v)
            s = str(v).strip().replace(",", "")
            try:
                return Decimal(s) if t == "Decimal" else float(s)
            except (ValueError, InvalidOperation):
                raise CastError(f"invalid number {str(v)[:40]!r}")
        return c
    if t == "Bool":
        def c(v):
            if blank(v):
                return None
            if isinstance(v, bool):
                return v
            s = str(v).strip().lower()
            if s in _BOOL_T:
                return True
            if s in _BOOL_F:
                return False
            raise CastError(f"invalid boolean {str(v)[:40]!r}")
        return c
    if t == "Date":
        formats = [fmt] if fmt else _DATE_FORMATS

        def c(v):
            if blank(v):
                return None
            if isinstance(v, dt.datetime):
                return v.date()
            if isinstance(v, dt.date):
                return v
            s = str(v).strip()
            for f in formats:
                try:
                    return dt.datetime.strptime(s, f).date()
                except ValueError:
                    pass
            # tolerate a time part on date columns
            try:
                return dt.datetime.fromisoformat(s).date()
            except ValueError:
                raise CastError(f"invalid date {s[:40]!r}" + (f" (expected {fmt})" if fmt else ""))
        return c
    if t == "DateTime":
        formats = [fmt] if fmt else _DT_FORMATS

        def c(v):
            if blank(v):
                return None
            if isinstance(v, dt.datetime):
                return v.replace(tzinfo=None) if v.tzinfo is None else v.astimezone(dt.timezone.utc).replace(tzinfo=None)
            if isinstance(v, dt.date):
                return dt.datetime(v.year, v.month, v.day)
            s = str(v).strip()
            for f in formats:
                try:
                    return dt.datetime.strptime(s, f)
                except ValueError:
                    pass
            try:
                d = dt.datetime.fromisoformat(s.replace("Z", "+00:00"))
                return d if d.tzinfo is None else d.astimezone(dt.timezone.utc).replace(tzinfo=None)
            except ValueError:
                pass
            if re.fullmatch(r"\d{4}-\d{2}-\d{2}", s):
                return dt.datetime.fromisoformat(s)
            raise CastError(f"invalid datetime {s[:40]!r}")
        return c
    raise ValueError(f"unknown type {t}")
