"""Manual publish / rollback of a validated (or superseded) version."""
from __future__ import annotations

from .importer import publish


def run(ctx) -> dict:
    p = ctx.payload
    publish(ctx.conn, p["database_id"], int(p["version_id"]), ctx)
    return {"published_version_id": int(p["version_id"])}
