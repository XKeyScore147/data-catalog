"""Restore a SQL dump / backup into an isolated staging instance on the HDD.

The instance listens only on a Unix socket inside staging/job_<id>/ (no TCP), runs with its
own data directory, and is registered as a saved connection so the normal connector-based
import wizard can select tables from it. Stop it afterwards from Job Center (cleanup job).

Supported: PostgreSQL (plain + custom pg_dump), MySQL/MariaDB (mysqldump), MongoDB
(mongodump archive/directory; requires mongod + mongorestore). SQL Server .bak files need a
SQL Server instance (see README).
"""
from __future__ import annotations

import glob
import gzip
import os
import re
import shutil
import signal
import socket
import subprocess
import time

from .. import config, db
from ..queue import Cancelled, Interrupted


def _run_as() -> list[str]:
    u = config.get("STAGING_RUN_AS")
    return ["runuser", "-u", u, "--"] if u and os.geteuid() == 0 else []


def _sh(ctx, args, **kw):
    r = subprocess.run(_run_as() + args, capture_output=True, text=True, **kw)
    if r.returncode != 0:
        raise RuntimeError(f"{os.path.basename(args[0])} failed: {(r.stderr or r.stdout)[-1500:]}")
    return r


def _free_port() -> int:
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    p = s.getsockname()[1]
    s.close()
    return p


def _pg_bin(name):
    found = sorted(glob.glob(f"/usr/lib/postgresql/*/bin/{name}"))
    return found[-1] if found else (shutil.which(name) or name)


def _space_check(ctx, path, base):
    """Fail early instead of filling the disk hours into a restore."""
    size = os.path.getsize(path)
    with open(path, "rb") as fh:
        gz = fh.read(2) == b"\x1f\x8b"
    need = int(size * (6 if gz else 1.6))      # restored tables + indexes are usually 1-1.5x a plain dump
    free = shutil.disk_usage(base).free
    ctx.log(f"Dump is {size / 1e9:,.1f} GB{' (gzip)' if gz else ''}; {free / 1e9:,.0f} GB free in staging; "
            f"about {need / 1e9:,.0f} GB may be needed")
    if free < need:
        raise RuntimeError(f"Not enough free space in {base}: {free / 1e9:,.0f} GB free, about {need / 1e9:,.0f} GB needed "
                           "to restore this dump. Free up space on the data disk and retry.")


def _feed(ctx, path, args, err_path, ignore_exit=False):
    """Stream the dump (gzip or plain) into a client's stdin with byte progress and cancellation checks.

    Progress counts bytes of the file on disk, so it is accurate for gzip dumps too."""
    total = os.path.getsize(path)
    raw = open(path, "rb", buffering=0)
    src = gzip.GzipFile(fileobj=raw) if raw.read(2) == b"\x1f\x8b" else raw
    raw.seek(0)
    with open(err_path, "wb") as err:
        proc = subprocess.Popen(_run_as() + args, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=err)
        t0 = last_check = time.monotonic()
        try:
            while True:
                chunk = src.read(4 << 20)
                if not chunk:
                    break
                try:
                    proc.stdin.write(chunk)
                except BrokenPipeError:
                    break                                   # client exited; its stderr says why
                now = time.monotonic()
                done = raw.tell()
                rate = done / max(now - t0, 1)
                ctx.set_progress(phase="restoring dump", bytes=done, total_bytes=total,
                                 rate_mb_s=round(rate / 1e6, 1), eta_seconds=int((total - done) / rate) if rate else None)
                if now - last_check > 5:
                    last_check = now
                    ctx.check()                             # cancel / worker shutdown
            proc.stdin.close()
            rc = proc.wait()
        except (Cancelled, Interrupted):
            proc.kill()
            proc.wait()
            raise
        finally:
            raw.close()
    tail = open(err_path, "rb").read()[-200_000:].decode("utf-8", "replace")
    errs = [l for l in tail.splitlines() if "ERROR" in l]
    if errs:
        ctx.log(f"{len(errs)}+ statement error(s) during restore (skipped, see {err_path}); first: {errs[0][:300]}", "warn")
    if rc != 0 and not ignore_exit:
        raise RuntimeError(f"{os.path.basename(args[0])} exited with code {rc}: {tail[-1500:]}")
    ctx.set_progress(force=True, phase="restore finished", bytes=total, total_bytes=total)


def run(ctx) -> dict:
    p = ctx.payload
    path, engine = p["path"], p["engine"]
    base = os.path.join(config.paths()["staging"], f"job_{ctx.id}")
    os.makedirs(base, exist_ok=True)
    u = config.get("STAGING_RUN_AS")
    if u and os.geteuid() == 0:
        shutil.chown(base, user=u)
    ctx.set_progress(force=True, phase=f"restoring {engine} dump", bytes=0, total_bytes=None)
    if engine in ("postgresql", "mysql") and os.path.isfile(path) and not ctx.checkpoint.get("restored"):
        _space_check(ctx, path, base)
        if (ctx.job.get("attempts") or 1) > 1:
            ctx.log("Restore was interrupted; starting it again from the beginning", "warn")
    if engine == "postgresql":
        cfg = _restore_pg(ctx, path, base, p.get("format"))
        ctype = "postgresql"
    elif engine == "mysql":
        cfg = _restore_mysql(ctx, path, base)
        ctype = "mysql"
    elif engine == "mongodb":
        cfg = _restore_mongo(ctx, path, base, p.get("format"))
        ctype = "mongodb"
    else:
        raise ValueError(f"automatic restore is not supported for {engine}")
    cfg["staging_job_id"] = ctx.id
    row = db.one(ctx.conn, "INSERT INTO connections (name, type, config, created_by) VALUES (%s, %s, %s, %s) RETURNING id",
                 (f"Staging restore of {os.path.basename(path)} (job {ctx.id})", ctype, db.jsonb(cfg), ctx.job.get("created_by")))
    ctx.log(f"Staging instance ready; registered as connection {row['id']}. Continue in the import wizard.")
    return {"connection_id": row["id"], "engine": engine, "instance": cfg}


def _restore_pg(ctx, path, base, fmt):
    data, sock = os.path.join(base, "pgdata"), os.path.join(base, "sock")
    os.makedirs(sock, exist_ok=True)
    u = config.get("STAGING_RUN_AS")
    if os.geteuid() == 0 and not u:
        raise PermissionError("The worker runs as root and PostgreSQL refuses to run a cluster as root. "
                              "Run the worker as its service user (deploy/systemd) or set STAGING_RUN_AS=<unprivileged user> in .env")
    if u and os.geteuid() == 0:
        shutil.chown(base, user=u)
        shutil.chown(sock, user=u)
    port = ctx.checkpoint.get("port") or _free_port()
    if not os.path.exists(os.path.join(data, "PG_VERSION")):
        _sh(ctx, [_pg_bin("initdb"), "-D", data, "-U", "restore", "--auth=trust", "-E", "UTF8"])
    ctx.save_checkpoint(port=port)
    st = subprocess.run(_run_as() + [_pg_bin("pg_ctl"), "-D", data, "status"], capture_output=True)
    if st.returncode != 0:
        _sh(ctx, [_pg_bin("pg_ctl"), "-D", data, "-l", os.path.join(base, "pg.log"), "-w", "start",
                  "-o", f"-p {port} -k {sock} -c listen_addresses='' -c fsync=off -c full_page_writes=off "
                  "-c synchronous_commit=off -c max_wal_size=16GB -c checkpoint_timeout=30min "
                  "-c shared_buffers=2GB -c maintenance_work_mem=2GB"])
    common = ["-h", sock, "-p", str(port), "-U", "restore"]
    if not ctx.checkpoint.get("restored"):
        subprocess.run(_run_as() + [_pg_bin("dropdb"), *common, "--if-exists", "restore"], capture_output=True)
        _sh(ctx, [_pg_bin("createdb"), *common, "restore"])
        ctx.log("Restoring dump into staging PostgreSQL (this can take a long time for large dumps)")
        with open(path, "rb") as fh:
            head = fh.read(5)
        if head == b"PGDMP":
            _sh(ctx, [_pg_bin("pg_restore"), *common, "-d", "restore", "--no-owner", "--no-privileges", "-j", "2", path])
        else:
            _feed(ctx, path, [_pg_bin("psql"), *common, "-d", "restore", "-q", "-v", "ON_ERROR_STOP=0"],
                  os.path.join(base, "restore-errors.log"))
        ctx.save_checkpoint(restored=True)
    return {"host": sock, "port": port, "user": "restore", "database": "restore", "data_dir": data}


def _mysql_tool(*names):
    """Find a MySQL/MariaDB binary: MYSQL_BIN_DIR first (e.g. aaPanel's /www/server/mysql/bin), then PATH."""
    bindir = config.get("MYSQL_BIN_DIR") or ""
    for n in names:
        if bindir and os.access(os.path.join(bindir, n), os.X_OK):
            return os.path.join(bindir, n)
    for n in names:
        if shutil.which(n):
            return shutil.which(n)
    return None


def _restore_mysql(ctx, path, base):
    data, sock = os.path.join(base, "mysqldata"), os.path.join(base, "mysql.sock")
    daemon = _mysql_tool("mariadbd", "mysqld")
    if not daemon:
        raise ValueError("MySQL dump restores need mysqld or mariadbd (set MYSQL_BIN_DIR if it is not on PATH)")
    ver = subprocess.run([daemon, "--version"], capture_output=True, text=True).stdout
    is_mysql = "mariadb" not in ver.lower()
    # MySQL needs its basedir (share/ files) when it is installed outside /usr, e.g. /www/server/mysql
    basedir = [f"--basedir={os.path.dirname(os.path.dirname(daemon))}"] if is_mysql else []
    user = config.get("STAGING_RUN_AS") or ("mysql" if os.geteuid() == 0 else None)
    if not os.path.isdir(os.path.join(data, "mysql")):
        inst = None if is_mysql else _mysql_tool("mariadb-install-db", "mysql_install_db")
        if inst:
            args = [inst, "--no-defaults", f"--datadir={data}", "--auth-root-authentication-method=normal", "--skip-test-db"]
        else:  # MySQL 5.7+/8: the server initializes its own data directory (root@localhost, no password)
            args = [daemon, "--no-defaults", *basedir, f"--datadir={data}", "--initialize-insecure",
                    f"--log-error={os.path.join(base, 'mysql-init.err')}"]
        if user:
            args.append(f"--user={user}")
        r = subprocess.run(args, capture_output=True, text=True)
        if r.returncode != 0 or not os.path.isdir(os.path.join(data, "mysql")):
            log = ""
            if os.path.exists(os.path.join(base, "mysql-init.err")):
                log = open(os.path.join(base, "mysql-init.err")).read()[-1000:]
            raise RuntimeError(f"initializing the staging MySQL data directory failed: {(r.stderr or log)[-1000:]}")
    if not os.path.exists(sock):
        args = [daemon, "--no-defaults", *basedir, f"--datadir={data}", f"--socket={sock}", "--skip-networking",
                f"--pid-file={os.path.join(base, 'mysql.pid')}", f"--log-error={os.path.join(base, 'mysql.err')}",
                "--innodb-flush-log-at-trx-commit=0", "--skip-log-bin", "--innodb-doublewrite=0",
                f"--innodb-buffer-pool-size={config.get('STAGING_MYSQL_BUFFER_POOL') or '8G'}", "--max-allowed-packet=1G"]
        m = re.search(r"(\d+)\.(\d+)\.(\d+)", ver)
        if is_mysql:
            args += ["--mysqlx=OFF", f"--secure-file-priv={base}"]
        if is_mysql and m and tuple(map(int, m.groups())) >= (8, 0, 30):
            args.append("--innodb-redo-log-capacity=8G")
        else:
            args.append("--innodb-log-file-size=2G")
        if user:
            args.append(f"--user={user}")
            shutil.chown(base, user=user)
        subprocess.Popen(args, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
        for _ in range(120):
            if os.path.exists(sock):
                break
            time.sleep(0.5)
        else:
            raise RuntimeError("staging MySQL/MariaDB did not start; see " + os.path.join(base, "mysql.err"))
    client = _mysql_tool("mariadb", "mysql")
    if not ctx.checkpoint.get("restored"):
        ctx.log("Restoring dump into staging MySQL/MariaDB")
        # --force: one bad statement (e.g. GTID or DEFINER lines) must not abort a many-hour restore
        _feed(ctx, path, [client, "--no-defaults", "-S", sock, "-uroot", "--max-allowed-packet=1G", "--force"],
              os.path.join(base, "restore-errors.log"))
        ctx.save_checkpoint(restored=True)
    return {"socket": sock, "user": "root", "data_dir": data}


def _restore_mongo(ctx, path, base, fmt):
    mongod, mrestore = shutil.which("mongod"), shutil.which("mongorestore")
    if not mongod or not mrestore:
        raise ValueError("mongod and mongorestore must be installed for MongoDB restores")
    data = os.path.join(base, "mongodata")
    os.makedirs(data, exist_ok=True)
    sock_dir = base
    port = ctx.checkpoint.get("port") or _free_port()
    ctx.save_checkpoint(port=port)
    subprocess.Popen(_run_as() + [mongod, "--dbpath", data, "--port", str(port), "--bind_ip", "127.0.0.1",
                                  "--unixSocketPrefix", sock_dir, "--logpath", os.path.join(base, "mongod.log")],
                     start_new_session=True, stdout=subprocess.DEVNULL)
    time.sleep(3)
    uri = f"mongodb://127.0.0.1:{port}/"
    args = [mrestore, f"--uri={uri}", "--drop"]
    args += [f"--archive={path}"] + (["--gzip"] if path.endswith(".gz") else []) if fmt == "mongodump_archive" else [path]
    _sh(ctx, args)
    return {"uri": uri, "port": port, "data_dir": data}


def stop_instance(conn, job_id: int) -> str:
    base = os.path.join(config.paths()["staging"], f"job_{job_id}")
    if os.path.isdir(os.path.join(base, "pgdata")):
        subprocess.run(_run_as() + [_pg_bin("pg_ctl"), "-D", os.path.join(base, "pgdata"), "stop", "-m", "fast"], capture_output=True)
    pid_file = os.path.join(base, "mysql.pid")
    if os.path.exists(pid_file):
        try:
            os.kill(int(open(pid_file).read().strip()), signal.SIGTERM)
        except (OSError, ValueError):
            pass
    db.execute(conn, "DELETE FROM connections WHERE (config->>'staging_job_id')::bigint = %s", (job_id,))
    shutil.rmtree(base, ignore_errors=True)
    return base
