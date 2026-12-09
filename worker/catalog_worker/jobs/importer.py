"""Import job: any connector -> staged ClickHouse tables + lookup index -> validate -> publish.

Crash safety / idempotency
  Each chunk = one ClickHouse data insert + one lookup insert, both with a deterministic
  insert_deduplication_token (job, file, chunk). The PostgreSQL checkpoint (import_chunks row
  + import_files cursor) is written only after both inserts succeed. If the worker dies
  between the inserts and the checkpoint, the chunk is re-read from the same cursor on
  resume, produces the same rows, and ClickHouse drops the duplicate block. Validation then
  compares count() in ClickHouse against the committed chunk row totals before publishing.

Versioning
  A refresh writes new physical tables (t<table>_v<version>) and lookup rows tagged with the
  new version. Readers only see the published version, so the previous version stays live
  until this version is validated and published in one PostgreSQL transaction.
"""
from __future__ import annotations

import os
import re
import shutil
import threading
import time
import uuid

from .. import ch, config, db
from ..connectors import Batch, for_connection, for_file
from ..normalize import COUNTRIES, normalize
from ..queue import Cancelled, JobContext
from ..types import CastError, make_caster

REJECT_STORE_LIMIT = 1000  # rejected rows kept per file (all are counted)


def run(ctx: JobContext) -> dict:
    conn = ctx.conn
    p = ctx.payload
    database_id = p["database_id"]
    try:
        if not ctx.checkpoint.get("version_id"):
            prepare(ctx)
        version_id = ctx.checkpoint["version_id"]
        if ctx.checkpoint.get("phase") in (None, "prepared", "ingest"):
            ctx.save_checkpoint(phase="ingest")
            ingest(ctx, version_id)
            ctx.save_checkpoint(phase="validate")
        if ctx.checkpoint.get("phase") == "validate":
            summary = validate(ctx, version_id)
            ctx.save_checkpoint(phase="validated", summary=summary)
        if p.get("auto_publish", True) and ctx.checkpoint.get("phase") == "validated":
            publish(conn, database_id, version_id, ctx)
            ctx.save_checkpoint(phase="published")
        return {"version_id": version_id, **(ctx.checkpoint.get("summary") or {}),
                "published": ctx.checkpoint.get("phase") == "published"}
    except Cancelled:
        discard(ctx, "discarded")
        raise


def on_final_failure(ctx: JobContext, error: str) -> None:
    discard(ctx, "failed")


def discard(ctx: JobContext, status: str) -> None:
    vid = ctx.checkpoint.get("version_id")
    if vid:
        db.execute(ctx.conn, "UPDATE import_versions SET status = %s WHERE id = %s AND status IN ('staging','validating','ready')",
                   (status, vid))
    db.execute(ctx.conn, """UPDATE catalog_databases SET status = CASE WHEN active_version_id IS NULL THEN 'empty' ELSE 'ready' END
                            WHERE id = %s AND status = 'importing'""", (ctx.payload["database_id"],))
    ctx.log(f"Staged version {vid} marked {status}; prior published version (if any) remains active", "warn")


# ---------------------------------------------------------------------------------
# 1. prepare
# ---------------------------------------------------------------------------------
def prepare(ctx: JobContext) -> None:
    conn = ctx.conn
    p = ctx.payload
    database_id = p["database_id"]
    with db.tx(conn):
        dbrow = db.one(conn, "SELECT * FROM catalog_databases WHERE id = %s FOR UPDATE", (database_id,))
        if not dbrow:
            raise ValueError(f"database {database_id} not found")
        vno = db.one(conn, "SELECT coalesce(max(version_no), 0) + 1 AS n FROM import_versions WHERE database_id = %s",
                     (database_id,))["n"]
        version_id = db.one(conn, """INSERT INTO import_versions (database_id, version_no, status, job_id, mode, created_by)
                                     VALUES (%s, %s, 'staging', %s, %s, %s) RETURNING id""",
                            (database_id, vno, ctx.id, p.get("mode", "create"), ctx.job.get("created_by")))["id"]
        if dbrow["active_version_id"] is None:
            db.execute(conn, "UPDATE catalog_databases SET status = 'importing', updated_at = now() WHERE id = %s", (database_id,))
        seq = 0
        imported_ids = []
        for t in p["tables"]:
            columns = t["columns"]
            row = db.one(conn, """INSERT INTO catalog_tables (database_id, name, source_ref, columns)
                                  VALUES (%s, %s, %s, %s)
                                  ON CONFLICT (database_id, name) DO UPDATE SET columns = EXCLUDED.columns, source_ref = EXCLUDED.source_ref
                                  RETURNING id""",
                         (database_id, t["name"], t.get("source_ref", ""), db.jsonb(columns)))
            table_id = row["id"]
            imported_ids.append(table_id)
            db.execute(conn, """INSERT INTO table_versions (version_id, table_id, data_version_id, index_version_id, ch_table, columns)
                                VALUES (%s, %s, %s, %s, %s, %s)""",
                       (version_id, table_id, version_id, version_id, f"t{table_id}_v{version_id}", db.jsonb(columns)))
            # search field mapping for this table (payload is authoritative for imported tables)
            wanted = {(s["col"], s["id_type"]) for s in t.get("search", [])}
            for s in t.get("search", []):
                db.execute(conn, """INSERT INTO search_fields (table_id, col, id_type, country, enabled)
                                    VALUES (%s, %s, %s, %s, true)
                                    ON CONFLICT (table_id, col, id_type) DO UPDATE SET country = EXCLUDED.country, enabled = true""",
                           (table_id, s["col"], s["id_type"], s.get("country") or None))
            for sf in db.all(conn, "SELECT id, col, id_type FROM search_fields WHERE table_id = %s", (table_id,)):
                if (sf["col"], sf["id_type"]) not in wanted:
                    db.execute(conn, "UPDATE search_fields SET enabled = false WHERE id = %s", (sf["id"],))
            for inp in t["inputs"]:
                seq += 1
                if t.get("connection_id"):
                    size, kind = 0, "connection"
                else:
                    size, kind = os.path.getsize(inp["path"]), "file"
                db.execute(conn, """INSERT INTO import_files (job_id, version_id, table_id, seq, path, size_bytes, source_kind,
                                                              connection_id, column_map)
                                    VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s)""",
                           (ctx.id, version_id, table_id, seq, inp["path"], size, kind, t.get("connection_id"),
                            db.jsonb(inp.get("column_map") or {})))
        # partial refresh: carry forward published tables that were not re-imported
        carried = 0
        if dbrow["active_version_id"] and p.get("mode") == "refresh" and p.get("keep_other", True):
            drop = set(p.get("drop_tables") or [])
            for tv in db.all(conn, "SELECT * FROM table_versions WHERE version_id = %s", (dbrow["active_version_id"],)):
                if tv["table_id"] in imported_ids or tv["table_id"] in drop:
                    continue
                db.execute(conn, """INSERT INTO table_versions (version_id, table_id, data_version_id, index_version_id, ch_table,
                                                                  columns, row_count, rejected_count)
                                    VALUES (%s, %s, %s, %s, %s, %s, %s, %s)""",
                           (version_id, tv["table_id"], tv["data_version_id"], tv["index_version_id"], tv["ch_table"],
                            db.jsonb(tv["columns"]), tv["row_count"], tv["rejected_count"]))
                carried += 1
        # A brand-new version owns its physical names. Anything already stored under them is a
        # leftover (e.g. the catalog database was recreated while ClickHouse kept its tables):
        # clear it now, before the first chunk, so it cannot mix with this import.
        for table_id in imported_ids:
            ch.client().command(f"DROP TABLE IF EXISTS {ch.table(f't{table_id}_v{version_id}')}")
            where = f"table_id = {int(table_id)} AND version_id = {int(version_id)}"
            if int(ch.client().command(f"SELECT count() FROM {ch.table('lookup_index')} WHERE {where}") or 0):
                ch.client().command(f"DELETE FROM {ch.table('lookup_index')} WHERE {where}")
                ctx.log(f"Removed leftover search entries for table {table_id}, version {version_id}", "warn")
        db.execute(conn, "UPDATE jobs SET checkpoint = checkpoint || %s WHERE id = %s",
                   (db.jsonb({"version_id": version_id, "phase": "prepared"}), ctx.id))
    ctx.checkpoint.update({"version_id": version_id, "phase": "prepared"})
    ctx.log(f"Prepared version {vno} (id {version_id}) with {len(p['tables'])} table(s), {seq} input(s)"
            + (f", carried forward {carried} table(s)" if carried else ""))


# ---------------------------------------------------------------------------------
# 2. ingest
# ---------------------------------------------------------------------------------
def ingest(ctx: JobContext, version_id: int) -> None:
    conn = ctx.conn
    database_id = ctx.payload["database_id"]
    dbrow = db.one(conn, "SELECT phone_country FROM catalog_databases WHERE id = %s", (database_id,))
    default_country = (dbrow or {}).get("phone_country") or _setting(conn, "default_phone_country") or config.get("DEFAULT_PHONE_COUNTRY", "IN")
    chunk_rows = config.get_int("IMPORT_CHUNK_ROWS", 50000)
    tables = {t["name"]: t for t in ctx.payload["tables"]}
    tvs = db.all(conn, """SELECT tv.*, t.name FROM table_versions tv JOIN catalog_tables t ON t.id = tv.table_id
                          WHERE tv.version_id = %s AND tv.data_version_id = %s""", (version_id, version_id))
    for tv in tvs:
        ch.create_data_table(tv["ch_table"], tv["columns"])
    files = db.all(conn, "SELECT * FROM import_files WHERE job_id = %s ORDER BY seq", (ctx.id,))
    total_bytes = sum(f["size_bytes"] for f in files if f["source_kind"] == "file")
    tv_by_table = {tv["table_id"]: tv for tv in tvs}
    # resume progress counters from committed state
    agg = db.one(conn, "SELECT coalesce(sum(rows_committed),0) r, coalesce(sum(rows_rejected),0) j, coalesce(sum(bytes_done),0) b FROM import_files WHERE job_id = %s", (ctx.id,))
    ctx.set_progress(force=True, phase="importing", rows=int(agg["r"]), rejected=int(agg["j"]), bytes=int(agg["b"]),
                     total_bytes=total_bytes or None, files_total=len(files),
                     files_done=sum(1 for f in files if f["status"] == "done"))
    for f in files:
        if f["status"] == "done":
            continue
        tv = tv_by_table[f["table_id"]]
        tdef = tables[tv["name"]]
        ctx.check()
        _ingest_file(ctx, f, tv, tdef, version_id, database_id, default_country, chunk_rows)
        ctx.progress["files_done"] = ctx.progress.get("files_done", 0) + 1
        ctx.set_progress(force=True)


def _setting(conn, key):
    r = db.one(conn, "SELECT value FROM settings WHERE key = %s", (key,))
    return r["value"] if r else None


def _ingest_file(ctx, f, tv, tdef, version_id, database_id, default_country, chunk_rows):
    conn = ctx.conn
    columns = tv["columns"]
    casters = [(c["col"], c.get("source", c["name"]), make_caster(c), c["name"]) for c in columns]
    search = [(s["col"], s["id_type"], s.get("country") or default_country) for s in tdef.get("search", [])]
    col_names = ["_rid", "_src", "_line"] + [c["col"] for c in columns]
    fmt = dict(tdef.get("format") or {})
    paths = [c.get("source") for c in columns if c.get("source") and c.get("source") != "__doc__"]
    path = f["path"]
    if f["source_kind"] == "connection":
        crow = db.one(conn, "SELECT * FROM connections WHERE id = %s", (f["connection_id"],))
        connector = for_connection(crow)
        src_label = path
        if connector.kind == "clickhouse":
            return _ingest_clickhouse(ctx, f, tv, tdef, version_id, database_id, default_country, connector)
    else:
        connector = for_file(path)
        src_label = os.path.basename(path)
        if (fmt.get("encoding") or "").lower().startswith("utf-16"):
            path = _transcode(ctx, f, fmt)
            fmt["encoding"] = "utf-8"
    if f["status"] == "pending":
        db.execute(conn, "UPDATE import_files SET status = 'running' WHERE id = %s", (f["id"],))
        ctx.log(f"Importing {src_label} -> {tv['name']}")
    else:
        ctx.log(f"Resuming {src_label} at chunk {f['next_chunk']} (cursor {f['cursor']})")
    kwargs = {"column_map": f["column_map"] or {}, "seq": f["seq"]}
    if connector.kind in ("json", "parquet", "mongodb", "mysql", "postgresql", "sqlserver"):
        kwargs["paths"] = paths if connector.kind in ("json", "mongodb") else None
    if connector.kind in ("mysql", "postgresql", "sqlserver") and not ctx.progress.get("total_rows"):
        tot = connector.total(path, fmt)
        if tot.get("rows"):
            ctx.progress["total_rows"] = (ctx.progress.get("total_rows") or 0) + tot["rows"]
    chunk_no = f["next_chunk"]
    stored_rejects = int(db.one(conn, "SELECT count(*) c FROM rejected_rows WHERE file_id = %s", (f["id"],))["c"])
    lk_table = ch.table("lookup_index")
    data_table = ch.table(tv["ch_table"])
    try:
        for batch in connector.read(path, fmt, f["cursor"] or {}, chunk_rows, **kwargs):
            ctx.check()
            data, lookup, rejects = _convert(batch, casters, search, src_label, database_id, tv["table_id"], version_id)
            token = f"j{ctx.id}-f{f['id']}-c{chunk_no}"
            if data:
                ch.client().insert(data_table, data, column_names=col_names,
                                   settings={"insert_deduplication_token": token + "-d"})
            if lookup:
                ch.client().insert(lk_table, lookup, column_names=["id_type", "norm_value", "database_id", "table_id",
                                                                    "version_id", "record_id", "field", "raw_value"],
                                   settings={"insert_deduplication_token": token + "-l"})
            if _test_crash_env("CATALOG_TEST_CRASH_BEFORE_CHECKPOINT", chunk_no):
                os._exit(137)  # test hook: rows are in ClickHouse but the chunk is not checkpointed
            # checkpoint (idempotent: guarded by next_chunk)
            with db.tx(conn):
                n = db.execute(conn, """INSERT INTO import_chunks (job_id, file_id, chunk_no, start_offset, end_offset, rows, rejected)
                                        VALUES (%s, %s, %s, %s, %s, %s, %s) ON CONFLICT DO NOTHING""",
                               (ctx.id, f["id"], chunk_no, int(batch.start_cursor.get("offset", batch.start_cursor.get("rows", 0)) or 0),
                                int(batch.end_cursor.get("offset", batch.end_cursor.get("rows", 0)) or 0), len(data), len(rejects)))
                if n == 0:
                    raise RuntimeError(f"chunk {chunk_no} of file {f['id']} already committed; cursor out of sync")
                for r in rejects[: max(0, REJECT_STORE_LIMIT - stored_rejects)]:
                    db.execute(conn, """INSERT INTO rejected_rows (job_id, file_id, chunk_no, source, ref, reason, raw)
                                        VALUES (%s, %s, %s, %s, %s, %s, %s) ON CONFLICT DO NOTHING""",
                               (ctx.id, f["id"], chunk_no, src_label, r.ref, r.reason[:500], (r.raw or "")[:2000]))
                stored_rejects += len(rejects)
                bytes_done = batch.bytes_pos if batch.bytes_pos is not None else 0
                db.execute(conn, """UPDATE import_files SET next_chunk = next_chunk + 1, cursor = %s, bytes_done = %s,
                                           rows_committed = rows_committed + %s, rows_rejected = rows_rejected + %s
                                     WHERE id = %s AND next_chunk = %s""",
                           (db.jsonb(batch.end_cursor), bytes_done, len(data), len(rejects), f["id"], chunk_no))
                prev_bytes = f.get("_bytes", f["bytes_done"])
                f["_bytes"] = bytes_done
                ctx.progress["rows"] = ctx.progress.get("rows", 0) + len(data)
                ctx.progress["rejected"] = ctx.progress.get("rejected", 0) + len(rejects)
                if batch.bytes_pos is not None:
                    ctx.progress["bytes"] = ctx.progress.get("bytes", 0) + (bytes_done - prev_bytes)
                ctx.progress["current_file"] = src_label
                ctx.save_checkpoint(last_chunk={"file_id": f["id"], "chunk": chunk_no, "cursor": batch.end_cursor})
            chunk_no += 1
            if _test_crash_after(chunk_no):
                os._exit(137)  # test hook: simulate a hard crash after a committed chunk
    finally:
        connector.close()
    db.execute(conn, "UPDATE import_files SET status = 'done', bytes_done = size_bytes WHERE id = %s", (f["id"],))


# ---------------------------------------------------------------------------------
# 2b. ClickHouse source: copy and index inside ClickHouse (no rows through Python)
# ---------------------------------------------------------------------------------
# SQL twins of normalize.mobile / normalize.email. They MUST give the same results as the
# Python versions; tests/clickhouse_normalize_test.py checks every normalization vector.
_EMAIL_RE = (r"^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?"
             r"(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$")


def _sql_str(v: str) -> str:
    return "'" + v.replace("\\", "\\\\").replace("'", "\\'") + "'"


def _trim(x: str) -> str:   # Python str.strip(): all leading/trailing whitespace
    return f"replaceRegexpAll(toString({x}), '^\\\\s+|\\\\s+$', '')"


def _let(var: str, value: str, body: str) -> str:
    """Bind value to var once (ClickHouse has no LET; a one-element arrayMap does the job)."""
    return f"arrayMap({var} -> {body}, [{value}])[1]"


def sql_email(x: str) -> str:
    body = "if(length(e) <= 254 AND match(e, " + _sql_str(_EMAIL_RE) + "), e, NULL)"
    inner = _let("e", "if(startsWith(l, 'mailto:'), substring(l, 8), l)", body)
    return _let("l", f"lower({_trim(x)})", inner)


def sql_mobile(x: str, country: str | None) -> str:
    c = COUNTRIES.get((country or "").upper())
    if not c:
        local = "CAST(NULL AS Nullable(String))"
    else:
        cc, lens, trunk = c
        inl = lambda e: "(" + " OR ".join(f"{e} = {L}" for L in lens) + ")"
        parts = [f"{inl('length(d)')}, concat('{cc}', d)"]
        if trunk:
            parts.append(f"startsWith(d, '{trunk}') AND {inl(f'(length(d) - {len(trunk)})')}, concat('{cc}', substring(d, {len(trunk) + 1}))")
        parts.append(f"startsWith(d, '{cc}') AND {inl(f'(length(d) - {len(cc)})')}, d")
        local = "multiIf(" + ", ".join(parts) + ", NULL)"
    intl = "if(length(d) BETWEEN 8 AND 15, d, NULL)"
    on_d = f"if(p, {intl}, {local})"
    on_p = _let("d", "if(NOT startsWith(t, '+') AND startsWith(d0, '00'), substring(d0, 3), d0)", on_d)
    on_d0 = f"if(d0 = '', NULL, {_let('p', "startsWith(t, '+') OR startsWith(d0, '00')", on_p)})"
    on_t = _let("d0", "replaceRegexpAll(t, '\\\\D+', '')", on_d0)
    return "toNullable(" + _let("t", f"replaceRegexpOne({_trim(x)}, '(?i)\\\\s*(?:ext\\\\.?|x|#)\\\\s*\\\\d+$', '')", on_t) + ")"


def _sql_cast(src: str, typ: str, srctype: str) -> str:
    base = re.sub(r"^(Nullable|LowCardinality)\((.*)\)$", r"\2", re.sub(r"^LowCardinality\((.*)\)$", r"\1", srctype or "String"))
    native_num = bool(re.match(r"^(U?Int\d+|Float\d+|Decimal.*)$", base))
    s = f"toString({src})"
    if typ == "String" or typ == "JSON":
        return f"nullIf({s}, '')"
    if typ == "Int64":
        return f"toInt64OrNull({s})"
    if typ == "Float64":
        return f"toFloat64({src})" if native_num else f"toFloat64OrNull({s})"
    if typ == "Decimal":
        return f"toDecimal128OrNull({s}, 6)"
    if typ == "Date":
        return f"toDate32OrNull({s})" if base.startswith("Date") else f"toDate32(parseDateTime64BestEffortOrNull(nullIf({s}, ''), 3))"
    if typ == "DateTime":
        return f"parseDateTime64BestEffortOrNull(nullIf({s}, ''), 3)"
    if typ == "Bool":
        return (f"multiIf(lower({s}) IN ('1','true','yes','y','t'), true, lower({s}) IN ('0','false','no','n','f'), false, NULL)")
    raise ValueError(f"unsupported type {typ}")


def _run_ch(ctx, sql: str, label: str, total_rows: int | None, settings: dict, count_sql: str | None = None) -> None:
    """Run one long INSERT ... SELECT in a thread; meanwhile report progress and honour cancel.

    Progress = rows already written to the portal's own target (count_sql), so the portal's
    ClickHouse account needs no access to system.processes (which shows every user's queries)."""
    qid = f"dc-{ctx.id}-{uuid.uuid4().hex[:12]}"
    err: list = []
    cl = ch.bulk_client()

    def work():
        try:
            cl.command(sql, settings={**settings, "query_id": qid})
        except Exception as e:  # noqa: BLE001
            err.append(e)

    th = threading.Thread(target=work, daemon=True)
    th.start()
    mon = ch.client()
    t0 = time.monotonic()
    last_check = last_count = 0.0
    try:
        while th.is_alive():
            th.join(2)
            now = time.monotonic()
            if count_sql and th.is_alive() and now - last_count > 10:
                last_count = now
                try:
                    done = int(mon.command(count_sql) or 0)
                    rate = done / max(now - t0, 1)
                    eta = int((total_rows - done) / rate) if rate and total_rows and total_rows > done else None
                    if label == "copying rows":     # drives the job's percentage (rows / total_rows)
                        ctx.set_progress(phase=label, rows=done, total_rows=total_rows, eta_seconds=eta)
                    else:
                        ctx.set_progress(phase=f"{label}: {done:,} entries", eta_seconds=eta)
                except Exception:  # noqa: BLE001  (progress is best-effort)
                    pass
            else:
                ctx.set_progress(phase=label)
            if now - last_check > 5:
                last_check = now
                ctx.check()
    except BaseException:
        try:
            mon.command(f"KILL QUERY WHERE query_id = {_sql_str(qid)} SYNC")   # own queries only
        except Exception:  # noqa: BLE001
            pass
        raise
    if err:
        raise err[0]


def _ingest_clickhouse(ctx, f, tv, tdef, version_id, database_id, default_country, connector):
    """Copy a table that is already in ClickHouse.

    Steps (each is redone from scratch if interrupted, so a retry never duplicates rows):
      copy   INSERT INTO t<table>_v<version> SELECT ... FROM source   (record id = part:offset)
      index  one INSERT INTO lookup_index SELECT ... per search field, normalized in SQL
    """
    conn = ctx.conn
    src = connector.fq(f["path"])
    data_table = ch.table(tv["ch_table"])
    lk = ch.table("lookup_index")
    srctypes = connector.source_columns(f["path"])
    columns = tv["columns"]
    for c in columns:
        if c.get("source") not in srctypes:
            raise ValueError(f"column {c.get('source')!r} is not in {f['path']}")
    total = connector.total(f["path"])["rows"]
    bulk = {"max_threads": config.get_int("CH_BULK_THREADS", 8), "max_insert_threads": config.get_int("CH_BULK_THREADS", 8) // 2 or 1,
            "max_execution_time": 0}
    ctx.progress["total_rows"] = (ctx.progress.get("total_rows") or 0) + total
    done = set((f["cursor"] or {}).get("steps") or [])
    if f["status"] == "pending":
        db.execute(conn, "UPDATE import_files SET status = 'running' WHERE id = %s", (f["id"],))
    ctx.log(f"Copying {f['path']} ({total:,} rows) inside ClickHouse -> {tv['name']}")

    def mark(step, rows=0):
        done.add(step)
        with db.tx(conn):
            if step == "copy":
                db.execute(conn, """INSERT INTO import_chunks (job_id, file_id, chunk_no, start_offset, end_offset, rows, rejected)
                                    VALUES (%s, %s, 0, 0, %s, %s, 0) ON CONFLICT DO NOTHING""", (ctx.id, f["id"], rows, rows))
            db.execute(conn, "UPDATE import_files SET cursor = %s, rows_committed = %s WHERE id = %s",
                       (db.jsonb({"steps": sorted(done)}), rows if step == "copy" else f.get("_rows", 0), f["id"]))
        ctx.save_checkpoint(last_chunk={"file_id": f["id"], "step": step})

    t0 = time.monotonic()
    if "copy" not in done:
        ch.client().command(f"TRUNCATE TABLE IF EXISTS {data_table}")
        cols = ", ".join(ch.ident(c["col"]) for c in columns)
        exprs = ", ".join(_sql_cast(ch.ident(c["source"]), c["type"], srctypes[c["source"]]) for c in columns)
        label = _sql_str(f["path"])
        _run_ch(ctx, f"INSERT INTO {data_table} (`_rid`, `_src`, `_line`, {cols}) "
                     f"SELECT concat(_part, ':', toString(_part_offset)), {label}, _part_offset, {exprs} FROM {src}",
                "copying rows", total, bulk, count_sql=f"SELECT count() FROM {data_table}")
        rows = int(ch.client().command(f"SELECT count() FROM {data_table}"))
        f["_rows"] = rows
        ctx.progress["rows"] = rows
        mark("copy", rows)
        ctx.log(f"Copied {rows:,} rows in {time.monotonic() - t0:,.0f}s")
    else:
        f["_rows"] = int(ch.client().command(f"SELECT count() FROM {data_table}"))
    by_col = {c["col"]: c for c in columns}
    for s in tdef.get("search", []):
        step = f"index:{s['col']}:{s['id_type']}"
        if step in done or s["col"] not in by_col:
            continue
        country = s.get("country") or default_country
        col = ch.ident(s["col"])
        norm = sql_email(col) if s["id_type"] == "email" else sql_mobile(col, country)
        where = (f"table_id = {int(tv['table_id'])} AND version_id = {int(version_id)} "
                 f"AND field = {_sql_str(s['col'])} AND id_type = {_sql_str(s['id_type'])}")
        if int(ch.client().command(f"SELECT count() FROM {lk} WHERE {where}") or 0):
            ch.client().command(f"DELETE FROM {lk} WHERE {where}")          # partial earlier attempt
        t1 = time.monotonic()
        _run_ch(ctx, f"INSERT INTO {lk} (id_type, norm_value, database_id, table_id, version_id, record_id, field, raw_value) "
                     f"SELECT {_sql_str(s['id_type'])}, n, {_sql_str(database_id)}, {int(tv['table_id'])}, {int(version_id)}, "
                     f"`_rid`, {_sql_str(s['col'])}, substring(toString({col}), 1, 200) "
                     f"FROM (SELECT `_rid`, {col}, {norm} AS n FROM {data_table} WHERE {col} IS NOT NULL AND {col} != '') "
                     f"WHERE n IS NOT NULL",
                f"indexing {s['col']} ({s['id_type']})", f["_rows"], bulk, count_sql=f"SELECT count() FROM {lk} WHERE {where}")
        n = int(ch.client().command(f"SELECT count() FROM {lk} WHERE {where}"))
        mark(step)
        ctx.log(f"Search index for {s['col']} ({s['id_type']}): {n:,} entries in {time.monotonic() - t1:,.0f}s")
    db.execute(conn, "UPDATE import_files SET status = 'done', bytes_done = size_bytes WHERE id = %s", (f["id"],))


def _test_crash_after(chunk_no: int) -> bool:
    return _test_crash_env("CATALOG_TEST_CRASH_AFTER_CHUNKS", chunk_no)


def _test_crash_env(name: str, chunk_no: int) -> bool:
    """Test-only crash hooks; a marker file makes each fire once so the restarted worker can finish."""
    v = os.environ.get(name)
    if not v or int(v) != chunk_no:
        return False
    marker = f"/tmp/.catalog-test-crash-{name}"
    if os.path.exists(marker):
        return False
    open(marker, "w").close()
    return True


def _convert(batch: Batch, casters, search, src_label, database_id, table_id, version_id):
    data, lookup, rejects = [], [], list(batch.rejects)
    pos = {c[0]: i for i, c in enumerate(casters)}
    search = [(col, t, country, pos[col]) for col, t, country in search if col in pos]
    for row in batch.rows:
        vals = row.values
        out = [row.rid, src_label, row.line or 0]
        try:
            for col, source, cast, name in casters:
                try:
                    out.append(cast(vals.get(source)))
                except CastError as e:
                    raise CastError(f"column {name}: {e}") from None
        except CastError as e:
            rejects.append(_reject(row, str(e)))
            continue
        data.append(out)
        for col, id_type, country, idx in search:
            raw = out[3 + idx]
            if raw is None or raw == "":
                continue
            norm = normalize(id_type, raw, country)
            if norm:
                lookup.append([id_type, norm, database_id, table_id, version_id, row.rid, col, str(raw)[:200]])
    return data, lookup, rejects


def _reject(row, reason):
    from ..connectors import Reject

    raw = ",".join("" if v is None else str(v) for k, v in row.values.items() if k != "__doc__")
    return Reject(row.ref.rsplit(":", 1)[-1], reason, raw[:2000])


def _transcode(ctx, f, fmt) -> str:
    out_dir = os.path.join(config.paths()["staging"], f"job_{ctx.id}", "transcoded")
    os.makedirs(out_dir, exist_ok=True)
    out = os.path.join(out_dir, f"{f['seq']:03d}_{os.path.basename(f['path'])}")
    if not os.path.exists(out + ".done"):
        ctx.log(f"Transcoding {os.path.basename(f['path'])} from {fmt.get('encoding')} to UTF-8 in staging")
        with open(f["path"], "r", encoding=fmt.get("encoding"), newline="") as src, open(out, "w", encoding="utf-8", newline="") as dst:
            shutil.copyfileobj(src, dst, 4 * 1024 * 1024)
        open(out + ".done", "w").close()
    return out


# ---------------------------------------------------------------------------------
# 3. validate
# ---------------------------------------------------------------------------------
def validate(ctx: JobContext, version_id: int) -> dict:
    conn = ctx.conn
    db.execute(conn, "UPDATE import_versions SET status = 'validating' WHERE id = %s AND status = 'staging'", (version_id,))
    ctx.set_progress(force=True, phase="validating")
    tvs = db.all(conn, """SELECT tv.*, t.name FROM table_versions tv JOIN catalog_tables t ON t.id = tv.table_id
                          WHERE tv.version_id = %s AND tv.data_version_id = %s""", (version_id, version_id))
    summary = {"tables": {}, "rows": 0, "rejected": 0}
    for tv in tvs:
        exp = db.one(conn, """SELECT coalesce(sum(c.rows),0) AS rows, coalesce(sum(c.rejected),0) AS rejected
                                FROM import_chunks c JOIN import_files f ON f.id = c.file_id
                               WHERE f.job_id = %s AND f.table_id = %s""", (ctx.id, tv["table_id"]))
        actual = int(ch.client().command(f"SELECT count() FROM {ch.table(tv['ch_table'])}"))
        if actual != int(exp["rows"]):
            raise RuntimeError(f"Validation failed for {tv['name']}: ClickHouse has {actual} rows, checkpoints committed {exp['rows']}")
        from_ch = db.one(conn, """SELECT 1 FROM import_files f JOIN connections c ON c.id = f.connection_id
                                  WHERE f.job_id = %s AND f.table_id = %s AND c.type = 'clickhouse' LIMIT 1""", (ctx.id, tv["table_id"]))
        dup = 0 if from_ch else int(ch.client().command(
            f"SELECT count() - uniqExact(_rid) FROM {ch.table(tv['ch_table'])}"))
        if dup:
            raise RuntimeError(f"Validation failed for {tv['name']}: {dup} duplicate record ids")
        idx = int(ch.client().command(
            f"SELECT count() FROM {ch.table('lookup_index')} WHERE table_id = {int(tv['table_id'])} AND version_id = {int(version_id)}"))
        db.execute(conn, "UPDATE table_versions SET row_count = %s, rejected_count = %s WHERE version_id = %s AND table_id = %s",
                   (actual, int(exp["rejected"]), version_id, tv["table_id"]))
        summary["tables"][tv["name"]] = {"rows": actual, "rejected": int(exp["rejected"]), "index_entries": idx}
        summary["rows"] += actual
        summary["rejected"] += int(exp["rejected"])
        ctx.log(f"Validated {tv['name']}: {actual} rows, {exp['rejected']} rejected, {idx} lookup entries")
    db.execute(conn, "UPDATE import_versions SET status = 'ready', summary = %s WHERE id = %s", (db.jsonb(summary), version_id))
    return summary


# ---------------------------------------------------------------------------------
# 4. publish (also used by the manual publish job)
# ---------------------------------------------------------------------------------
def publish(conn, database_id: str, version_id: int, ctx: JobContext | None = None) -> None:
    with db.tx(conn):
        d = db.one(conn, "SELECT active_version_id FROM catalog_databases WHERE id = %s FOR UPDATE", (database_id,))
        v = db.one(conn, "SELECT status FROM import_versions WHERE id = %s AND database_id = %s FOR UPDATE", (version_id, database_id))
        if not v or v["status"] not in ("ready", "published", "superseded"):
            raise RuntimeError(f"version {version_id} is not ready to publish (status {v and v['status']})")
        if v["status"] in ("ready", "superseded"):  # superseded = rollback to an earlier version
            if d["active_version_id"]:
                db.execute(conn, "UPDATE import_versions SET status = 'superseded' WHERE id = %s", (d["active_version_id"],))
            db.execute(conn, "UPDATE import_versions SET status = 'published', published_at = now() WHERE id = %s", (version_id,))
            db.execute(conn, "UPDATE catalog_databases SET active_version_id = %s, status = 'ready', updated_at = now() WHERE id = %s",
                       (version_id, database_id))
            db.execute(conn, "DELETE FROM widget_cache WHERE database_id = %s", (database_id,))
    if ctx:
        ctx.log(f"Published version id {version_id}; previous version kept for rollback until cleanup")
    from ..queue import enqueue

    enqueue(conn, "analytics_refresh", {"database_id": database_id, "version_id": version_id}, database_id,
            "Refresh dashboards and data quality", heavy=False, priority=50)
    enqueue(conn, "cleanup", {"database_id": database_id}, database_id, "Drop old versions", heavy=False, priority=200)
