"""WhatsApp notifications through Meta's WhatsApp Cloud API (direct send, no BSP).

Settings live in PostgreSQL (settings.key = 'whatsapp', edited on the Settings page); the
access token is stored encrypted with APP_KEY (same AES-GCM scheme as connection secrets).

Two message modes:
  template  an approved message template; works any time (business-initiated). Body variables:
            {{1}} database  {{2}} result  {{3}} rows imported  {{4}} rows rejected  {{5}} duration
  text      a plain text message; WhatsApp delivers it only within 24 hours of the recipient's
            last message to your business number.

Sending never raises: a notification problem must not fail or retry the import that triggered it.
The access token is never written to logs.
"""
from __future__ import annotations

import json
import logging
import re
import urllib.error
import urllib.request

from . import db
from .secrets import decrypt

log = logging.getLogger("catalog_worker.notify")
GRAPH = "https://graph.facebook.com"
_NUM = re.compile(r"^\+?[1-9]\d{6,14}$")


def mask(num: str) -> str:
    """Display form of a recipient number (shown in full; masking was removed at the admin's request)."""
    d = re.sub(r"\D", "", num or "")
    return f"+{d}" if d else "-"


def settings(conn) -> dict:
    row = db.one(conn, "SELECT value FROM settings WHERE key = 'whatsapp'")
    v = row["value"] if row else None
    if isinstance(v, str):
        v = json.loads(v)
    return v or {}


def _fmt_dur(s) -> str:
    try:
        s = int(round(float(s)))
    except (TypeError, ValueError):
        return "-"
    if s < 60:
        return f"{s}s"
    if s < 3600:
        return f"{s // 60}m {s % 60}s"
    return f"{s // 3600}h {s % 3600 // 60}m"


def _payload(cfg: dict, to: str, params: list[str], text: str) -> dict:
    to = re.sub(r"\D", "", to)
    if cfg.get("mode", "template") == "text":
        return {"messaging_product": "whatsapp", "recipient_type": "individual", "to": to, "type": "text",
                "text": {"preview_url": False, "body": text}}
    tpl = {"name": cfg.get("template_name") or "", "language": {"code": cfg.get("template_lang") or "en"}}
    if int(cfg.get("template_params", 5)) > 0:
        n = int(cfg.get("template_params", 5))
        tpl["components"] = [{"type": "body", "parameters": [{"type": "text", "text": str(p)[:1000] or "-"} for p in params[:n]]}]
    return {"messaging_product": "whatsapp", "to": to, "type": "template", "template": tpl}


def _post(cfg: dict, token: str, body: dict) -> tuple[bool, str]:
    url = f"{GRAPH}/{cfg.get('api_version') or 'v23.0'}/{cfg['phone_number_id']}/messages"
    req = urllib.request.Request(url, data=json.dumps(body).encode(), method="POST",
                                 headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=20) as r:
            data = json.loads(r.read() or b"{}")
            mid = (data.get("messages") or [{}])[0].get("id", "")
            return True, f"accepted ({mid[:18]}…)" if mid else "accepted"
    except urllib.error.HTTPError as e:
        try:
            err = json.loads(e.read() or b"{}").get("error", {})
            msg = f"HTTP {e.code}: {err.get('message', '')} (code {err.get('code', '?')})"
        except ValueError:
            msg = f"HTTP {e.code}"
        return False, msg.replace(token, "***")[:300]
    except Exception as e:  # noqa: BLE001  (network, DNS, proxy, timeout)
        return False, str(e).replace(token, "***")[:300]


def send(conn, params: list[str], text: str, force: bool = False) -> list[dict]:
    """Send to every configured recipient. Returns [{to, ok, detail}]."""
    cfg = settings(conn)
    if not force and not cfg.get("enabled"):
        return []
    missing = [k for k in ("phone_number_id", "token_enc") if not cfg.get(k)]
    if cfg.get("mode", "template") == "template" and not cfg.get("template_name"):
        missing.append("template_name")
    if missing:
        names = {"phone_number_id": "phone number ID", "token_enc": "access token", "template_name": "template name"}
        return [{"to": "-", "ok": False, "detail": "WhatsApp is not fully configured. Missing: " + ", ".join(names[k] for k in missing)}]
    try:
        token = decrypt(cfg["token_enc"]) or ""
    except Exception:  # noqa: BLE001
        return [{"to": "-", "ok": False, "detail": "The saved access token cannot be decrypted (APP_KEY changed?). Save it again."}]
    out = []
    for to in cfg.get("recipients") or []:
        if not _NUM.match(re.sub(r"[\s\-()]", "", to)):
            out.append({"to": mask(to), "ok": False, "detail": "not a valid international number"})
            continue
        ok, detail = _post(cfg, token, _payload(cfg, to, params, text))
        out.append({"to": mask(to), "ok": ok, "detail": detail})
    if not out:
        out.append({"to": "-", "ok": False, "detail": "no recipients configured"})
    return out


def import_finished(ctx, status: str, result: dict | None = None, error: str | None = None) -> None:
    """Called by the worker when an import job ends (succeeded / failed). Never raises."""
    try:
        cfg = settings(ctx.conn)
        if not cfg.get("enabled"):
            return
        if status == "succeeded" and not cfg.get("on_success", True):
            return
        if status == "failed" and not cfg.get("on_failure", True):
            return
        result = result or {}
        prog = ctx.progress or {}
        dbname = ""
        if ctx.job.get("database_id"):
            r = db.one(ctx.conn, "SELECT name FROM catalog_databases WHERE id = %s", (ctx.job["database_id"],))
            dbname = r["name"] if r else ctx.job["database_id"]
        dbname = dbname or (ctx.job.get("title") or "import")
        rows = result.get("rows", prog.get("rows", 0)) or 0
        rejected = result.get("rejected", prog.get("rejected", 0)) or 0
        dur = _fmt_dur(result.get("seconds") or ctx.job.get("elapsed_seconds"))
        word = "completed" if status == "succeeded" else "failed"
        params = [dbname, word, f"{int(rows):,}", f"{int(rejected):,}", dur]
        if status == "succeeded":
            text = (f"✅ Import completed: {dbname}\nRows imported: {int(rows):,}\nRows rejected: {int(rejected):,}\n"
                    f"Time: {dur}\nJob #{ctx.id}")
        else:
            text = f"❌ Import failed: {dbname}\nJob #{ctx.id}\nReason: {(error or 'see Job Center')[:300]}"
        results = send(ctx.conn, params, text)
        for r in results:
            ctx.log(f"WhatsApp notification to {r['to']}: {'sent' if r['ok'] else 'not sent'} - {r['detail']}",
                    "info" if r["ok"] else "warn")
    except Exception as e:  # noqa: BLE001
        log.warning("WhatsApp notification failed: %s", e)
        try:
            ctx.log(f"WhatsApp notification failed: {str(e)[:200]}", "warn")
        except Exception:  # noqa: BLE001
            pass
