"""Remove the stored data of a deleted database.

The portal deletes the database's catalog rows first (so it disappears from every list, search and
API at once) and queues this job with what is left to remove: its ClickHouse tables, its rows in the
lookup index, and its export files. Every step is idempotent, so a retry simply continues.
"""
from __future__ import annotations

import os
import re

from .. import ch, config

_TABLE = re.compile(r"^t\d+_v\d+$")


def run(ctx) -> dict:
    p = ctx.payload
    name = p.get("name") or p.get("database_id")
    tables = [t for t in p.get("ch_tables", []) if _TABLE.match(t or "")]
    table_ids = [int(t) for t in p.get("table_ids", [])]
    dropped = 0
    for t in tables:
        ch.client().command(f"DROP TABLE IF EXISTS {ch.table(t)}")
        dropped += 1
    ctx.log(f"{name}: dropped {dropped} ClickHouse table(s)")
    if table_ids:
        ch.client().command(f"DELETE FROM {ch.table('lookup_index')} WHERE table_id IN ({','.join(map(str, table_ids))})",
                            settings={"mutations_sync": 0, "lightweight_deletes_sync": 0})
        ctx.log(f"{name}: removed search entries of {len(table_ids)} table(s)")
    exports_root = os.path.realpath(config.paths()["exports"])
    removed = 0
    for f in p.get("files", []):
        real = os.path.realpath(f or "")
        if real.startswith(exports_root.rstrip("/") + "/") and os.path.isfile(real):
            os.remove(real)
            removed += 1
    if removed:
        ctx.log(f"{name}: removed {removed} export file(s)")
    return {"database_id": p.get("database_id"), "tables_dropped": dropped, "export_files_removed": removed}
