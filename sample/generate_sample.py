#!/usr/bin/env python3
"""Generate the sample datasets used by the README walkthrough and the acceptance test.

  python3 sample/generate_sample.py --out /data/incoming/sample [--rows-per-file 2000]

Creates:
  retail_split/   50 CSV files -> 3 logical tables
      customers_001.csv .. customers_030.csv  (customers_017.csv uses a renamed header
                                               "Phone Number" instead of "Mobile" to exercise
                                               explicit column mapping; ~0.2% malformed rows)
      orders_001.csv    .. orders_015.csv
      products_001.csv  .. products_005.csv
  sales_history/  2 files -> Contacts (semicolon delimited) and Invoices; contains the
                  identifiers used in the API examples (+919876543210, orders@example.com)
  big/            one larger CSV for timing (--big-rows, default 1,000,000)
"""
from __future__ import annotations

import argparse
import csv
import datetime as dt
import os
import random

FIRST = ["Aarav", "Diya", "Vivaan", "Ananya", "Ishaan", "Saanvi", "Kabir", "Meera", "Arjun", "Riya", "Liam", "Emma",
         "Noah", "Olivia", "Sofia", "Omar", "Fatima", "Chen", "Yuki", "Lucas"]
LAST = ["Sharma", "Patel", "Iyer", "Khan", "Gupta", "Reddy", "Singh", "Nair", "Smith", "Garcia", "Müller", "Rossi",
        "Kim", "Tanaka", "Silva", "Haddad"]
CITIES = ["Mumbai", "Delhi", "Bengaluru", "Pune", "Chennai", "Hyderabad", "Kolkata", "Ahmedabad", "Jaipur", "Kochi"]
CATEGORIES = ["Electronics", "Grocery", "Fashion", "Home", "Books", "Toys", "Sports", "Beauty"]
STATUSES = ["delivered", "shipped", "cancelled", "returned", "pending"]


def mobile(rng: random.Random, i: int) -> str:
    n = f"9{rng.randint(100000000, 999999999)}"
    fmt = i % 4
    if fmt == 0:
        return f"+91 {n[:5]} {n[5:]}"
    if fmt == 1:
        return n                      # local format (country = IN)
    if fmt == 2:
        return "0" + n                # trunk prefix
    return f"+91-{n}"


def write_csv(path, header, rows, delimiter=","):
    with open(path, "w", newline="", encoding="utf-8") as f:
        w = csv.writer(f, delimiter=delimiter)
        w.writerow(header)
        w.writerows(rows)


def retail(out: str, per_file: int, rng: random.Random) -> dict:
    d = os.path.join(out, "retail_split")
    os.makedirs(d, exist_ok=True)
    counts = {"customers": 0, "orders": 0, "products": 0, "malformed": 0}
    cid = 0
    start = dt.date(2023, 1, 1)
    for fi in range(1, 31):
        header = ["Customer ID", "Name", "Email", "Mobile", "City", "Signup Date", "Lifetime Value"]
        if fi == 17:
            header[3] = "Phone Number"
        rows = []
        for _ in range(per_file):
            cid += 1
            name = f"{rng.choice(FIRST)} {rng.choice(LAST)}"
            email = f"{name.split()[0].lower()}.{cid}@example.{'com' if cid % 3 else 'in'}"
            if cid % 97 == 0:
                email = email.upper()                      # normalization case
            rows.append([cid, name, email, mobile(rng, cid), rng.choice(CITIES),
                         (start + dt.timedelta(days=rng.randint(0, 700))).isoformat(),
                         f"{rng.uniform(0, 50000):.2f}"])
        # malformed rows: wrong field count / bad date
        for k in range(max(1, per_file // 500)):
            rows.insert(rng.randint(0, len(rows)), ["x", "Broken Row"] if k % 2 == 0 else
                        [999999000 + k, "Bad Date", "bad@example.com", "", "Pune", "31/31/2023", "1"])
            counts["malformed"] += 1
        counts["customers"] += per_file
        write_csv(os.path.join(d, f"customers_{fi:03d}.csv"), header, rows)
    oid = 0
    for fi in range(1, 16):
        rows = []
        for _ in range(per_file):
            oid += 1
            rows.append([oid, rng.randint(1, cid), f"SKU-{rng.randint(1, 500):04d}", rng.randint(1, 5),
                         f"{rng.uniform(100, 20000):.2f}", rng.choice(STATUSES),
                         (dt.datetime(2024, 1, 1) + dt.timedelta(minutes=rng.randint(0, 525600))).strftime("%Y-%m-%d %H:%M:%S")])
        counts["orders"] += per_file
        write_csv(os.path.join(d, f"orders_{fi:03d}.csv"),
                  ["Order ID", "Customer ID", "SKU", "Quantity", "Amount", "Status", "Ordered At"], rows)
    pid = 0
    for fi in range(1, 6):
        rows = []
        for _ in range(100):
            pid += 1
            rows.append([f"SKU-{pid:04d}", f"Product {pid}", rng.choice(CATEGORIES), f"{rng.uniform(50, 9000):.2f}",
                         "true" if pid % 5 else "false"])
        counts["products"] += 100
        write_csv(os.path.join(d, f"products_{fi:03d}.csv"), ["SKU", "Title", "Category", "Price", "Active"], rows)
    return counts


def sales_history(out: str, rng: random.Random) -> None:
    d = os.path.join(out, "sales_history")
    os.makedirs(d, exist_ok=True)
    rows = [
        [1, "Orders Desk", "orders@example.com", "+919876543210", "9876543210", "Mumbai"],
        [2, "Orders Desk (Pune branch)", "Orders@Example.com", "09876543210", "", "Pune"],  # same ids, different address
        [3, "Ravi Kumar", "ravi.kumar@example.in", "+91 99887 76655", "", "Delhi"],
    ]
    for i in range(4, 2001):
        rows.append([i, f"{rng.choice(FIRST)} {rng.choice(LAST)}", f"contact{i}@example.net", mobile(rng, i),
                     mobile(rng, i + 7) if i % 3 == 0 else "", rng.choice(CITIES)])
    write_csv(os.path.join(d, "contacts.csv"), ["id", "full_name", "email", "mobile", "alt_mobile", "city"], rows, ";")
    inv = [[f"INV-{i:05d}", rng.randint(1, 2000), f"{rng.uniform(100, 99999):.2f}",
            (dt.date(2022, 1, 1) + dt.timedelta(days=rng.randint(0, 900))).isoformat(),
            "orders@example.com" if i % 250 == 0 else f"billing{i}@example.net"] for i in range(1, 5001)]
    write_csv(os.path.join(d, "invoices.csv"), ["invoice_no", "contact_id", "total", "invoice_date", "billing_email"], inv)


def big(out: str, rows: int, rng: random.Random) -> None:
    d = os.path.join(out, "big")
    os.makedirs(d, exist_ok=True)
    with open(os.path.join(d, "events_big.csv"), "w", newline="") as f:
        w = csv.writer(f)
        w.writerow(["event_id", "user_email", "mobile", "event_type", "amount", "event_time", "city"])
        t0 = dt.datetime(2024, 1, 1)
        types = ["view", "click", "cart", "purchase", "refund"]
        for i in range(1, rows + 1):
            w.writerow([i, f"user{i % 200000}@example.com", f"+9198{i % 100000000:08d}", types[i % 5],
                        f"{(i * 37) % 10000 / 7:.2f}", (t0 + dt.timedelta(seconds=i * 13)).strftime("%Y-%m-%d %H:%M:%S"),
                        CITIES[i % len(CITIES)]])


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default="/data/incoming/sample")
    ap.add_argument("--rows-per-file", type=int, default=2000)
    ap.add_argument("--big-rows", type=int, default=1_000_000)
    ap.add_argument("--seed", type=int, default=42)
    a = ap.parse_args()
    rng = random.Random(a.seed)
    counts = retail(a.out, a.rows_per_file, rng)
    sales_history(a.out, rng)
    if a.big_rows:
        big(a.out, a.big_rows, rng)
    print(f"sample written to {a.out}: {counts}")


if __name__ == "__main__":
    main()
