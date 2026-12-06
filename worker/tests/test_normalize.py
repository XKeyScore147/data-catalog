"""Shared normalization vectors: Python (index build) must agree with PHP (search requests).
    cd worker && python3 -m pytest -q tests   (or: python3 tests/test_normalize.py)"""
import json
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
from catalog_worker import normalize  # noqa: E402

V = json.load(open(os.path.join(os.path.dirname(__file__), "..", "..", "tests", "normalization_vectors.json")))


def test_mobile():
    for c in V["mobile"]:
        assert normalize.mobile(c["raw"], c["country"]) == c["expect"], c


def test_email():
    for c in V["email"]:
        assert normalize.email(c["raw"]) == c["expect"], c


def test_mask():
    for c in V["mask"]:
        assert normalize.mask(c["type"], c["value"]) == c["expect"], c


if __name__ == "__main__":
    for f in (test_mobile, test_email, test_mask):
        f()
    print(f"{sum(len(v) for v in V.values())} normalization vectors passed (Python)")
