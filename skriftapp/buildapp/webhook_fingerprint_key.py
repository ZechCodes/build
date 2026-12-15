"""The queue's fingerprint key, made and kept by the hosted app itself.

On first use the app generates 32 random bytes and commits them, wrapped, with a
marker saying a key now exists. A unique constraint settles replicas that start
together: one commit wins and every other replica reads the winner's row.

The key is stored only wrapped. The wrapping key is HKDF-SHA-256 of the app secret
under a versioned label; the wrap is AES-256-GCM under a fresh random nonce, with
the environment, the queue, the key's id and the wrap version as authenticated
data, so a row moved to another environment or queue does not open.

A deployment made before this module mounted its key as a file
(``WEBHOOK_FINGERPRINT_KEY_FILE``). A valid mounted key is imported unchanged on
first use, so calls it already fingerprinted still deduplicate; after that the mount
is optional. Only a setting that names no file counts as no mount. A file that is
present but invalid closes webhook work instead of generating a key, and so does a
mounted key that differs from the stored one: neither is ever picked silently.

``key()`` reads the stored rows and the mount on every call and unwraps only when
the rows changed, so a running replica closes, recovers or follows a restored
database exactly as a replica that has just started would.

A restored database brings its key back with it. Each wrap records which app secret
made it, as an HKDF-derived id that reveals nothing about the secret, so an app
secret that does not belong to the restored rows is told apart from damage and
reported as such.

A key is made once. The marker row outlives any loss of the wrapped key, so a
marker without a wrap, a wrap without its marker and a wrap that fails
authentication or cannot be read all raise ``KeyUnavailable``: webhook work closes
until the rows are restored, and no second key is ever made in their place.

Nothing here logs or raises the key, a wrapping key or an app secret.
"""

from __future__ import annotations

import base64
import binascii
import hmac
import os
import secrets
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from datetime import datetime
from functools import cached_property
from pathlib import Path
from uuid import UUID, uuid4

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from buildapp.clock import utc_now
from buildapp.webhook_key_models import MARKER_ID
from buildapp.webhook_key_models import HostedWebhookKeyMarker as Marker
from buildapp.webhook_key_models import HostedWebhookKeyWrap as Wrap

KEY_FILE_ENV = "WEBHOOK_FINGERPRINT_KEY_FILE"
ROTATION_SECRET_ENV = "WEBHOOK_ROTATION_SECRET_KEY"
KEY_BYTES = 32
QUEUE = "hosted-webhooks"
WRAP_LABEL = b"build/webhook-fingerprint-key/wrap/v1"
ROOT_ID_LABEL = b"build/webhook-fingerprint-key/root-id/v1"
NONCE_BYTES = 12
ROOT_ID_BYTES = 16
FIRST_VERSION = 1

WRAP_MISSING = (
    "the webhook fingerprint key was initialised, but its wrapped key is missing from the database; "
    "restore the hosted_webhook_key_wraps row from a backup (no second key is made)"
)
MARKER_MISSING = (
    "a wrapped webhook fingerprint key is stored without its initialised marker; "
    "restore the hosted_webhook_key_marker row from a backup (the key is neither used nor replaced)"
)
NOT_AUTHENTIC = (
    "the stored webhook fingerprint key failed authentication: its rows were altered, "
    "or were written by another environment"
)
MOUNT_INVALID = (
    f"{KEY_FILE_ENV} names a file that is not a base64-encoded 32-byte key; "
    "fix the file or remove the mount (no key is generated while it is invalid)"
)
MOUNT_DIFFERS = (
    f"the key mounted at {KEY_FILE_ENV} and the key stored in the database differ; "
    "neither is chosen: remove the mount to keep the stored key"
)
SECRET_MISMATCH = (
    "the app secret does not match the stored webhook fingerprint key: no stored wrap was made "
    "under SECRET_KEY; restore the app secret this database was written with, or the database "
    "that belongs to this secret (no second key is made)"
)
UNREADABLE = "the stored webhook fingerprint key cannot be read: its row is malformed"


class KeyUnavailable(ValueError):
    """The key cannot be used now. The message says why and never quotes a key, a
    secret or a stored value; callers close webhook work on it and make no new key."""


def associated_data(environment: str, key_id: UUID, version: int) -> bytes:
    """What a wrap is bound to: it opens only for this environment, queue, key and version."""
    fields = (environment, QUEUE, key_id.hex, str(version))
    return b"\0".join(field.encode() for field in fields)


def mounted_key() -> bytes | None:
    """The key a deployment mounted as a file, or ``None`` when it mounted none."""
    path = os.environ.get(KEY_FILE_ENV)
    if not path:
        return None
    try:
        with Path(path).open("rb") as stream:
            encoded = stream.read(128)
    except FileNotFoundError:  # an optional Secret that does not exist leaves no file
        return None
    except OSError:
        raise KeyUnavailable(MOUNT_INVALID) from None
    return _decoded(encoded)


def _decoded(encoded: bytes) -> bytes:
    try:
        key = base64.b64decode(encoded.strip(), validate=True)
    except (ValueError, binascii.Error):
        raise KeyUnavailable(MOUNT_INVALID) from None
    if len(key) != KEY_BYTES:
        raise KeyUnavailable(MOUNT_INVALID)
    return key


class AppSecret:
    """One app secret in its only role here: the root a wrap is made under."""

    def __init__(self, value: bytes):
        self._value = value

    def _derive(self, label: bytes, length: int) -> bytes:
        return HKDF(algorithm=hashes.SHA256(), length=length, salt=None, info=label).derive(self._value)

    @cached_property
    def root_id(self) -> bytes:
        """Names this secret in a stored wrap without revealing it."""
        return self._derive(ROOT_ID_LABEL, ROOT_ID_BYTES)

    @cached_property
    def _cipher(self) -> AESGCM:
        return AESGCM(self._derive(WRAP_LABEL, KEY_BYTES))

    def wrap(self, key: bytes, version: int, associated_data: bytes) -> StoredWrap:
        nonce = secrets.token_bytes(NONCE_BYTES)
        return StoredWrap(version, self.root_id, nonce, self._cipher.encrypt(nonce, key, associated_data))

    def unwrap(self, wrap: StoredWrap, associated_data: bytes) -> bytes:
        try:
            key = self._cipher.decrypt(wrap.nonce, wrap.ciphertext, associated_data)
        except InvalidTag:
            raise KeyUnavailable(NOT_AUTHENTIC) from None
        except ValueError:  # a nonce the cipher refuses; its message is not ours to repeat
            raise KeyUnavailable(UNREADABLE) from None
        if len(key) != KEY_BYTES:
            raise KeyUnavailable(UNREADABLE)
        return key


@dataclass(frozen=True)
class StoredWrap:
    """One wrap as the database holds it. Plain values: a session's rows expire."""

    version: int
    root_id: bytes
    nonce: bytes
    ciphertext: bytes

    @classmethod
    def of(cls, row: Wrap) -> StoredWrap:
        return cls(row.version, row.root_id, row.nonce, row.ciphertext)

    def row(self, created_at: datetime) -> Wrap:
        return Wrap(
            version=self.version, root_id=self.root_id, nonce=self.nonce,
            ciphertext=self.ciphertext, created_at=created_at,
        )


@dataclass(frozen=True)
class StoredKey:
    """What the database holds about the key: the marker's key id and the wraps."""

    key_id: UUID | None
    wraps: tuple[StoredWrap, ...]

    @classmethod
    async def read(cls, db: AsyncSession) -> StoredKey:
        marker = await db.get(Marker, MARKER_ID)
        wraps = await db.scalars(select(Wrap).order_by(Wrap.version))
        return cls(marker and marker.key_id, tuple(StoredWrap.of(wrap) for wrap in wraps))

    @property
    def never_initialised(self) -> bool:
        return self.key_id is None and not self.wraps

    def whole(self) -> StoredKey:
        """This key, once it has both its marker and a wrap."""
        if self.key_id is None:
            raise KeyUnavailable(MARKER_MISSING)
        if not self.wraps:
            raise KeyUnavailable(WRAP_MISSING)
        return self


class FingerprintKeyStore:
    """One replica's way to the key: ``key()`` reads it, making it on first use."""

    def __init__(
        self,
        sessions: async_sessionmaker[AsyncSession],
        app_secrets: Sequence[bytes],
        *,
        environment: str,
        clock: Callable[[], datetime] = utc_now,
        mounted: Callable[[], bytes | None] = mounted_key,
    ):
        self._sessions, self._environment, self._clock = sessions, environment, clock
        self._mounted = mounted
        self._opened: tuple[StoredKey, bytes] | None = None
        self._roots = tuple(AppSecret(secret) for secret in app_secrets)

    async def key(self) -> bytes:
        mounted = self._mounted()
        async with self._sessions() as db:
            stored = await StoredKey.read(db)
            if stored.never_initialised:
                stored = await self._first_use(db, mounted)
        key = self._opened_key(stored)
        if mounted is not None and not hmac.compare_digest(mounted, key):
            raise KeyUnavailable(MOUNT_DIFFERS)
        return key

    async def existing_key(self) -> bytes | None:
        raise NotImplementedError

    async def _first_use(self, db: AsyncSession, mounted: bytes | None) -> StoredKey:
        """Commit the mounted key, or a new one, with its marker; or read the key a
        rival committed first."""
        adopting = mounted is not None
        made = self._first_wrap(mounted if adopting else secrets.token_bytes(KEY_BYTES))
        now = self._clock()
        source = "adopted" if adopting else "generated"
        db.add(Marker(id=MARKER_ID, key_id=made.key_id, source=source, initialised_at=now))
        db.add_all(wrap.row(now) for wrap in made.wraps)
        try:
            await db.commit()
        except IntegrityError:
            await db.rollback()
            return await StoredKey.read(db)
        return made

    def _first_wrap(self, key: bytes) -> StoredKey:
        key_id = uuid4()
        wrap = self._roots[0].wrap(key, FIRST_VERSION, self._associated_data(key_id, FIRST_VERSION))
        return StoredKey(key_id, (wrap,))

    def _opened_key(self, stored: StoredKey) -> bytes:
        """The key in ``stored``, unwrapped once for as long as the rows stay the same."""
        if self._opened is None or self._opened[0] != stored:
            self._opened = (stored, self._open(stored))
        return self._opened[1]

    def _open(self, stored: StoredKey) -> bytes:
        wraps = {wrap.root_id: wrap for wrap in stored.whole().wraps}
        for root in self._roots:
            wrap = wraps.get(root.root_id)
            if wrap is not None:
                return root.unwrap(wrap, self._associated_data(stored.key_id, wrap.version))
        raise KeyUnavailable(SECRET_MISMATCH)

    def _associated_data(self, key_id: UUID, version: int) -> bytes:
        return associated_data(self._environment, key_id, version)
