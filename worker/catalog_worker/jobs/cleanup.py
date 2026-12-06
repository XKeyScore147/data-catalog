"""Drop physical tables and lookup rows no longer referenced by any retained version.

Retention: the published version, any staging/ready versions, and the (version_retention - 1)
superseded versions that were live most recently are kept (rollback targets). "Most recently live" is
ordered by published_at, which every publish/rollback refreshes, not by version number: after a rollback
from v3 to v1 followed by v4, the rollback target is v1, not the never-restored v3.
"""
from __future__ import annotations

import os
import shutil
import time

from .. import ch, config, db


def run(ctx) -> dict:
    conn = ctx.conn
    if ctx.payload.get("stop_restore_job"):
        from .restore import stop_instance

        path = stop_instance(conn, int(ctx.payload["stop_restore_job"]))
        ctx.log(f"Stopped staging instance and removed {path}")
        return {"stopped": int(ctx.payload["stop_restore_job"])}
    database_id = ctx.payload.get("database_id")
    retention = 2
    r = db.one(conn, "SELECT value FROM settings WHERE key = 'version_retention'")
    if r and r["value"]:
        retention = max(1, int(r["value"]))
    dbs = [database_id] if database_id else [x["id"] for x in db.all(conn, "SELECT id FROM catalog_databases")]
    dropped_tables, dropped_versions = 0, 0
    for d in dbs:
        versions = db.all(conn, "SELECT id, status FROM import_versions WHERE database_id = %s "
                                "ORDER BY published_at DESC NULLS LAST, id DESC", (d,))
        superseded = [v["id"] for v in versions if v["status"] == "superseded"]
        keep_super = set(superseded[: max(0, retention - 1)])
        to_drop = [v["id"] for v in versions if (v["status"] == "superseded" and v["id"] not in keep_super)
                   or v["status"] in ("discarded", "failed")]
        # do not drop versions whose job is still running
        live = {v["id"] for v in versions if v["id"] not in to_drop and v["status"] != "dropped"}
        if not to_drop:
            continue
        live_refs = db.all(conn, "SELECT DISTINCT ch_table, table_id, index_version_id FROM table_versions WHERE version_id = ANY(%s)",
                           (list(live) or [0],))
        live_tables = {x["ch_table"] for x in live_refs}
        # physical tables frozen into pending exports stay until the export finishes
        live_tables |= {x["t"] for x in db.all(conn, "SELECT spec->>'ch_table' AS t FROM exports WHERE status IN ('queued','running') AND spec ? 'ch_table'")}
        live_index = {(x["table_id"], x["index_version_id"]) for x in live_refs}
        cand = db.all(conn, "SELECT DISTINCT ch_table, table_id, index_version_id FROM table_versions WHERE version_id = ANY(%s)", (to_drop,))
        for c in cand:
            if c["ch_table"] not in live_tables:
                ch.client().command(f"DROP TABLE IF EXISTS {ch.table(c['ch_table'])}")
                dropped_tables += 1
            if (c["table_id"], c["index_version_id"]) not in live_index:
                ch.client().command(
                    f"DELETE FROM {ch.table('lookup_index')} WHERE table_id = {int(c['table_id'])} AND version_id = {int(c['index_version_id'])}",
                    settings={"mutations_sync": 0, "lightweight_deletes_sync": 0})
        db.execute(conn, "UPDATE import_versions SET status = 'dropped' WHERE id = ANY(%s)", (to_drop,))
        dropped_versions += len(to_drop)
        ctx.log(f"{d}: dropped versions {to_drop}")
    # staging directories of finished jobs older than 7 days
    staging = config.paths()["staging"]
    removed = 0
    if os.path.isdir(staging):
        for name in os.listdir(staging):
            if not name.startswith("job_"):
                continue
            try:
                jid = int(name[4:])
            except ValueError:
                continue
            j = db.one(conn, "SELECT status, finished_at, type FROM jobs WHERE id = %s", (jid,))
            path = os.path.join(staging, name)
            if j and j["status"] in ("succeeded", "failed", "cancelled") and j["type"] != "extract_archive" \
                    and os.path.getmtime(path) < time.time() - 7 * 86400:
                shutil.rmtree(path, ignore_errors=True)
                removed += 1
    return {"dropped_versions": dropped_versions, "dropped_tables": dropped_tables, "staging_dirs_removed": removed}
