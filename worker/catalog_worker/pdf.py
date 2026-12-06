"""Dashboard summary PDF (reportlab): KPIs, bar/line charts and tables."""
from __future__ import annotations

from reportlab.graphics.charts.barcharts import HorizontalBarChart
from reportlab.graphics.charts.lineplots import LinePlot
from reportlab.graphics.shapes import Drawing
from reportlab.lib import colors
from reportlab.lib.pagesizes import A4, landscape
from reportlab.lib.styles import getSampleStyleSheet
from reportlab.lib.units import mm
from reportlab.platypus import KeepTogether, Paragraph, SimpleDocTemplate, Spacer, Table, TableStyle

BLUE = colors.HexColor("#2563eb")


def _fmt(v):
    if isinstance(v, (int,)) or (isinstance(v, float) and v.is_integer()):
        return f"{int(v):,}"
    if isinstance(v, float):
        return f"{v:,.2f}"
    return "" if v is None else str(v)


def render_dashboard_pdf(data: dict, path: str) -> None:
    ss = getSampleStyleSheet()
    doc = SimpleDocTemplate(path, pagesize=landscape(A4), leftMargin=12 * mm, rightMargin=12 * mm, topMargin=12 * mm, bottomMargin=12 * mm)
    story = [Paragraph(f"{data['database_name']} — {data['dashboard_name']}", ss["Title"]),
             Paragraph(f"Data version {data.get('version_no')} · published {data.get('published_at') or '-'} · generated {data['generated_at']}", ss["Normal"])]
    if data.get("filters"):
        story.append(Paragraph("Filters: " + "; ".join(f"{f.get('name', f.get('col'))} {f.get('op')} {f.get('value', '')} {f.get('value2', '') or ''}" for f in data["filters"]), ss["Normal"]))
    story.append(Spacer(1, 6 * mm))
    kpis = [w for w in data["widgets"] if w["type"] == "kpi"]
    if kpis:
        t = Table([[w["title"] for w in kpis], [_fmt(w["result"].get("value")) for w in kpis]], rowHeights=[16, 26])
        t.setStyle(TableStyle([("FONTSIZE", (0, 1), (-1, 1), 16), ("TEXTCOLOR", (0, 1), (-1, 1), BLUE),
                               ("BOX", (0, 0), (-1, -1), 0.5, colors.grey), ("INNERGRID", (0, 0), (-1, -1), 0.25, colors.lightgrey)]))
        story += [t, Spacer(1, 6 * mm)]
    for w in data["widgets"]:
        if w["type"] == "kpi":
            continue
        block = [Paragraph(w["title"] + f"  <font size=7 color=grey>({w['result'].get('kind', 'exact')})</font>", ss["Heading3"])]
        res = w["result"]
        if w.get("error"):
            block.append(Paragraph(f"Error: {w['error']}", ss["Normal"]))
        elif w["type"] == "bar" and res.get("points"):
            pts = res["points"][:15]
            d = Drawing(700, 18 * len(pts) + 30)
            ch = HorizontalBarChart()
            ch.x, ch.y, ch.width, ch.height = 160, 10, 500, 18 * len(pts)
            ch.data = [[float(p["y"] or 0) for p in reversed(pts)]]
            ch.categoryAxis.categoryNames = [str(p["x"])[:28] for p in reversed(pts)]
            ch.bars[0].fillColor = BLUE
            ch.bars[0].strokeColor = None
            ch.valueAxis.valueMin = 0
            d.add(ch)
            block.append(d)
        elif w["type"] == "line" and res.get("points"):
            pts = res["points"]
            d = Drawing(700, 180)
            lp = LinePlot()
            lp.x, lp.y, lp.width, lp.height = 50, 20, 620, 140
            lp.data = [[(i, float(p["y"] or 0)) for i, p in enumerate(pts)]]
            lp.lines[0].strokeColor = BLUE
            d.add(lp)
            block.append(d)
            block.append(Paragraph(f"{pts[0]['x']} … {pts[-1]['x']}", ss["Normal"]))
        elif res.get("columns"):
            rows = [[c["name"] for c in res["columns"]]] + [[_fmt(r.get(c["col"])) for c in res["columns"]] for r in res.get("rows", [])[:25]]
            t = Table(rows, repeatRows=1)
            t.setStyle(TableStyle([("FONTSIZE", (0, 0), (-1, -1), 7), ("BACKGROUND", (0, 0), (-1, 0), colors.HexColor("#e2e8f0")),
                                   ("GRID", (0, 0), (-1, -1), 0.25, colors.lightgrey)]))
            block.append(t)
        story += [KeepTogether(block), Spacer(1, 4 * mm)]
    doc.build(story)
