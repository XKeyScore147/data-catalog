"""Identifier normalization. MUST match src/Normalizer.php (tests/normalization_vectors.json)."""
from __future__ import annotations

import re

COUNTRIES: dict[str, tuple[str, list[int], str]] = {
    "IN": ("91", [10], "0"),
    "US": ("1", [10], "1"),
    "CA": ("1", [10], "1"),
    "GB": ("44", [10], "0"),
    "AE": ("971", [9], "0"),
    "SA": ("966", [9], "0"),
    "SG": ("65", [8], ""),
    "AU": ("61", [9], "0"),
    "DE": ("49", [10, 11], "0"),
    "FR": ("33", [9], "0"),
    "PK": ("92", [10], "0"),
    "BD": ("880", [10], "0"),
    "NP": ("977", [10], "0"),
    "LK": ("94", [9], "0"),
    "ID": ("62", [9, 10, 11, 12], "0"),
    "BR": ("55", [10, 11], "0"),
    "ZA": ("27", [9], "0"),
    "NG": ("234", [10], "0"),
}

_EXT = re.compile(r"\s*(?:ext\.?|x|#)\s*\d+$", re.I)
_NONDIGIT = re.compile(r"\D+")
_EMAIL = re.compile(
    r"^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$"
)


def mobile(raw, country: str | None) -> str | None:
    if raw is None:
        return None
    s = str(raw).strip()
    if not s:
        return None
    s = _EXT.sub("", s)
    plus = s.startswith("+")
    digits = _NONDIGIT.sub("", s)
    if not digits:
        return None
    if not plus and digits.startswith("00"):
        plus = True
        digits = digits[2:]
    if plus:
        return digits if 8 <= len(digits) <= 15 else None
    c = COUNTRIES.get((country or "").upper())
    if not c:
        return None
    cc, lens, trunk = c
    n = len(digits)
    if n in lens:
        return cc + digits
    if trunk and digits.startswith(trunk) and (n - len(trunk)) in lens:
        return cc + digits[len(trunk):]
    if digits.startswith(cc) and (n - len(cc)) in lens:
        return digits
    return None


def email(raw) -> str | None:
    if raw is None:
        return None
    s = str(raw).strip().lower()
    if s.startswith("mailto:"):
        s = s[7:]
    if len(s) > 254 or not _EMAIL.match(s):
        return None
    return s


def normalize(id_type: str, raw, country: str | None = None) -> str | None:
    return mobile(raw, country) if id_type == "mobile" else email(raw)


def mask(id_type: str, value: str) -> str:
    if id_type == "email":
        local, _, domain = value.partition("@")
        keep = 1 if len(local) <= 2 else 2
        return local[:keep] + "*" * max(1, len(local) - keep) + "@" + domain
    d = value.lstrip("+")
    n = len(d)
    if n <= 4:
        return "*" * n
    return "+" + d[:2] + "*" * (n - 4) + d[-2:]
