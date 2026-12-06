"""SQL dump / backup format detection."""
from __future__ import annotations

import gzip
import os


def _peek(path: str, n: int = 65536) -> tuple[bytes, bool]:
    with open(path, "rb") as f:
        head = f.read(n)
    if head[:2] == b"\x1f\x8b":
        try:
            with gzip.open(path, "rb") as g:
                return g.read(n), True
        except OSError:
            return head, True
    return head, False


def detect(path: str) -> dict:
    if os.path.isdir(path):
        bson = [f for f in os.listdir(path) if f.endswith(".bson") or f.endswith(".bson.gz")]
        if bson or any(os.path.isdir(os.path.join(path, d)) and any(x.endswith(".bson") for x in os.listdir(os.path.join(path, d)))
                       for d in os.listdir(path)):
            return {"engine": "mongodb", "format": "mongodump_directory", "compressed": False, "restore_supported": True,
                    "notes": "Restored with mongorestore into an isolated staging mongod."}
        return {"engine": None, "format": "directory", "restore_supported": False, "notes": "No recognised dump in directory."}
    head, gz = _peek(path)
    text = head.decode("utf-8", "replace")
    out = {"compressed": gz, "size_bytes": os.path.getsize(path)}
    if head.startswith(b"PGDMP"):
        return {**out, "engine": "postgresql", "format": "pg_dump_custom", "restore_supported": True,
                "notes": "Restored with pg_restore into an isolated staging PostgreSQL cluster."}
    if "PostgreSQL database dump" in text or "pg_dump" in text[:2000]:
        return {**out, "engine": "postgresql", "format": "pg_dump_plain", "restore_supported": True,
                "notes": "Restored with psql into an isolated staging PostgreSQL cluster."}
    if "-- MySQL dump" in text or "-- MariaDB dump" in text or "/*!40101 SET" in text or "mysqldump" in text[:2000]:
        return {**out, "engine": "mysql", "format": "mysqldump", "restore_supported": True,
                "notes": "Restored with the mariadb/mysql client into an isolated staging MariaDB instance."}
    if head[:4] == b"TAPE" or b"MSSQL" in head[:4096] or b"M\x00S\x00S\x00Q\x00L" in head:
        return {**out, "engine": "sqlserver", "format": "mssql_bak", "restore_supported": False,
                "notes": "SQL Server .bak needs a SQL Server staging instance (configure SQLSERVER_STAGING_* and run RESTORE DATABASE); "
                         "then import through the SQL Server connector."}
    if head[:4] == b"\x6d\xe2\x99\x81":
        return {**out, "engine": "mongodb", "format": "mongodump_archive", "restore_supported": True,
                "notes": "Restored with mongorestore --archive into an isolated staging mongod."}
    if "CREATE TABLE" in text.upper() or "INSERT INTO" in text.upper():
        return {**out, "engine": "unknown_sql", "format": "sql_text", "restore_supported": False,
                "notes": "Generic SQL; choose the engine explicitly (MySQL or PostgreSQL) to restore."}
    return {**out, "engine": None, "format": "unknown", "restore_supported": False, "notes": "Unrecognised format."}
