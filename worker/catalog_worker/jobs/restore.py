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
import os
import shutil
import signal
import socket
import subprocess
import time

from .. import config, db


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


def run(ctx) -> dict:
    p = ctx.payload
    path, engine = p["path"], p["engine"]
    base = os.path.join(config.paths()["staging"], f"job_{ctx.id}")
    os.makedirs(base, exist_ok=True)
    u = config.get("STAGING_RUN_AS")
    if u and os.geteuid() == 0:
        shutil.chown(base, user=u)
    ctx.set_progress(force=True, phase=f"restoring {engine} dump", bytes=0, total_bytes=None)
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
                  "-o", f"-p {port} -k {sock} -c listen_addresses='' -c fsync=off -c full_page_writes=off"])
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
            cat = ["zcat", path] if head[:2] == b"\x1f\x8b" else ["cat", path]
            c1 = subprocess.Popen(cat, stdout=subprocess.PIPE)
            r = subprocess.run(_run_as() + [_pg_bin("psql"), *common, "-d", "restore", "-q", "-v", "ON_ERROR_STOP=0"],
                               stdin=c1.stdout, capture_output=True, text=True)
            c1.wait()
            errs = [l for l in r.stderr.splitlines() if "ERROR" in l]
            if errs:
                ctx.log(f"{len(errs)} statement error(s) during restore, first: {errs[0][:300]}", "warn")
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
                "--innodb-flush-log-at-trx-commit=0"]
        if is_mysql:
            args += ["--mysqlx=OFF", f"--secure-file-priv={base}"]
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
        with open(path, "rb") as fh:
            gz = fh.read(2) == b"\x1f\x8b"
        c1 = subprocess.Popen(["zcat" if gz else "cat", path], stdout=subprocess.PIPE)
        r = subprocess.run([client, "--no-defaults", "-S", sock, "-uroot", "--max-allowed-packet=1G"],
                           stdin=c1.stdout, capture_output=True, text=True)
        c1.wait()
        if r.returncode != 0:
            raise RuntimeError(f"mysql restore failed: {r.stderr[-1500:]}")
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
