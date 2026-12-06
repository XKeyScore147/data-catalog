"""PostgreSQL access (psycopg 3)."""
from __future__ import annotations

import json
from contextlib import contextmanager

import psycopg
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb

from . import config


def connect(autocommit: bool = True) -> psycopg.Connection:
    conn = psycopg.connect(
        host=config.get("PG_HOST", "127.0.0.1"),
        port=config.get("PG_PORT", "5432"),
        dbname=config.get("PG_DATABASE", "data_catalog"),
        user=config.get("PG_USER"),
        password=config.get("PG_PASSWORD"),
        row_factory=dict_row,
        autocommit=autocommit,
        application_name="data-catalog-worker",
    )
    return conn


@contextmanager
def tx(conn: psycopg.Connection):
    """Explicit transaction on an autocommit connection."""
    with conn.transaction():
        yield conn


def one(conn, sql: str, params=()):
    with conn.cursor() as cur:
        cur.execute(sql, params)
        return cur.fetchone()


def all(conn, sql: str, params=()):  # noqa: A001 - mirrors PHP Db::all
    with conn.cursor() as cur:
        cur.execute(sql, params)
        return cur.fetchall()


def execute(conn, sql: str, params=()) -> int:
    with conn.cursor() as cur:
        cur.execute(sql, params)
        return cur.rowcount


def jsonb(v) -> Jsonb:
    return Jsonb(v)


def dumps(v) -> str:
    return json.dumps(v, default=str)
