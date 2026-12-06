"""Export job: runs the SQL frozen at request time (filters, columns, physical table version).

The PHP portal builds the parameterized query when the user confirms the export and stores
it in exports.spec, so the output matches exactly what was requested even if the database
is refreshed while the export waits in the queue (the frozen physical table is retained
by cleanup until the export finishes, see cleanup retention).
"""
from __future__ import annotations

import json
import os
import subprocess

from .. import ch, config, db


def run(ctx) -> dict:
    conn = ctx.conn
    exp = db.one(conn, "SELECT * FROM exports WHERE id = %s", (ctx.payload["export_id"],))
    spec = exp["spec"]
    out_dir = os.path.join(config.paths()["exports"], exp["database_id"])
    os.makedirs(out_dir, exist_ok=True)
    ext = {"csv": "csv", "xlsx": "xlsx", "parquet": "parquet", "pdf": "pdf"}[exp["format"]]
    final = os.path.join(out_dir, f"export_{exp['id']}.{ext}")
    tmp = final + ".part"
    db.execute(conn, "UPDATE exports SET status = 'running' WHERE id = %s", (exp["id"],))
    if exp["format"] == "pdf":
        rows = _pdf(ctx, exp, tmp)
    else:
        total = None
        if spec.get("count_sql"):
            try:
                total = int(ch.client().command(spec["count_sql"], parameters=spec.get("params") or {}))
            except Exception as e:  # noqa: BLE001
                ctx.log(f"Row count unavailable ({e}); progress shown without percentage", "warn")
        ctx.set_progress(force=True, phase="exporting", rows=0, total_rows=total)
        if exp["format"] == "xlsx":
            rows = _xlsx(ctx, spec, tmp, total)
        else:
            rows = _stream(ctx, spec, tmp, "CSVWithNames" if exp["format"] == "csv" else "Parquet", total)
    os.replace(tmp, final)
    size = os.path.getsize(final)
    db.execute(conn, "UPDATE exports SET status = 'succeeded', file_path = %s, size_bytes = %s, row_count = %s, finished_at = now() WHERE id = %s",
               (final, size, rows, exp["id"]))
    ctx.set_progress(force=True, rows=rows, bytes=size)
    return {"export_id": exp["id"], "file": os.path.basename(final), "rows": rows, "size_bytes": size}


def _stream(ctx, spec, path, fmt, total) -> int:
    rows = 0
    n_written = 0
    with open(path, "wb") as f:
        stream = ch.client().raw_stream(spec["sql"], parameters=spec.get("params") or {}, fmt=fmt,
                                        settings={"output_format_parquet_compression_method": "zstd"} if fmt == "Parquet" else None)
        for block in stream:
            f.write(block)
            n_written += len(block)
            if fmt.startswith("CSV"):
                rows += block.count(b"\n")
            if n_written > 8 * 1024 * 1024:
                ctx.check()
                n_written = 0
                ctx.set_progress(rows=max(0, rows - 1) if fmt.startswith("CSV") else None, bytes=f.tell())
    if fmt.startswith("CSV"):
        return max(0, rows - 1)
    try:
        import pyarrow.parquet as pq

        return pq.ParquetFile(path).metadata.num_rows
    except Exception:  # noqa: BLE001
        return total or 0


def _xlsx(ctx, spec, path, total) -> int:
    from openpyxl import Workbook

    limit = int(spec.get("xlsx_max_rows") or 200000)
    if total and total > limit:
        raise ValueError(f"XLSX exports are limited to {limit} rows ({total} requested); use CSV or Parquet")
    wb = Workbook(write_only=True)
    ws = wb.create_sheet("Export")
    rows = 0
    with ch.client().query_row_block_stream(spec["sql"], parameters=spec.get("params") or {}) as stream:
        ws.append(list(stream.source.column_names))
        for block in stream:
            for r in block:
                ws.append([v if not isinstance(v, (list, dict)) else json.dumps(v) for v in r])
                rows += 1
                if rows > limit:
                    raise ValueError(f"XLSX exports are limited to {limit} rows; use CSV or Parquet")
            ctx.check()
            ctx.set_progress(rows=rows)
    wb.save(path)
    return rows


def _pdf(ctx, exp, path) -> int:
    """Dashboard summary: widget results computed by the PHP analytics layer, rendered with reportlab."""
    spec = exp["spec"]
    php = config.get("PHP_BIN", "php")
    script = os.path.join(config.APP_DIR, "scripts", "render_dashboard.php")
    res = subprocess.run([php, script, str(exp["dashboard_id"]), json.dumps(spec.get("filters") or []),
                          str(exp["created_by"] or "")], capture_output=True, text=True, timeout=600)
    if res.returncode != 0:
        raise RuntimeError(f"dashboard render failed: {res.stderr[-500:] or res.stdout[-500:]}")
    data = json.loads(res.stdout)
    from ..pdf import render_dashboard_pdf

    render_dashboard_pdf(data, path)
    return len(data.get("widgets", []))
