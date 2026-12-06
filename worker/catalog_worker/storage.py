"""HDD mount and free-space checks (mirrors src/Storage.php)."""
from __future__ import annotations

import os
import shutil

from . import config


def _unescape(s: str) -> str:
    import re

    return re.sub(r"\\([0-7]{3})", lambda m: chr(int(m.group(1), 8)), s)


def mount_source(path: str) -> str | None:
    real = os.path.realpath(path)
    try:
        with open("/proc/self/mountinfo") as f:
            for line in f:
                parts = line.split()
                if len(parts) > 4 and _unescape(parts[4]) == real:
                    sep = parts.index("-")
                    return parts[sep + 2]
    except OSError:
        pass
    return None


def status() -> dict:
    p = config.paths()
    root = p["root"]
    errors = []
    require = config.get_bool("DATA_REQUIRE_MOUNT", True)
    mounted = os.path.ismount(root)
    if require and not mounted:
        errors.append({"code": "not_mounted",
                       "message": f"{root} is not a mount point; refusing to write data to the system SSD.",
                       "fix": f"Mount the HDD at {root} (sudo mount {root}) and restart the worker."})
    device = config.get("DATA_DEVICE")
    if require and mounted and device and not device.startswith(("UUID=", "LABEL=")):
        src = mount_source(root)
        if src and os.path.realpath(src) != os.path.realpath(device):
            errors.append({"code": "wrong_device", "message": f"{root} is mounted from {src}, expected {device}.",
                           "fix": "Mount the configured HDD or correct DATA_DEVICE in .env."})
    try:
        usage = shutil.disk_usage(root)
        min_free = config.get_int("DATA_MIN_FREE_GB", 50) * 1024 ** 3
        if usage.free < min_free:
            errors.append({"code": "low_space",
                           "message": f"Only {usage.free / 1024 ** 3:.1f} GiB free on {root} (minimum {config.get_int('DATA_MIN_FREE_GB', 50)} GiB).",
                           "fix": "Delete old exports/staging files or add capacity."})
    except OSError as e:
        errors.append({"code": "missing_dir", "message": f"{root}: {e}", "fix": "Create the data directories."})
    for k in ("incoming", "staging", "exports"):
        if not os.path.isdir(p[k]):
            errors.append({"code": "missing_dir", "message": f"Directory {p[k]} does not exist.",
                           "fix": "Run scripts/check_storage.sh --create-dirs"})
    return {"ok": not errors, "errors": errors, "paths": p}
