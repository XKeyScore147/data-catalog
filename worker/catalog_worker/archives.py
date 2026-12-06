"""Archive detection (single, byte-split, spanned zip, ambiguous numbered zips) and safe extraction."""
from __future__ import annotations

import io
import os
import re
import struct
from collections import defaultdict

ZIP_LOCAL = b"PK\x03\x04"
ZIP_SPLIT = b"PK\x07\x08"
ZIP_EOCD = b"PK\x05\x06"

RE_SPLIT_BYTES = re.compile(r"^(?P<base>.+\.(?:zip|7z|tar|tar\.gz|tgz|gz|rar|csv|sql|bak|dump))\.(?P<n>\d{3,4})$", re.I)
RE_ZIP_SPAN = re.compile(r"^(?P<base>.+)\.z(?P<n>\d{2,3})$", re.I)
RE_NUMBERED_ZIP = re.compile(r"^(?P<base>.+?)[_\-. ](?P<n>\d{2,4})\.zip$", re.I)
SINGLE_EXT = (".zip", ".7z", ".tar", ".tar.gz", ".tgz", ".gz", ".rar")


def _head(path: str, n: int = 4) -> bytes:
    with open(path, "rb") as f:
        return f.read(n)


def _has_eocd(path: str) -> bool:
    size = os.path.getsize(path)
    with open(path, "rb") as f:
        f.seek(max(0, size - 66000))
        return ZIP_EOCD in f.read()


def _contiguous(nums: list[int], start: int) -> list[int]:
    if not nums:
        return []
    return [i for i in range(start, max(nums) + 1) if i not in nums]


def inspect(paths: list[str]) -> dict:
    by_dir_name = {os.path.basename(p): p for p in paths}
    used: set[str] = set()
    sets = []

    # 1) byte-split: backup.zip.001, backup.zip.002 ...
    groups = defaultdict(list)
    for name, p in by_dir_name.items():
        m = RE_SPLIT_BYTES.match(name)
        if m:
            groups[m.group("base")].append((int(m.group("n")), p))
    for base, parts in groups.items():
        parts.sort()
        nums = [n for n, _ in parts]
        missing = _contiguous(nums, 1)
        sets.append({"kind": "split_bytes", "base": base, "parts": [p for _, p in parts],
                     "missing": [f"{base}.{n:03d}" for n in missing], "ok": not missing,
                     "note": "Byte-split archive; parts are read in order as one stream (no full copy)."})
        used.update(p for _, p in parts)

    # 2) spanned zip: backup.z01, backup.z02, ..., backup.zip
    spans = defaultdict(list)
    for name, p in by_dir_name.items():
        m = RE_ZIP_SPAN.match(name)
        if m and not name.lower().endswith(".zip"):
            spans[m.group("base")].append((int(m.group("n")), p))
    for base, parts in spans.items():
        parts.sort()
        final = by_dir_name.get(base + ".zip") or next((p for n, p in by_dir_name.items() if n.lower() == (base + ".zip").lower()), None)
        missing = [f"{base}.z{n:02d}" for n in _contiguous([n for n, _ in parts], 1)]
        if not final:
            missing.append(base + ".zip")
        ordered = [p for _, p in parts] + ([final] if final else [])
        sets.append({"kind": "zip_spanned", "base": base + ".zip", "parts": ordered, "missing": missing,
                     "ok": not missing, "note": "Spanned zip (.z01 ... .zip); extracted with 7z."})
        used.update(ordered)

    # 3) numbered zips: backup_001.zip ... ambiguous -> inspect
    numbered = defaultdict(list)
    for name, p in by_dir_name.items():
        if p in used:
            continue
        m = RE_NUMBERED_ZIP.match(name)
        if m:
            numbered[m.group("base")].append((int(m.group("n")), p))
    for base, parts in numbered.items():
        parts.sort()
        files = [p for _, p in parts]
        heads = [_head(p) for p in files]
        eocd = [_has_eocd(p) for p in files]
        if len(files) > 1 and (heads[0] == ZIP_SPLIT or (eocd[-1] and not any(eocd[:-1]))):
            kind, note = "split_bytes", "Inspected: only the last part has a central directory, so these are parts of one archive."
        elif all(h == ZIP_LOCAL for h in heads) and all(eocd):
            kind, note = "independent", "Inspected: each file is a complete zip archive; extracted one by one."
        else:
            kind, note = "unknown", "Could not determine the layout; check that all parts are present and uncorrupted."
        missing = [f"{base}_{n:03d}.zip" for n in _contiguous([n for n, _ in parts], min(n for n, _ in parts))]
        sets.append({"kind": kind, "base": base, "parts": files, "missing": missing, "ok": kind != "unknown" and not missing,
                     "note": note, "ambiguous_name": True})
        used.update(files)

    # 4) single archives
    for name, p in sorted(by_dir_name.items()):
        if p in used:
            continue
        if name.lower().endswith(SINGLE_EXT):
            sets.append({"kind": "single", "base": name, "parts": [p], "missing": [], "ok": True})
            used.add(p)
    return {"sets": sets, "other": [p for p in paths if p not in used]}


class ConcatFile(io.RawIOBase):
    """Seekable read-only view over ordered part files (for byte-split archives)."""

    def __init__(self, parts: list[str]):
        self.parts = parts
        self.sizes = [os.path.getsize(p) for p in parts]
        self.starts = []
        s = 0
        for n in self.sizes:
            self.starts.append(s)
            s += n
        self.total = s
        self.pos = 0
        self._fh: dict[int, object] = {}

    def readable(self):
        return True

    def seekable(self):
        return True

    def tell(self):
        return self.pos

    def seek(self, off, whence=0):
        if whence == 0:
            self.pos = off
        elif whence == 1:
            self.pos += off
        else:
            self.pos = self.total + off
        return self.pos

    def _part(self, pos):
        for i in range(len(self.parts) - 1, -1, -1):
            if pos >= self.starts[i]:
                return i
        return 0

    def readinto(self, b):
        if self.pos >= self.total:
            return 0
        i = self._part(self.pos)
        fh = self._fh.get(i)
        if fh is None:
            fh = self._fh[i] = open(self.parts[i], "rb")
        fh.seek(self.pos - self.starts[i])
        n = fh.readinto(memoryview(b)[: min(len(b), self.starts[i] + self.sizes[i] - self.pos)])
        self.pos += n
        return n

    def close(self):
        for fh in self._fh.values():
            fh.close()
        super().close()


def safe_member_path(dest: str, name: str) -> str | None:
    """Reject absolute paths, '..' traversal, and anything resolving outside dest."""
    name = name.replace("\\", "/")
    if name.startswith("/") or re.match(r"^[A-Za-z]:", name):
        return None
    target = os.path.realpath(os.path.join(dest, name))
    if target != os.path.realpath(dest) and not target.startswith(os.path.realpath(dest) + os.sep):
        return None
    return target


def _zip_is_spanned_disk(fobj) -> bool:
    fobj.seek(0, 2)
    size = fobj.tell()
    fobj.seek(max(0, size - 66000))
    tail = fobj.read()
    i = tail.rfind(ZIP_EOCD)
    if i < 0:
        return False
    disk, = struct.unpack("<H", tail[i + 4:i + 6])
    return disk != 0
