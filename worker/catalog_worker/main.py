"""Worker process: N job slots claiming from the PostgreSQL queue.

    python -m catalog_worker.main --id worker-1 [--slots 3] [--once]

systemd runs one process per instance (deploy/systemd/data-catalog-worker@.service).
SIGTERM: slots stop at the next chunk boundary and requeue their jobs (no attempt is
counted), so `systemctl restart` resumes imports from the last checkpoint. SIGKILL/crash:
the lease expires (WORKER_LEASE_SECONDS) or the restarted worker with the same id
requeues its jobs on startup.
"""
from __future__ import annotations

import argparse
import importlib
import logging
import os
import signal
import socket
import sys
import threading
import time
import traceback

from . import config, db, queue, storage, notify

log = logging.getLogger("worker")

HANDLERS = {
    "import": "catalog_worker.jobs.importer",
    "extract_archive": "catalog_worker.jobs.extract",
    "reindex": "catalog_worker.jobs.reindex",
    "analytics_refresh": "catalog_worker.jobs.analytics",
    "export": "catalog_worker.jobs.export",
    "restore_dump": "catalog_worker.jobs.restore",
    "cleanup": "catalog_worker.jobs.cleanup",
    "publish": "catalog_worker.jobs.publish",
    "purge_database": "catalog_worker.jobs.purge",
}
NON_RETRYABLE = (ValueError, PermissionError, FileNotFoundError, KeyError)


def run_job(conn, job: dict, worker_id: str, stop: threading.Event) -> None:
    ctx = queue.JobContext(conn, job, worker_id, stop)
    try:
        mod = importlib.import_module(HANDLERS[job["type"]])
    except (KeyError, ImportError) as e:
        ctx.log(f"No handler for job type {job['type']}: {e}", "error")
        queue.finish(conn, job["id"], worker_id, "failed", error=f"unknown job type {job['type']}")
        return
    if job["attempts"] > job["max_attempts"]:
        ctx.log(f"Giving up after {job['max_attempts']} attempts", "error")
        _final_failure(mod, ctx, job, worker_id, "Exceeded maximum attempts")
        return
    if job["status"] == "cancelling":
        _cancel(mod, ctx, worker_id)
        return
    if job["heavy"]:
        st = storage.status()
        if not st["ok"]:
            msg = st["errors"][0]["message"] + " " + st["errors"][0]["fix"]
            ctx.log(msg, "error")
            queue.release(conn, job["id"], worker_id, retry_delay=60, count_attempt=False)
            return
    ctx.log(f"Started by {worker_id} (attempt {job['attempts']})" if job["attempts"] == 1 or not ctx.checkpoint
            else f"Resumed by {worker_id} from checkpoint (attempt {job['attempts']})")
    t0 = time.time()
    try:
        result = mod.run(ctx) or {}
        result.setdefault("seconds", round(time.time() - t0, 2))
        ctx.progress.pop("current_file", None)
        ctx.progress["phase"] = "done"
        queue.finish(conn, job["id"], worker_id, "succeeded", result=result, progress=ctx.progress)
        ctx.log(f"Finished in {result['seconds']}s")
        if job["type"] == "import":
            notify.import_finished(ctx, "succeeded", result=result)
    except queue.Interrupted as e:
        log.warning("job %s interrupted: %s", job["id"], e)
        try:
            ctx.log(f"Paused ({e}); will resume from checkpoint", "warn")
        except Exception:  # noqa: BLE001
            pass
        queue.release(conn, job["id"], worker_id, count_attempt=False)
    except queue.Cancelled:
        _cancel(mod, ctx, worker_id, already_handled=True)
    except Exception as e:  # noqa: BLE001
        tb = traceback.format_exc()
        log.error("job %s failed: %s\n%s", job["id"], e, tb)
        try:
            ctx.log(f"Error: {e}", "error")
        except Exception:  # noqa: BLE001
            pass
        if isinstance(e, NON_RETRYABLE) or job["attempts"] >= job["max_attempts"]:
            _final_failure(mod, ctx, job, worker_id, str(e))
        else:
            delay = min(300, 10 * 2 ** (job["attempts"] - 1))
            ctx.log(f"Will retry in {delay}s (attempt {job['attempts']}/{job['max_attempts']})", "warn")
            queue.release(conn, job["id"], worker_id, retry_delay=delay, count_attempt=True)
            db.execute(conn, "UPDATE jobs SET error = %s WHERE id = %s", (str(e)[:2000], job["id"]))


def _final_failure(mod, ctx, job, worker_id, err):
    if hasattr(mod, "on_final_failure"):
        try:
            mod.on_final_failure(ctx, err)
        except Exception as e2:  # noqa: BLE001
            log.error("on_final_failure: %s", e2)
    queue.finish(ctx.conn, job["id"], worker_id, "failed", error=err[:2000], progress=ctx.progress)
    if job["type"] == "import":
        notify.import_finished(ctx, "failed", error=err)


def _cancel(mod, ctx, worker_id, already_handled=False):
    if not already_handled and hasattr(mod, "on_cancel"):
        mod.on_cancel(ctx)
    elif not already_handled and hasattr(mod, "discard"):
        mod.discard(ctx, "discarded")
    ctx.log("Cancelled by user", "warn")
    queue.finish(ctx.conn, ctx.id, worker_id, "cancelled", progress=ctx.progress)


def slot_loop(worker_id: str, slot: int, stop: threading.Event, once: bool) -> None:
    conn = None
    poll = config.get_int("WORKER_POLL_SECONDS", 2)
    while not stop.is_set():
        try:
            if conn is None or conn.closed:
                conn = db.connect()
            job = queue.claim(conn, worker_id)
            if job is None:
                if once:
                    return
                stop.wait(poll)
                continue
            log.info("slot %s claimed job %s (%s)", slot, job["id"], job["type"])
            run_job(conn, job, worker_id, stop)
        except Exception as e:  # noqa: BLE001 - keep the slot alive (DB restarts etc.)
            log.error("slot %s error: %s", slot, e)
            try:
                if conn is not None:
                    conn.close()
            except Exception:  # noqa: BLE001
                pass
            conn = None
            stop.wait(5)


def heartbeat_loop(worker_id: str, stop: threading.Event) -> None:
    conn = None
    interval = max(2, queue.lease_seconds() // 3)
    while not stop.is_set():
        try:
            if conn is None or conn.closed:
                conn = db.connect()
            queue.heartbeat(conn, worker_id)
        except Exception as e:  # noqa: BLE001
            log.error("heartbeat error: %s", e)
            conn = None
        stop.wait(interval)


def main(argv=None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--id", default=os.environ.get("WORKER_ID") or f"{socket.gethostname()}-1")
    ap.add_argument("--slots", type=int, default=config.get_int("WORKER_SLOTS", 3))
    ap.add_argument("--once", action="store_true", help="process available jobs then exit (tests)")
    args = ap.parse_args(argv)
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s", stream=sys.stdout)
    worker_id = args.id

    st = storage.status()
    if not st["ok"]:
        for e in st["errors"]:
            log.error("STORAGE: %s  Fix: %s", e["message"], e["fix"])
        if any(e["code"] in ("not_mounted", "wrong_device") for e in st["errors"]):
            log.error("Refusing to start: HDD not mounted at %s", st["paths"]["root"])
            return 2

    # One live process per worker id: the id owns job leases, and startup reclaims that id's leases.
    # A session-level advisory lock (held for the life of this process, released by PostgreSQL if it dies)
    # stops a second process with the same id from reclaiming jobs the first one is still running.
    id_lock = db.connect()
    if not id_lock.execute("SELECT pg_try_advisory_lock(727002, hashtext(%s)) AS ok", (worker_id,)).fetchone()["ok"]:
        log.error("Refusing to start: another worker process is already running with id %r", worker_id)
        return 3
    queue.requeue_own(id_lock, worker_id)

    stop = threading.Event()

    def on_signal(signum, _frame):
        log.warning("signal %s: finishing current chunks and requeueing jobs", signum)
        stop.set()

    signal.signal(signal.SIGTERM, on_signal)
    signal.signal(signal.SIGINT, on_signal)

    hb = threading.Thread(target=heartbeat_loop, args=(worker_id, stop), daemon=True)
    hb.start()
    threads = [threading.Thread(target=slot_loop, args=(worker_id, i, stop, args.once), name=f"slot-{i}")
               for i in range(args.slots)]
    for t in threads:
        t.start()
    log.info("worker %s started with %s slot(s)", worker_id, args.slots)
    try:
        while any(t.is_alive() for t in threads):
            for t in threads:
                t.join(timeout=0.5)
    finally:
        stop.set()
    log.info("worker %s stopped", worker_id)
    return 0


if __name__ == "__main__":
    sys.exit(main())
