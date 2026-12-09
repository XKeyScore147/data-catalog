"""Bounded, synchronous helper commands used by the PHP portal for the import wizard.

    echo '{"path": "/data/incoming/x.csv"}' | python -m catalog_worker.cli preview

Every command reads a JSON object on stdin and prints one JSON object. They only read
small samples (headers, first rows, archive directories) so they return in well under a
second for any file size; all real work happens in background jobs.
"""
from __future__ import annotations

import datetime as dt
import decimal
import json
import os
import sys

from . import archives, db, dumps
from .connectors import CsvConnector, for_connection, for_file
from .connectors.files import check_inside_roots, suggest_groups


def _conn_row(cid: int) -> dict:
    conn = db.connect()
    try:
        row = db.one(conn, "SELECT * FROM connections WHERE id = %s", (cid,))
        if not row:
            raise ValueError("connection not found")
        return row
    finally:
        conn.close()


def cmd_discover(a: dict) -> dict:
    if a.get("connection_id"):
        c = for_connection(_conn_row(int(a["connection_id"])))
        try:
            return {"sources": [s.to_dict() for s in c.discover()]}
        finally:
            c.close()
    return {"sources": [s.to_dict() for s in CsvConnector().discover(path=a["path"])]}


def cmd_test_connection(a: dict) -> dict:
    c = for_connection(_conn_row(int(a["connection_id"])))
    try:
        n = len(c.discover())
        return {"ok": True, "sources": n}
    finally:
        c.close()


def cmd_preview(a: dict) -> dict:
    limit = min(int(a.get("limit", 20)), 100)
    if a.get("connection_id"):
        c = for_connection(_conn_row(int(a["connection_id"])))
        try:
            return c.preview(a["ref"], None, limit)
        finally:
            c.close()
    path = check_inside_roots(a["path"])
    return for_file(path).preview(path, a.get("format") or None, limit)


def cmd_groups(a: dict) -> dict:
    paths = [check_inside_roots(p) for p in a["paths"]]
    return {"groups": suggest_groups(paths)}


def cmd_validate_group(a: dict) -> dict:
    """Compare every file's header against the group's expected source columns."""
    expected = a.get("columns") or []
    fmt = a.get("format") or {}
    files = []
    ok = True
    for p in a["files"]:
        path = check_inside_roots(p)
        conn = for_file(path)
        if conn.kind != "csv":
            cols = [c["source"] for c in conn.preview(path, None, 1)["columns"]]
        else:
            cols = conn.headers(path, fmt)
            if not fmt.get("has_header", True):
                cols = [f"column_{i + 1}" for i in range(len(cols))]
        missing = [c for c in expected if c not in cols]
        extra = [c for c in cols if c not in expected]
        status = "ok" if not missing and not extra else "mismatch"
        ok = ok and status == "ok"
        files.append({"path": path, "name": os.path.basename(path), "size_bytes": os.path.getsize(path),
                      "headers": cols, "missing": missing, "extra": extra, "status": status})
    return {"ok": ok, "files": files}


def cmd_inspect_archives(a: dict) -> dict:
    return archives.inspect([check_inside_roots(p) for p in a["paths"]])


def cmd_detect_dump(a: dict) -> dict:
    return dumps.detect(check_inside_roots(a["path"]))


def cmd_whatsapp_test(a: dict) -> dict:
    """Send a test notification to every configured recipient (Settings → WhatsApp)."""
    from . import notify
    conn = db.connect()
    try:
        text = "✅ Data Catalog test message: WhatsApp notifications are working."
        return {"results": notify.send(conn, ["Test database", "completed", "1,234", "0", "5s"], text, force=True)}
    finally:
        conn.close()


COMMANDS = {k[4:]: v for k, v in globals().items() if k.startswith("cmd_")}


def _default(o):
    if isinstance(o, (dt.date, dt.datetime)):
        return o.isoformat()
    if isinstance(o, decimal.Decimal):
        return str(o)
    if isinstance(o, bytes):
        return o.hex()
    return str(o)


def main() -> int:
    if len(sys.argv) < 2 or sys.argv[1] not in COMMANDS:
        print(json.dumps({"error": f"usage: cli <{'|'.join(COMMANDS)}>"}))
        return 2
    try:
        args = json.loads(sys.stdin.read() or "{}")
        out = COMMANDS[sys.argv[1]](args)
        print(json.dumps(out, default=_default, ensure_ascii=False))
        return 0
    except PermissionError as e:
        print(json.dumps({"error": str(e), "status": 403}))
    except FileNotFoundError as e:
        print(json.dumps({"error": str(e), "status": 404}))
    except Exception as e:  # noqa: BLE001
        print(json.dumps({"error": f"{type(e).__name__}: {e}", "status": 422}))
    return 1


if __name__ == "__main__":
    sys.exit(main())
