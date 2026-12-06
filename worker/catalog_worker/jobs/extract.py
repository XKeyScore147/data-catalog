"""Archive extraction into the job's staging directory (resumable per member).

Restrictions: members are written only under staging/job_<id>/extracted; absolute paths,
'..' traversal and symlinks are skipped; total uncompressed size is checked against free space.
"""
from __future__ import annotations

import os
import shutil
import subprocess
import tarfile
import zipfile

from .. import config, db
from ..archives import ConcatFile, _zip_is_spanned_disk, safe_member_path


def run(ctx) -> dict:
    s = ctx.payload["set"]
    parts = s["parts"]
    for p in parts:
        if not os.path.isfile(p):
            raise FileNotFoundError(f"missing archive part {p}")
    if s.get("missing"):
        raise ValueError(f"archive set is incomplete, missing: {', '.join(s['missing'])}")
    dest = os.path.join(config.paths()["staging"], f"job_{ctx.id}", "extracted")
    os.makedirs(dest, exist_ok=True)
    done = set(ctx.checkpoint.get("members_done", []))
    total = sum(os.path.getsize(p) for p in parts)
    ctx.set_progress(force=True, phase="extracting", bytes=0, total_bytes=total)
    kind = s["kind"]
    if kind == "independent":
        n = 0
        for i, p in enumerate(parts):
            sub = os.path.join(dest, os.path.splitext(os.path.basename(p))[0])
            os.makedirs(sub, exist_ok=True)
            n += _extract_zip(ctx, zipfile.ZipFile(p), sub, done, prefix=f"{i}:")
        files = n
    elif kind == "zip_spanned":
        files = _extract_7z(ctx, parts[0] if parts[0].lower().endswith(".z01") else parts[-1], dest)
    else:
        f = ConcatFile(parts) if len(parts) > 1 else open(parts[0], "rb")
        name = s["base"].lower()
        try:
            if zipfile.is_zipfile(f):
                f.seek(0)
                if _zip_is_spanned_disk(f):
                    f.close()
                    return {"files": _extract_7z(ctx, parts[0], dest), "dest": dest}
                f.seek(0)
                files = _extract_zip(ctx, zipfile.ZipFile(f), dest, done)
            elif name.endswith((".tar", ".tar.gz", ".tgz")) or _is_tar(f):
                f.seek(0)
                files = _extract_tar(ctx, f, dest, done)
            elif name.endswith(".gz"):
                import gzip

                f.seek(0)
                out = os.path.join(dest, os.path.basename(s["base"])[:-3])
                with gzip.open(f) as g, open(out, "wb") as o:
                    shutil.copyfileobj(g, o, 8 * 1024 * 1024)
                files = 1
            elif name.endswith((".7z", ".rar")):
                files = _extract_7z(ctx, parts[0], dest)
            elif len(parts) > 1:
                # plain byte-split file (e.g. dump.sql.001 ...): concatenate
                out = os.path.join(dest, os.path.basename(s["base"]))
                f.seek(0)
                with open(out, "wb") as o:
                    shutil.copyfileobj(f, o, 8 * 1024 * 1024)
                files = 1
            else:
                raise ValueError("unsupported archive format")
        finally:
            f.close()
    return {"files": files, "dest": dest}


def _is_tar(f) -> bool:
    try:
        f.seek(0)
        tarfile.open(fileobj=f, mode="r:*").next()
        return True
    except Exception:  # noqa: BLE001
        return False


def _check_space(dest, need):
    free = shutil.disk_usage(dest).free
    min_free = config.get_int("DATA_MIN_FREE_GB", 50) * 1024 ** 3
    if need + min_free > free:
        raise ValueError(f"Not enough space in staging: need {need / 1e9:.1f} GB plus {min_free / 1e9:.0f} GB reserve, "
                         f"{free / 1e9:.1f} GB free")


def _extract_zip(ctx, zf: zipfile.ZipFile, dest, done, prefix="") -> int:
    infos = zf.infolist()
    _check_space(dest, sum(i.file_size for i in infos if prefix + i.filename not in done))
    n = 0
    for info in infos:
        key = prefix + info.filename
        if info.is_dir() or key in done:
            continue
        mode = (info.external_attr >> 16) & 0o170000
        if mode == 0o120000:
            ctx.log(f"Skipped symlink {info.filename}", "warn")
            continue
        target = safe_member_path(dest, info.filename)
        if target is None:
            ctx.log(f"Skipped unsafe path {info.filename}", "warn")
            continue
        os.makedirs(os.path.dirname(target), exist_ok=True)
        with zf.open(info) as src, open(target + ".part", "wb") as out:
            shutil.copyfileobj(src, out, 8 * 1024 * 1024)
        os.replace(target + ".part", target)
        done.add(key)
        n += 1
        ctx.progress["bytes"] = ctx.progress.get("bytes", 0) + info.compress_size
        ctx.save_checkpoint(members_done=sorted(done))
        ctx.check()
    return n


def _extract_tar(ctx, f, dest, done) -> int:
    n = 0
    with tarfile.open(fileobj=f, mode="r|*") as tf:
        for m in tf:
            if not m.isfile() or m.name in done:
                continue
            target = safe_member_path(dest, m.name)
            if target is None:
                ctx.log(f"Skipped unsafe path {m.name}", "warn")
                continue
            os.makedirs(os.path.dirname(target), exist_ok=True)
            src = tf.extractfile(m)
            with open(target + ".part", "wb") as out:
                shutil.copyfileobj(src, out, 8 * 1024 * 1024)
            os.replace(target + ".part", target)
            done.add(m.name)
            n += 1
            ctx.progress["bytes"] = f.tell() if hasattr(f, "tell") else 0
            ctx.save_checkpoint(members_done=sorted(done))
            ctx.check()
    return n


def _extract_7z(ctx, first_part, dest) -> int:
    exe = shutil.which("7z") or shutil.which("7za") or shutil.which("7zz")
    if not exe:
        raise ValueError("7z is required for this archive layout: sudo apt install 7zip")
    # list first to reject unsafe member paths before extracting
    lst = subprocess.run([exe, "l", "-slt", "-ba", first_part], capture_output=True, text=True, timeout=600)
    names = [l[7:] for l in lst.stdout.splitlines() if l.startswith("Path = ")]
    bad = [n for n in names if safe_member_path(dest, n) is None]
    if bad:
        raise ValueError(f"archive contains unsafe paths: {bad[:5]}")
    ctx.log(f"Extracting with 7z ({len(names)} entries)")
    r = subprocess.run([exe, "x", "-y", "-snl-", f"-o{dest}", first_part], capture_output=True, text=True)
    if r.returncode != 0:
        raise RuntimeError(f"7z failed: {r.stderr[-800:] or r.stdout[-800:]}")
    # remove any symlinks that slipped through
    for root, _d, files in os.walk(dest):
        for fn in files:
            p = os.path.join(root, fn)
            if os.path.islink(p):
                os.unlink(p)
    return len([n for n in names if not n.endswith("/")])


def on_cancel(ctx):
    pass
