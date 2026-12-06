"""Configuration from the shared .env file (same keys as the PHP app)."""
from __future__ import annotations

import os
import re
from pathlib import Path

_APP_DIR = Path(__file__).resolve().parents[2]
_values: dict[str, str] | None = None


def _load() -> dict[str, str]:
    global _values
    if _values is None:
        vals: dict[str, str] = {}
        env_file = Path(os.environ.get("ENV_FILE", _APP_DIR / ".env"))
        if env_file.is_file():
            for line in env_file.read_text().splitlines():
                m = re.match(r"^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*)$", line)
                if not m:
                    continue
                v = m.group(2).strip()
                if len(v) >= 2 and v[0] == v[-1] and v[0] in "\"'":
                    v = v[1:-1]
                vals[m.group(1)] = v
        for k in list(vals):
            if k in os.environ:
                vals[k] = os.environ[k]
        _values = vals
    return _values


def get(key: str, default: str | None = None) -> str | None:
    v = _load().get(key) or os.environ.get(key)
    return v if v not in (None, "") else default


def get_int(key: str, default: int) -> int:
    return int(get(key, str(default)))


def get_bool(key: str, default: bool) -> bool:
    v = get(key)
    return default if v is None else v.lower() in ("1", "true", "yes", "on")


def paths() -> dict[str, str]:
    root = (get("DATA_ROOT", "/data") or "/data").rstrip("/")
    return {
        "root": root,
        "incoming": get("DATA_INCOMING", f"{root}/incoming"),
        "staging": get("DATA_STAGING", f"{root}/staging"),
        "clickhouse": get("DATA_CLICKHOUSE", f"{root}/clickhouse"),
        "postgres": get("DATA_POSTGRES", f"{root}/postgres"),
        "exports": get("DATA_EXPORTS", f"{root}/exports"),
    }


APP_DIR = _APP_DIR
