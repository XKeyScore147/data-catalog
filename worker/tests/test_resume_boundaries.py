"""Chunk dedup tokens assume a resumed read yields exactly the chunks the first attempt would have.
Regression test for the CSV header off-by-one (fresh reads used batch_rows+1 records per batch).
    cd worker && python3 tests/test_resume_boundaries.py"""
import json
import os
import sys
import tempfile

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
from catalog_worker import config  # noqa: E402
from catalog_worker.connectors.files import CsvConnector, JsonConnector  # noqa: E402


def _root():
    """Connectors only read inside the configured import roots, so fixtures live under the staging dir."""
    d = os.path.join(config.get("DATA_STAGING", "/data/staging"), "unit-tests")
    os.makedirs(d, exist_ok=True)
    return d


def _chunks(conn, path, cursor, n):
    return [(b.start_cursor, b.end_cursor, [r.rid for r in b.rows], len(b.rejects)) for b in conn.read(path, {}, cursor, n)]


def _check(conn, path, n):
    fresh = _chunks(conn, path, {}, n)
    assert len(fresh) > 3
    for k in range(1, len(fresh)):
        assert _chunks(conn, path, fresh[k - 1][1], n) == fresh[k:], f"resume after chunk {k} differs"
    return fresh


def test_csv_resume_identical():
    with tempfile.TemporaryDirectory(dir=_root()) as d:
        p = os.path.join(d, "t.csv")
        with open(p, "w") as f:
            f.write("id,name,note\n")
            for i in range(1, 1001):
                if i % 97 == 0:
                    f.write(f'{i},"multi\nline",x\n')    # quoted newline: one record, two physical lines
                elif i % 101 == 0:
                    f.write(f"{i},broken\n")              # wrong field count: rejected, still counted
                else:
                    f.write(f"{i},n{i},y\n")
        fresh = _check(CsvConnector(), p, 64)
        assert sum(len(c[2]) for c in fresh) + sum(c[3] for c in fresh) == 1000


def test_jsonl_resume_identical():
    with tempfile.TemporaryDirectory(dir=_root()) as d:
        p = os.path.join(d, "t.jsonl")
        with open(p, "w") as f:
            for i in range(500):
                f.write(json.dumps({"i": i}) + "\n")
        _check(JsonConnector(), p, 37)


if __name__ == "__main__":
    test_csv_resume_identical()
    test_jsonl_resume_identical()
    print("resume boundary tests passed")
