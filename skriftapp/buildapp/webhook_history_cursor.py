"""Opaque cursors for the device's history reads.

A cursor carries one keyset position (a row time to the microsecond and the row id)
and an HMAC over that position and the request's binding: the read, the device, its
current pairing and the hook or project scope. Opening a cursor under any other
binding, under another key, or in any but its one canonical spelling is a
``CursorConflict``; the caller restarts from the first page. Nothing in a cursor is
secret, but it is unforgeable, so a page boundary never moves between scopes.
"""

from __future__ import annotations

import base64
import binascii
import hashlib
import hmac
import json
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from uuid import UUID

MIN_KEY_BYTES = 32
MAX_CURSOR_CHARS = 256
_PURPOSE = b"build-webhook-history-cursor-v1\0"
_EPOCH = datetime(1970, 1, 1, tzinfo=timezone.utc)
_MICROSECOND = timedelta(microseconds=1)

Binding = tuple[str | int | None, ...]


class CursorConflict(Exception):
    """The cursor was not issued for this read, scope and pairing."""


@dataclass(frozen=True)
class Position:
    at: datetime
    row_id: UUID


def epoch_microseconds(moment: datetime) -> int:
    return (moment - _EPOCH) // _MICROSECOND


def _encode(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode()


def _decode(text: str) -> bytes:
    raw = base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))
    if _encode(raw) != text:
        raise ValueError("non-canonical encoding")
    return raw


class HistoryCursors:
    def __init__(self, key: bytes):
        if not isinstance(key, bytes) or len(key) < MIN_KEY_BYTES:
            raise ValueError(f"cursor key must be at least {MIN_KEY_BYTES} bytes")
        self._key = key

    def _tag(self, binding: Binding, payload: bytes) -> bytes:
        bound = json.dumps(list(binding), separators=(",", ":")).encode()
        return hmac.new(self._key, _PURPOSE + bound + b"\0" + payload, hashlib.sha256).digest()

    def issue(self, binding: Binding, position: Position) -> str:
        payload = f"{epoch_microseconds(position.at)}.{position.row_id.hex}".encode()
        return f"{_encode(payload)}.{_encode(self._tag(binding, payload))}"

    def open(self, binding: Binding, cursor: str) -> Position:
        try:
            return self._open(binding, cursor)
        except (ValueError, binascii.Error, UnicodeError):
            raise CursorConflict("cursor does not belong to this read") from None

    def _open(self, binding: Binding, cursor: str) -> Position:
        if len(cursor) > MAX_CURSOR_CHARS or not cursor.isascii():
            raise ValueError("cursor too long")
        payload_text, tag_text = cursor.split(".")
        payload = _decode(payload_text)
        if not hmac.compare_digest(_decode(tag_text), self._tag(binding, payload)):
            raise ValueError("cursor tag mismatch")
        micros, row_hex = payload.decode("ascii").split(".")
        return Position(_EPOCH + int(micros) * _MICROSECOND, UUID(hex=row_hex))
