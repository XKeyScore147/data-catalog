"""Decrypt connection secrets encrypted by src/Crypto.php (AES-256-GCM, base64(nonce|tag|ct))."""
from __future__ import annotations

import base64

from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from . import config


def _key() -> bytes:
    k = config.get("APP_KEY")
    if not k:
        raise RuntimeError("APP_KEY is not configured")
    raw = base64.b64decode(k)
    if len(raw) < 32:
        raise RuntimeError("APP_KEY must be at least 32 bytes (base64)")
    return raw[:32]


def decrypt(blob: str | None) -> str | None:
    if not blob:
        return None
    raw = base64.b64decode(blob)
    nonce, tag, ct = raw[:12], raw[12:28], raw[28:]
    return AESGCM(_key()).decrypt(nonce, ct + tag, b"data-catalog").decode()
