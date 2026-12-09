"""Post-publish analytics: data quality profiles per table + default summary dashboard.

Each metric is labelled exact / approximate / sampled so the UI can show it honestly.
"""
from __future__ import annotations

import json

from .. import ch, db

SAMPLE_ABOVE_ROWS = 20_000_000   # top values / distinct on a deterministic ~1% sample above this size
EXACT_DISTINCT_MAX_ROWS = 5_000_000
# Top-value lists are skipped for near-unique columns (ids, names, addresses): every value would
# have a count of 1, and grouping hundreds of millions of distinct strings exhausts query memory.
TOP_VALUES_MAX_DISTINCT = 1_000_000
TOP_VALUES_MAX_UNIQUE_SHARE = 0.2
PROFILE_SETTINGS = {"max_execution_time": 0}


def run(ctx) -> dict:
    conn = ctx.conn
    database_id = ctx.payload["database_id"]
    d = db.one(conn, "SELECT active_version_id FROM catalog_databases WHERE id = %s", (database_id,))
    if not d or not d["active_version_id"]:
        return {"skipped": "no published version"}
    vid = d["active_version_id"]
    tvs = db.all(conn, """SELECT tv.*, t.name FROM table_versions tv JOIN catalog_tables t ON t.id = tv.table_id
                          WHERE tv.version_id = %s ORDER BY t.name""", (vid,))
    profiles = {}
    for i, tv in enumerate(tvs):
        ctx.check()
        ctx.set_progress(force=True, phase=f"profiling {tv['name']}", rows=i, total_rows=len(tvs))
        prof = profile_table(conn, tv)
        profiles[tv["table_id"]] = prof
        db.execute(conn, """INSERT INTO table_profiles (table_id, version_id, profile) VALUES (%s, %s, %s)
                            ON CONFLICT (table_id, version_id) DO UPDATE SET profile = EXCLUDED.profile, computed_at = now()""",
                   (tv["table_id"], vid, db.jsonb(prof)))
    ensure_summary_dashboard(conn, database_id, tvs, profiles)
    db.execute(conn, "DELETE FROM widget_cache WHERE database_id = %s", (database_id,))
    ctx.set_progress(force=True, rows=len(tvs))
    return {"tables_profiled": len(tvs), "version_id": vid}


def profile_table(conn, tv: dict) -> dict:
    t = ch.table(tv["ch_table"])
    cols = tv["columns"]
    n = int(ch.client().command(f"SELECT count() FROM {t}"))
    sampled = n > SAMPLE_ABOVE_ROWS
    sample_where = "WHERE cityHash64(_rid) % 100 = 0" if sampled else ""
    exact_distinct = n <= EXACT_DISTINCT_MAX_ROWS
    out = {"row_count": n, "row_count_kind": "exact", "rejected_rows": tv["rejected_count"], "columns": [],
           "sampled": sampled, "sample_rate": 0.01 if sampled else None}
    if not cols:
        return out
    exprs = []
    for c in cols:
        q = ch.ident(c["col"])
        is_str = c["type"] in ("String", "JSON")
        blank = f"countIf(isNull({q}) OR {q} = '')" if is_str else f"countIf(isNull({q}))"
        exprs.append(f"{blank} AS `b_{c['col']}`")
        exprs.append(f"{'uniqExact' if exact_distinct else 'uniq'}({q}) AS `d_{c['col']}`")
        if c["type"] in ("Int64", "Float64", "Decimal", "Date", "DateTime"):
            exprs.append(f"toString(min({q})) AS `mn_{c['col']}`")
            exprs.append(f"toString(max({q})) AS `mx_{c['col']}`")
    r = ch.client().query(f"SELECT {', '.join(exprs)} FROM {t}", settings=PROFILE_SETTINGS).first_item
    search = {(s["col"], s["id_type"]): s for s in db.all(conn, "SELECT col, id_type FROM search_fields WHERE table_id = %s AND enabled", (tv["table_id"],))}
    for c in cols:
        col = c["col"]
        info = {"col": col, "name": c["name"], "type": c["type"],
                "blank": int(r[f"b_{col}"]), "blank_kind": "exact",
                "distinct": int(r[f"d_{col}"]), "distinct_kind": "exact" if exact_distinct else "approximate"}
        if f"mn_{col}" in r:
            info["min"], info["max"] = r[f"mn_{col}"], r[f"mx_{col}"]
        near_unique = info["distinct"] > TOP_VALUES_MAX_DISTINCT and info["distinct"] > TOP_VALUES_MAX_UNIQUE_SHARE * max(1, n - info["blank"])
        if near_unique:
            info["top_values"] = []
            info["top_values_kind"] = "skipped: mostly unique values"
        elif c["type"] not in ("JSON",):
            q = ch.ident(col)
            factor = 100 if sampled else 1
            if info["distinct"] > TOP_VALUES_MAX_DISTINCT:
                # many distinct values: a full GROUP BY could exhaust memory. topK keeps a fixed-size
                # summary; then count just those candidates (fixed memory too).
                cands = ch.client().query(f"SELECT topK(10)(toString({q})) FROM {t} {sample_where}",
                                          settings=PROFILE_SETTINGS).first_row[0]
                top = []
                if cands:
                    arr = "[" + ", ".join("'" + v.replace("\\", "\\\\").replace("'", "\\'") + "'" for v in cands) + "]"
                    rows = ch.client().query(
                        f"SELECT toString({q}) AS v, count() AS c FROM {t} {sample_where} {'AND' if sample_where else 'WHERE'} "
                        f"has({arr}, toString({q})) GROUP BY v ORDER BY c DESC, v", settings=PROFILE_SETTINGS).result_rows
                    top = rows[:10]
                kind = "approximate"
            else:
                top = ch.client().query(
                    f"SELECT toString({q}) AS v, count() AS c FROM {t} {sample_where} GROUP BY v ORDER BY c DESC, v LIMIT 10",
                    settings=PROFILE_SETTINGS).result_rows
                kind = "sampled" if sampled else "exact"
            info["top_values"] = [{"value": v, "count": int(cnt) * factor} for v, cnt in top]
            info["top_values_kind"] = kind
        for id_type in ("mobile", "email"):
            if (col, id_type) in search:
                # one lookup entry per record and field, so count() == distinct records (uniqExact over
                # billions of ids would need tens of GB of memory)
                valid = int(ch.client().command(
                    f"SELECT count() FROM {ch.table('lookup_index')} WHERE table_id = {int(tv['table_id'])} "
                    f"AND version_id = {int(tv['index_version_id'])} AND field = '{col}' AND id_type = '{id_type}'",
                    settings=PROFILE_SETTINGS))
                info["search_type"] = id_type
                info["invalid"] = max(0, n - info["blank"] - valid)
                info["invalid_kind"] = "exact"
        out["columns"].append(info)
    date_col = next((c for c in cols if c["type"] in ("Date", "DateTime")), None)
    if date_col:
        q = ch.ident(date_col["col"])
        trend = ch.client().query(f"SELECT toString(toStartOfMonth({q})) m, count() c FROM {t} WHERE isNotNull({q}) GROUP BY m ORDER BY m LIMIT 240").result_rows
        out["trend"] = {"col": date_col["col"], "name": date_col["name"], "points": [{"x": m, "y": int(cnt)} for m, cnt in trend], "kind": "exact"}
    return out


def ensure_summary_dashboard(conn, database_id: str, tvs: list[dict], profiles: dict | None = None) -> None:
    if db.one(conn, "SELECT 1 FROM dashboards WHERE database_id = %s AND is_summary", (database_id,)) or not tvs:
        return
    widgets = []
    x = 0
    for tv in tvs[:4]:
        widgets.append({"id": f"k{tv['table_id']}", "type": "kpi", "title": f"{tv['name']} rows", "table_id": tv["table_id"],
                        "measure": {"agg": "count"}, "x": x, "y": 0, "w": 3, "h": 2})
        x += 3
    main = max(tvs, key=lambda t: t["row_count"])
    cols = main["columns"]
    distinct = {c["col"]: c.get("distinct") for c in ((profiles or {}).get(main["table_id"]) or {}).get("columns", [])}
    # a chart category needs few distinct values; grouping a near-unique column (phone numbers,
    # addresses) over a large table on every dashboard view would exhaust query memory
    cands = [c for c in cols if c["type"] == "String" and c["col"] not in ("email", "mobile", "name")
             and not any(k in c["col"] for k in ("email", "mobile", "phone", "name", "id", "alt", "address"))
             and (distinct.get(c["col"]) is None or 1 < distinct[c["col"]] <= 5000)]
    if distinct:
        cands = [c for c in cands if distinct.get(c["col"]) is not None]
        cands.sort(key=lambda c: distinct[c["col"]])
    cat = cands[0] if cands else None
    date = next((c for c in cols if c["type"] in ("Date", "DateTime")), None)
    num = next((c for c in cols if c["type"] in ("Float64", "Decimal") and not c["col"].endswith("id")), None)
    y = 2
    if date:
        widgets.append({"id": "trend", "type": "line", "title": f"{main['name']} by month", "table_id": main["table_id"],
                        "measure": {"agg": "count"}, "group_by": date["col"], "bucket": "month", "x": 0, "y": y, "w": 6, "h": 4})
    if cat:
        widgets.append({"id": "top", "type": "bar", "title": f"{main['name']} by {cat['name']}", "table_id": main["table_id"],
                        "measure": {"agg": "sum", "col": num["col"]} if num else {"agg": "count"}, "group_by": cat["col"],
                        "limit": 10, "x": 6, "y": y, "w": 6, "h": 4})
    widgets.append({"id": "rows", "type": "table", "title": f"{main['name']} sample", "table_id": main["table_id"],
                    "columns": [c["col"] for c in cols[:6]], "limit": 10, "x": 0, "y": y + 4, "w": 12, "h": 4})
    db.execute(conn, "INSERT INTO dashboards (database_id, name, is_summary, widgets) VALUES (%s, 'Summary', true, %s)",
               (database_id, db.jsonb(widgets)))
