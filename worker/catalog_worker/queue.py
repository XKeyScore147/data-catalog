"""Durable PostgreSQL-backed job queue: atomic claims, leases, heartbeats, recovery.

Claim rules
  * A job is claimable when it is queued (and run_after has passed) OR when it is
    running/cancelling but its lease expired (the worker holding it died).
  * Claims are serialized with a transaction-scoped advisory lock so the global
    WORKER_MAX_HEAVY_JOBS limit holds across all worker processes; FOR UPDATE SKIP LOCKED
    keeps claims non-blocking.
  * A worker that restarts with the same WORKER_ID immediately requeues jobs it still
    holds (no need to wait for the lease to expire).
"""
from __future__ import annotations

import logging
import threading
import time

from . import config, db

log = logging.getLogger("queue")
CLAIM_LOCK = 727001


class Interrupted(Exception):
    """Worker is shutting down; job is requeued and resumes from its checkpoint."""


class Cancelled(Exception):
    """User cancelled the job."""


def lease_seconds() -> int:
    return config.get_int("WORKER_LEASE_SECONDS", 60)


def max_heavy(conn) -> int:
    row = db.one(conn, "SELECT value FROM settings WHERE key = 'worker_max_heavy_jobs'")
    if row and row["value"] is not None:
        try:
            return int(row["value"])
        except (TypeError, ValueError):
            pass
    return config.get_int("WORKER_MAX_HEAVY_JOBS", 2)


def claim(conn, worker_id: str, allow_heavy: bool = True) -> dict | None:
    with db.tx(conn):
        db.execute(conn, "SELECT pg_advisory_xact_lock(%s)", (CLAIM_LOCK,))
        heavy_limit = max_heavy(conn) if allow_heavy else 0
        row = db.one(
            conn,
            """
            WITH running_heavy AS (
                SELECT count(*) AS c FROM jobs
                 WHERE heavy AND status IN ('running','cancelling') AND lease_expires_at > now()
            )
            UPDATE jobs SET
                status = CASE WHEN status = 'cancelling' THEN 'cancelling' ELSE 'running' END,
                lease_owner = %(w)s,
                lease_expires_at = now() + make_interval(secs => %(lease)s),
                attempts = attempts + 1,
                started_at = coalesce(started_at, now()),
                heartbeat_at = now(),
                error = NULL
            WHERE id = (
                SELECT id FROM jobs
                 WHERE ((status = 'queued' AND run_after <= now())
                        OR (status IN ('running','cancelling') AND lease_expires_at < now()))
                   AND (NOT heavy OR (SELECT c FROM running_heavy) < %(hl)s)
                 ORDER BY priority, id
                 LIMIT 1
                 FOR UPDATE SKIP LOCKED)
            RETURNING *
            """,
            {"w": worker_id, "lease": lease_seconds(), "hl": heavy_limit},
        )
    return row


def requeue_own(conn, worker_id: str) -> int:
    """On startup: jobs still leased to this worker id were interrupted by a crash/restart."""
    rows = db.all(
        conn,
        """UPDATE jobs SET status = CASE WHEN status='cancelling' THEN 'cancelling' ELSE 'queued' END,
                         lease_owner = NULL, lease_expires_at = now() - interval '1 second'
            WHERE lease_owner = %s AND status IN ('running','cancelling') RETURNING id""",
        (worker_id,),
    )
    for r in rows:
        db.execute(conn, "INSERT INTO job_logs (job_id, level, message) VALUES (%s, 'warn', %s)",
                   (r["id"], f"Worker {worker_id} restarted; job will resume from its last checkpoint"))
    if rows:
        log.warning("requeued %s job(s) interrupted on previous run of %s", len(rows), worker_id)
    return len(rows)


class JobContext:
    """Handed to job handlers: logging, progress, checkpoints, cancellation/stop checks."""

    def __init__(self, conn, job: dict, worker_id: str, stop_event: threading.Event):
        self.conn = conn
        self.job = job
        self.id = job["id"]
        self.worker_id = worker_id
        self.stop_event = stop_event
        self.payload = job["payload"] or {}
        self.checkpoint = job["checkpoint"] or {}
        self.progress = job["progress"] or {}
        self._last_progress_write = 0.0

    # -- logging -----------------------------------------------------------
    def log(self, message: str, level: str = "info") -> None:
        log.log(logging.WARNING if level in ("warn", "error") else logging.INFO, "job %s: %s", self.id, message)
        db.execute(self.conn, "INSERT INTO job_logs (job_id, level, message) VALUES (%s, %s, %s)", (self.id, level, message[:4000]))

    # -- progress / checkpoint ----------------------------------------------
    def set_progress(self, force: bool = False, **kv) -> None:
        self.progress.update(kv)
        now = time.monotonic()
        if force or now - self._last_progress_write > 1.0:
            self._last_progress_write = now
            self._write("progress = %s", (db.jsonb(self.progress),))

    def save_checkpoint(self, **kv) -> None:
        self.checkpoint.update(kv)
        self._write("checkpoint = %s, progress = %s", (db.jsonb(self.checkpoint), db.jsonb(self.progress)))

    def _write(self, set_sql: str, params: tuple) -> None:
        n = db.execute(
            self.conn,
            f"UPDATE jobs SET {set_sql}, heartbeat_at = now() WHERE id = %s AND lease_owner = %s",
            params + (self.id, self.worker_id),
        )
        if n == 0:
            raise Interrupted("lease lost")

    # -- control ------------------------------------------------------------
    def check(self) -> None:
        """Call between units of work (chunks)."""
        if self.stop_event.is_set():
            raise Interrupted("worker stopping")
        row = db.one(self.conn, "SELECT status, lease_owner FROM jobs WHERE id = %s", (self.id,))
        if row is None or row["lease_owner"] != self.worker_id:
            raise Interrupted("lease lost")
        if row["status"] == "cancelling":
            raise Cancelled()


def heartbeat(conn, worker_id: str) -> None:
    db.execute(
        conn,
        """UPDATE jobs SET lease_expires_at = now() + make_interval(secs => %s), heartbeat_at = now()
            WHERE lease_owner = %s AND status IN ('running','cancelling')""",
        (lease_seconds(), worker_id),
    )


def finish(conn, job_id: int, worker_id: str, status: str, error: str | None = None, result: dict | None = None,
           progress: dict | None = None) -> None:
    db.execute(
        conn,
        """UPDATE jobs SET status = %s, error = %s, result = coalesce(%s, result), progress = coalesce(%s, progress),
                          finished_at = now(), lease_owner = NULL, lease_expires_at = NULL
            WHERE id = %s AND lease_owner = %s""",
        (status, error, db.jsonb(result) if result is not None else None,
         db.jsonb(progress) if progress is not None else None, job_id, worker_id),
    )


def release(conn, job_id: int, worker_id: str, retry_delay: int = 0, count_attempt: bool = False) -> None:
    """Put a job back in the queue (graceful stop or retryable error)."""
    db.execute(
        conn,
        """UPDATE jobs SET status = CASE WHEN status='cancelling' THEN 'cancelling' ELSE 'queued' END,
                          lease_owner = NULL, lease_expires_at = now() - interval '1 second',
                          run_after = now() + make_interval(secs => %s),
                          attempts = CASE WHEN %s THEN attempts ELSE greatest(attempts - 1, 0) END
            WHERE id = %s AND lease_owner = %s""",
        (retry_delay, count_attempt, job_id, worker_id),
    )


def enqueue(conn, type_: str, payload: dict, database_id: str | None, title: str, heavy: bool,
            priority: int = 100, created_by: int | None = None) -> int:
    row = db.one(
        conn,
        """INSERT INTO jobs (type, heavy, priority, database_id, title, payload, created_by)
           VALUES (%s, %s, %s, %s, %s, %s, %s) RETURNING id""",
        (type_, heavy, priority, database_id, title, db.jsonb(payload), created_by),
    )
    return row["id"]
