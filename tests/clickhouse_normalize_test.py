"""The importer's SQL normalization (ClickHouse sources) must match the Python normalizer.

Needs a ClickHouse server (uses the worker's .env). Run from the app directory:
    venv/bin/python tests/clickhouse_normalize_test.py
"""
import json
import os
import random
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "worker"))
from catalog_worker import ch  # noqa: E402
from catalog_worker.jobs.importer import _sql_str, sql_email, sql_mobile  # noqa: E402
from catalog_worker.normalize import COUNTRIES, email, mobile  # noqa: E402

vec = json.load(open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "normalization_vectors.json")))
cases = [("mobile", c["raw"], c.get("country")) for c in vec["mobile"]] + [("email", c["raw"], None) for c in vec["email"]]
rnd = random.Random(7)
pieces = ["+", "00", "0", "91", "1", "44", " ", "-", "(", ")", ".", "ext 12", " x9", "#4", "\t"]
for _ in range(3000):
    s = "".join(rnd.choice(pieces + [str(rnd.randint(0, 9)) * rnd.randint(1, 4)]) for _ in range(rnd.randint(1, 9)))
    cases.append(("mobile", s, rnd.choice([None, *COUNTRIES])))
for _ in range(1500):
    local = "".join(rnd.choice("abcXYZ09._%+-'") for _ in range(rnd.randint(0, 8)))
    dom = "".join(rnd.choice("abc-9.") for _ in range(rnd.randint(0, 10)))
    cases.append(("email", rnd.choice(["", " ", "mailto:", "MAILTO:"]) + local + rnd.choice(["@", "", "@@"]) + dom + rnd.choice(["", ".com", ".IN "]), None))

fail = 0
for i in range(0, len(cases), 100):
    part = cases[i:i + 100]
    exprs = [(sql_mobile(_sql_str(r), c) if t == "mobile" else sql_email(_sql_str(r))) for t, r, c in part]
    row = ch.client().query("SELECT " + ", ".join(f"({e})" for e in exprs)).result_rows[0]
    for (t, r, c), got in zip(part, row):
        want = mobile(r, c) if t == "mobile" else email(r)
        if got != want:
            fail += 1
            if fail <= 15:
                print(f"FAIL {t} {r!r} country={c}: sql={got!r} python={want!r}")
print(f"{len(cases) - fail}/{len(cases)} SQL normalization cases match Python")
sys.exit(1 if fail else 0)
