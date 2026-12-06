"""Rebuild the lookup index of one table after its search field mapping changed.

Builds a new index generation without touching the live one: a new import version
(mode 'reindex') carries every table forward, the reindexed table gets
index_version_id = new version, lookup rows are written with that tag, and the version is
published atomically. Searches keep using the old generation until publish.
"""
from __future__ import annotations

from .. import ch, config, db
from ..normalize import normalize
from .importer import publish

BATCH = 100_000


def run(ctx) -> dict:
    conn = ctx.conn
    p = ctx.payload
    database_id, table_id = p["database_id"], int(p["table_id"])
    if not ctx.checkpoint.get("version_id"):
        with db.tx(conn):
            d = db.one(conn, "SELECT active_version_id, phone_country FROM catalog_databases WHERE id = %s FOR UPDATE", (database_id,))
            if not d["active_version_id"]:
                raise ValueError("database has no published version")
            vno = db.one(conn, "SELECT max(version_no) + 1 AS n FROM import_versions WHERE database_id = %s", (database_id,))["n"]
            vid = db.one(conn, """INSERT INTO import_versions (database_id, version_no, status, job_id, mode)
                                  VALUES (%s, %s, 'staging', %s, 'reindex') RETURNING id""", (database_id, vno, ctx.id))["id"]
            db.execute(conn, """INSERT INTO table_versions (version_id, table_id, data_version_id, index_version_id, ch_table, columns, row_count, rejected_count)
                                SELECT %s, table_id, data_version_id,
                                       CASE WHEN table_id = %s THEN %s ELSE index_version_id END,
                                       ch_table, columns, row_count, rejected_count
                                  FROM table_versions WHERE version_id = %s""", (vid, table_id, vid, d["active_version_id"]))
            db.execute(conn, "UPDATE jobs SET checkpoint = checkpoint || %s WHERE id = %s", (db.jsonb({"version_id": vid}), ctx.id))
        ctx.checkpoint["version_id"] = vid
        ctx.log(f"Reindexing table {table_id} into new index generation (version id {vid})")
    vid = ctx.checkpoint["version_id"]
    tv = db.one(conn, "SELECT * FROM table_versions WHERE version_id = %s AND table_id = %s", (vid, table_id))
    d = db.one(conn, "SELECT phone_country FROM catalog_databases WHERE id = %s", (database_id,))
    srow = db.one(conn, "SELECT value FROM settings WHERE key = 'default_phone_country'")
    default_country = d["phone_country"] or (srow and srow["value"]) or config.get("DEFAULT_PHONE_COUNTRY", "IN")
    fields = db.all(conn, "SELECT col, id_type, country FROM search_fields WHERE table_id = %s AND enabled", (table_id,))
    colset = {c["col"] for c in tv["columns"]}
    fields = [f for f in fields if f["col"] in colset]
    t = ch.table(tv["ch_table"])
    last = ctx.checkpoint.get("last_rid", "")
    chunk = int(ctx.checkpoint.get("chunk", 0))
    total = tv["row_count"]
    done = int(ctx.checkpoint.get("rows", 0))
    sel = ", ".join(ch.ident(f["col"]) for f in fields) or "1"
    while fields:
        ctx.check()
        res = ch.client().query(f"SELECT _rid, {sel} FROM {t} WHERE _rid > {{last:String}} ORDER BY _rid LIMIT {BATCH}",
                                parameters={"last": last}).result_rows
        if not res:
            break
        rows = []
        for r in res:
            for i, f in enumerate(fields):
                raw = r[1 + i]
                if raw is None or raw == "":
                    continue
                norm = normalize(f["id_type"], raw, f["country"] or default_country)
                if norm:
                    rows.append([f["id_type"], norm, database_id, table_id, vid, r[0], f["col"], str(raw)[:200]])
        if rows:
            ch.client().insert(ch.table("lookup_index"), rows,
                               column_names=["id_type", "norm_value", "database_id", "table_id", "version_id", "record_id", "field", "raw_value"],
                               settings={"insert_deduplication_token": f"rx{ctx.id}-c{chunk}"})
        last = res[-1][0]
        chunk += 1
        done += len(res)
        ctx.set_progress(rows=done, total_rows=total, phase="indexing")
        ctx.save_checkpoint(last_rid=last, chunk=chunk, rows=done)
    n = int(ch.client().command(f"SELECT count() FROM {ch.table('lookup_index')} WHERE table_id = {table_id} AND version_id = {int(vid)}"))
    db.execute(conn, "UPDATE import_versions SET status = 'ready', summary = %s WHERE id = %s",
               (db.jsonb({"reindexed_table": table_id, "index_entries": n}), vid))
    publish(conn, database_id, vid, ctx)
    return {"version_id": vid, "index_entries": n, "rows_scanned": done}


def on_final_failure(ctx, err):
    if ctx.checkpoint.get("version_id"):
        db.execute(ctx.conn, "UPDATE import_versions SET status = 'failed' WHERE id = %s AND status IN ('staging','ready')",
                   (ctx.checkpoint["version_id"],))


def discard(ctx, status):
    on_final_failure(ctx, status)
