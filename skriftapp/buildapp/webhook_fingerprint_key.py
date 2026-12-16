"""The queue's fingerprint key, made and kept by the hosted app itself.

On first use the app generates 32 random bytes and commits them, wrapped, with a
marker saying a key now exists. A unique constraint settles replicas that start
together: one commit wins and every other replica reads the winner's row.

Empty tables alone are not first use. A key is generated only by a process that has
used no key, over a queue that holds no call, with no key file mounted. The calls a
queue holds carry fingerprints made under its key, so while any is held that key is
not replaced: with its rows gone the store refuses until they are restored or the
original key is mounted. A running process also remembers the stored key from the
moment it opens it, whether or not it goes on to use it: a replica that refused a
differing mount, or a rotation, still knows which key the queue has. If that key's
rows vanish it makes no other and imports no mounted key but that one, and if another
key's rows take their place it refuses them. A process that has just started knows no
key: it takes the rows its app secret opens as it finds them, and cannot tell whether
they belong to the calls the queue holds.
The marker, the wraps and whether the queue holds a call are read in one statement,
so they describe one moment.

The key is stored only wrapped. The wrapping key is HKDF-SHA-256 of the app secret
under a versioned label; the wrap is AES-256-GCM under a fresh random nonce, with
the environment, the queue, the key's id and the wrap version as authenticated
data, so a row moved to another environment or queue does not open.

A deployment made before this module mounted its key as a file
(``WEBHOOK_FINGERPRINT_KEY_FILE``). A valid mounted key is imported unchanged when
no key is stored, at startup or on first use, so calls it already fingerprinted
still deduplicate; after that the mount is optional. A store keeps a valid key it
has read from the mount, so a file that goes away before the import is still
imported. Only a setting that names no file counts as no mount. A file that is
present but invalid, or larger than a key file is, closes webhook work instead of
generating a key, and so does a mounted key that differs from the stored one:
neither is ever picked silently. That refusal says what the rows record (how the
stored key came to be, and whether a held call's time is before, the same as or after
the key's) and never which key to keep: no stored time shows which key a call was
fingerprinted under. One limit remains: a replica that starts with empty tables,
a queue that holds no call and no file it can see cannot know that another replica
has the file, and generates.

``key()`` reads the stored rows and the mount on every call and unwraps only when
the rows changed, so a running replica closes and recovers as its rows do.

A restored database brings its key back with it. Each wrap records which app secret
made it, as an HKDF-derived id that reveals nothing about the secret, so an app
secret that does not belong to the restored rows is told apart from damage and
reported as such.

The app secret can rotate under the same key. A store takes one app secret or two
(``SECRET_KEY`` and, during a rotation, ``WEBHOOK_ROTATION_SECRET_KEY``: the secret
being rotated away from). A key first made while both are set is committed with a
wrap under each, ``SECRET_KEY``'s the newest, so the replicas on both sides of that
rollout open it and so does a rollback. Once a key exists only ``SECRET_KEY`` is ever
given a wrap; the other secret only opens the key. When ``SECRET_KEY`` has no wrap
the store adds one and keeps beside it the wrap the key was opened with, so the last
rotation can be rolled back; wraps older than that one are removed. A wrap newer than it belongs to a
rotation this replica does not know: it is never displaced, and the rotation is
refused before anything is written. Every wrap a configured secret can open must
open, and to the same key. A rotation made without the other secret matches no
wrap: it closes webhook work and makes no key.

A store writes ``SECRET_KEY``'s wrap when it is asked for the key, so a replica
that was asked before the key existed has to be asked again. The app does that
itself while it has both secrets (``webhook_queue_provider``): it asks for the
existing key at startup and every minute after, which never generates one.

The marker row outlives any loss of the wrapped key, so a marker without a wrap, a
wrap without its marker and a wrap that fails authentication or cannot be read all
raise ``KeyUnavailable``: webhook work closes until the rows are restored, and no
second key is made in their place.

The log names what happened and which wrap versions exist. Nothing here logs,
raises or shows in a ``repr`` the key, a wrapping key, an app secret, a stored value
or the mount's path.
"""

from __future__ import annotations

import base64
import binascii
import hmac
import logging
import os
import secrets
from collections.abc import Callable, Sequence
from dataclasses import dataclass, field
from datetime import datetime
from functools import cached_property
from pathlib import Path
from uuid import UUID, uuid4

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF
from sqlalchemy import delete, exists, func, literal, select, true
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from buildapp.clock import utc_now
from buildapp.webhook_key_models import MARKER_ID
from buildapp.webhook_key_models import HostedWebhookKeyMarker as Marker
from buildapp.webhook_key_models import HostedWebhookKeyWrap as Wrap
from buildapp.webhook_models import HostedWebhookDelivery as Delivery
from buildapp.webhook_queue_scope import whole_milliseconds

logger = logging.getLogger(__name__)

KEY_FILE_ENV = "WEBHOOK_FINGERPRINT_KEY_FILE"
ROTATION_SECRET_ENV = "WEBHOOK_ROTATION_SECRET_KEY"
KEY_BYTES = 32
KEY_FILE_BYTES = 128  # a key in base64 is 44 bytes; nothing this size or larger is a key file
QUEUE = "hosted-webhooks"
WRAP_LABEL = b"build/webhook-fingerprint-key/wrap/v1"
ROOT_ID_LABEL = b"build/webhook-fingerprint-key/root-id/v1"
NONCE_BYTES = 12
ROOT_ID_BYTES = 16
FIRST_VERSION = 1
SECRET_NAMES = ("SECRET_KEY", ROTATION_SECRET_ENV)  # a store's app secrets, by position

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
    f"the key mounted at {KEY_FILE_ENV} and the key stored in the database differ; neither is chosen. "
    "%s. Keep the mounted file and the stored rows as they are until it is decided which key to keep"
)
IMPORTED_FROM_A_MOUNT = (
    "The stored key was imported from a file mounted here, and the mounted file holds another key now"
)
NO_CALL_HELD = "The queue holds no call"
CALL_AND_KEY_TIMES = (
    "The rows record %s. Those times are replica clocks' readings, kept to the millisecond, "
    "and do not show which key any call was fingerprinted under"
)
# The oldest held call against the stored key's making, by its sign: earlier, tied, later.
OLDEST_CALL = {
    -1: "a held call received before the stored key was made",
    0: "a held call received in the same millisecond the stored key was made, so which came first is unknown",
    1: "no held call received before the stored key was made",
}
ROWS_LOST = (
    "this replica has read a webhook fingerprint key whose rows are gone from the database; "
    "restore the hosted_webhook_key_marker and hosted_webhook_key_wraps rows from a backup "
    "(no second key is made)"
)
KEY_REPLACED = (
    "the stored webhook fingerprint key is not the key this replica read earlier: its rows were "
    "replaced while the replica ran. Restore the rows it started with; a replica that starts afresh "
    "takes the stored key as it is"
)
PRIOR_USE = (
    "the queue already holds calls fingerprinted under a webhook fingerprint key, and that key's rows "
    "are missing from the database; restore the hosted_webhook_key_marker and hosted_webhook_key_wraps "
    f"rows from a backup, or mount the original key file at {KEY_FILE_ENV} "
    "(no new key is made while those calls are held)"
)
SECRET_MISMATCH = (
    "the app secret does not match the stored webhook fingerprint key: no stored wrap was made "
    f"under SECRET_KEY (or {ROTATION_SECRET_ENV}, when set); after a SECRET_KEY rotation, set "
    f"{ROTATION_SECRET_ENV} to the previous secret; otherwise restore the app secret this database "
    "was written with, or the database that belongs to this secret (no second key is made)"
)
WRAPS_DIFFER = (
    "the stored wraps of the webhook fingerprint key hold different keys; neither is chosen: "
    "restore the hosted_webhook_key_wraps rows from a backup"
)
UNREADABLE = "the stored webhook fingerprint key cannot be read: its row is malformed"
ROTATION_CONFLICT = (
    "SECRET_KEY has no wrap of the webhook fingerprint key, and this rotation cannot make one: "
    f"{ROTATION_SECRET_ENV} opens wrap version %d, but wrap version %d is newer, so another app secret "
    "was rotated in after it. Nothing was written. Rotate on from that newest app secret (set it as "
    f"{ROTATION_SECRET_ENV}), or set SECRET_KEY back"
)


_ALWAYS_ONE_ROW = select(literal(MARKER_ID).label("marker_id")).subquery("store")
_QUEUE_HOLDS_A_CALL = exists(select(Delivery.id)).label("used")
# The marker, if any, beside every wrap, if any: one row at least, with nulls for what is
# absent. Each row also says whether the queue holds a call, as of the same snapshot.
STORED_KEY = (
    select(Marker.key_id, Wrap.version, Wrap.root_id, Wrap.nonce, Wrap.ciphertext, _QUEUE_HOLDS_A_CALL)
    .select_from(_ALWAYS_ONE_ROW)
    .outerjoin(Marker, Marker.id == _ALWAYS_ONE_ROW.c.marker_id)
    .outerjoin(Wrap, true())
    .order_by(Wrap.version)
)
# How the stored key came to be, when, and when the oldest call the queue holds was
# received. Asked only to word a refusal: fingerprints cannot be checked against a key.
STORED_KEY_HISTORY = select(
    Marker.source,
    Marker.initialised_at.label("made"),
    select(func.min(Delivery.received_at)).scalar_subquery().label("oldest_call"),
)


def what_the_rows_record(source: str, made: datetime, oldest_call: datetime | None) -> str:
    """What is recorded of a stored key that differs from the mounted one: a fact, and
    never which key to keep. The two times were read from replica clocks and say nothing
    of the key a call was fingerprinted under, so they are compared at the precision a
    call's time is kept to and a tie is called a tie."""
    if source == "adopted":
        return IMPORTED_FROM_A_MOUNT
    if oldest_call is None:
        return NO_CALL_HELD
    made, oldest_call = whole_milliseconds(made), whole_milliseconds(oldest_call)
    return CALL_AND_KEY_TIMES % OLDEST_CALL[(oldest_call > made) - (oldest_call < made)]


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
            encoded = stream.read(KEY_FILE_BYTES)  # never more: what is read is all that is checked
    except FileNotFoundError:  # an optional Secret that does not exist leaves no file
        return None
    except OSError:
        raise KeyUnavailable(MOUNT_INVALID) from None
    return _decoded(encoded)


def _decoded(encoded: bytes) -> bytes:
    if len(encoded) >= KEY_FILE_BYTES:  # the file may go on past what was read
        raise KeyUnavailable(MOUNT_INVALID)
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
    root_id: bytes = field(repr=False)
    nonce: bytes = field(repr=False)
    ciphertext: bytes = field(repr=False)

    @classmethod
    def of(cls, row) -> StoredWrap:
        return cls(row.version, row.root_id, row.nonce, row.ciphertext)

    def row(self, created_at: datetime) -> Wrap:
        return Wrap(
            version=self.version, root_id=self.root_id, nonce=self.nonce,
            ciphertext=self.ciphertext, created_at=created_at,
        )


@dataclass(frozen=True)
class StoredKey:
    """What the database holds about the key: the marker's key id and the wraps.
    ``used`` rides along without being part of it: whether the queue held a call when
    these rows were read."""

    key_id: UUID | None = field(repr=False)
    wraps: tuple[StoredWrap, ...]
    used: bool = field(default=False, compare=False)

    @classmethod
    async def read(cls, db: AsyncSession) -> StoredKey:
        """Everything in one statement, so the marker, the wraps and the queue's use
        come from one snapshot: READ COMMITTED gives two statements two."""
        rows = (await db.execute(STORED_KEY)).all()
        wraps = tuple(StoredWrap.of(row) for row in rows if row.version is not None)
        return cls(rows[0].key_id, wraps, bool(rows[0].used))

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

    @property
    def versions(self) -> str:
        return ", ".join(str(wrap.version) for wrap in self.wraps)


@dataclass(frozen=True)
class FirstKey:
    """The key to commit when none is stored, and how it came to be."""

    key: bytes = field(repr=False)
    source: str
    origin: str

    @classmethod
    def adopted(cls, key: bytes) -> FirstKey:
        return cls(key, "adopted", "adopted from the mounted file")

    @classmethod
    def generated(cls, key: bytes) -> FirstKey:
        return cls(key, "generated", "generated")


def no_new_key() -> None:
    """What a store generates when it was asked only for a key that exists."""


@dataclass(frozen=True)
class Opened:
    """A stored key once opened: the key, and which configured secret opened which wrap."""

    key: bytes = field(repr=False)
    openers: tuple[tuple[str, int], ...]

    @property
    def by_secret_key(self) -> bool:
        return any(name == SECRET_NAMES[0] for name, _version in self.openers)

    def __str__(self) -> str:
        return "; ".join(f"{name} opens wrap version {version}" for name, version in self.openers)


@dataclass(frozen=True)
class Rewrap:
    """The write that gives ``SECRET_KEY`` its wrap: ``adding`` is that secret when it
    lacks one, ``removing`` the wraps older than the one the key was opened with."""

    adding: AppSecret | None = None
    removing: tuple[StoredWrap, ...] = ()

    def wrap(self, key: bytes, stored: StoredKey, environment: str) -> StoredWrap:
        version = max(wrap.version for wrap in stored.wraps) + 1
        return self.adding.wrap(key, version, associated_data(environment, stored.key_id, version))

    def log(self, added: StoredWrap) -> None:
        for wrap in self.removing:
            logger.warning(
                "webhook fingerprint key: removed wrap version %d (older than the wrap this rotation began from)",
                wrap.version,
            )
        logger.warning(
            "webhook fingerprint key: added wrap version %d, made under %s", added.version, SECRET_NAMES[0],
        )


class FingerprintKeyStore:
    """One replica's way to the key: ``key()`` reads it, making it on first use. A
    store lives as long as its process and remembers the stored key it has opened."""

    def __init__(
        self,
        sessions: async_sessionmaker[AsyncSession],
        app_secrets: Sequence[bytes],
        *,
        environment: str,
        clock: Callable[[], datetime] = utc_now,
        mounted: Callable[[], bytes | None] = mounted_key,
    ):
        if not 1 <= len(app_secrets) <= len(SECRET_NAMES):
            raise ValueError("a fingerprint key store takes one or two app secrets")
        self._sessions, self._environment, self._clock = sessions, environment, clock
        self._mounted = mounted
        self._seen_mount: bytes | None = None  # the last valid key read from the mount
        self._known: bytes | None = None  # the stored key this process has opened, handed out or not
        self._opened: tuple[StoredKey, Opened] | None = None
        self._said_ready: tuple[StoredKey, bool] | None = None
        self._roots = tuple(zip(SECRET_NAMES, (AppSecret(secret) for secret in app_secrets)))

    @property
    def rotating(self) -> bool:
        """Whether this process was given a second app secret: the one being rotated
        away from, beside ``SECRET_KEY``."""
        return len(self._roots) > 1

    async def key(self) -> bytes:
        """The key. One is made now only on first use: by a process that has used no
        key, over a queue that holds no call."""
        return await self._serve(lambda: secrets.token_bytes(KEY_BYTES))

    async def existing_key(self) -> bytes | None:
        """The key if one is stored or mounted, checked and rewrapped as ``key()``
        does; this never generates one."""
        return await self._serve(no_new_key)

    async def _serve(self, generate: Callable[[], bytes | None]) -> bytes | None:
        mounted = self._mount()
        async with self._sessions() as db:
            stored = await StoredKey.read(db)
            if stored.never_initialised:
                first = self._first_key(stored, mounted, generate)
                if first is None:
                    return None
                stored = await self._first_use(db, first)
            return await self._usable(db, stored, mounted)

    def _mount(self) -> bytes | None:
        """The mounted key as the file holds it now; a valid one is kept in mind."""
        mounted = self._mounted()
        if mounted is not None:
            self._seen_mount = mounted
        return mounted

    def _first_key(
        self, stored: StoredKey, mounted: bytes | None, generate: Callable[[], bytes | None],
    ) -> FirstKey | None:
        """What to commit when no key is stored. The original comes first: the mounted
        key, read now or earlier, unless this process has opened a different one. Without
        it, a process that has opened a key and a queue that holds calls get no key."""
        original = mounted if mounted is not None else self._seen_mount
        if original is not None and self._is_the_known_key(original):
            return FirstKey.adopted(original)
        if self._known is not None:
            raise KeyUnavailable(ROWS_LOST)
        if stored.used:
            raise KeyUnavailable(PRIOR_USE)
        key = generate()
        return None if key is None else FirstKey.generated(key)

    def _is_the_known_key(self, key: bytes) -> bool:
        return self._known is None or hmac.compare_digest(self._known, key)

    async def _first_use(self, db: AsyncSession, first: FirstKey) -> StoredKey:
        """Commit ``first`` with its marker, or read the key a rival committed first."""
        made = self._first_wrap(first.key)
        now = self._clock()
        db.add(Marker(id=MARKER_ID, key_id=made.key_id, source=first.source, initialised_at=now))
        db.add_all(wrap.row(now) for wrap in made.wraps)
        try:
            await db.commit()
        except IntegrityError:
            await db.rollback()
            return await StoredKey.read(db)
        logger.warning("webhook fingerprint key: %s on first use", first.origin)
        return made

    def _first_wrap(self, key: bytes) -> StoredKey:
        """The key's first rows: a wrap under each configured app secret, ``SECRET_KEY``'s
        the newest, as a rotation would have left them. A key first made while the app
        secret is rotating then opens on both sides of the rollout and after a rollback."""
        key_id = uuid4()
        oldest_first = {root.root_id: root for _name, root in reversed(self._roots)}
        wraps = tuple(
            root.wrap(key, version, associated_data(self._environment, key_id, version))
            for version, root in enumerate(oldest_first.values(), FIRST_VERSION)
        )
        return StoredKey(key_id, wraps)

    async def _usable(self, db: AsyncSession, stored: StoredKey, mounted: bytes | None) -> bytes:
        """The key in ``stored``, once it is the key this process knows, agrees with the
        mount and ``SECRET_KEY`` has its wrap. A rotation that cannot be made closes
        webhook work before it writes."""
        key = await self._checked(db, stored, mounted)
        rewrap = self._rewrap(stored)
        if rewrap.adding is not None:
            stored = await self._rewrapped(db, stored, key, rewrap)
            key = await self._checked(db, stored, mounted)
            if self._rewrap(stored).adding is not None:
                return key  # a rival's unrelated write won; the next call makes the wrap
        self._say_ready(stored, mounted)
        return key

    async def _checked(self, db: AsyncSession, stored: StoredKey, mounted: bytes | None) -> bytes:
        key = self._opened_key(stored).key
        if not self._is_the_known_key(key):
            raise KeyUnavailable(KEY_REPLACED)
        self._known = key  # before any refusal below: a mount this key refuses is never adopted in its place
        if mounted is not None and not hmac.compare_digest(mounted, key):
            history = (await db.execute(STORED_KEY_HISTORY)).one()
            raise KeyUnavailable(MOUNT_DIFFERS % what_the_rows_record(*history))
        return key

    def _opened_key(self, stored: StoredKey) -> Opened:
        """The key in ``stored``, unwrapped once for as long as the rows stay the same."""
        if self._opened is None or self._opened[0] != stored:
            self._opened = (stored, self._open(stored))
        return self._opened[1]

    def _open(self, stored: StoredKey) -> Opened:
        """Open every wrap a configured app secret has. They must all open, and to one key."""
        wraps = {wrap.root_id: wrap for wrap in stored.whole().wraps}
        opened = [
            (name, wrap.version, root.unwrap(wrap, associated_data(self._environment, stored.key_id, wrap.version)))
            for name, root in self._roots
            if (wrap := wraps.get(root.root_id)) is not None
        ]
        if not opened:
            raise KeyUnavailable(SECRET_MISMATCH)
        _name, _version, key = opened[0]
        if not all(hmac.compare_digest(key, other) for _name, _version, other in opened):
            raise KeyUnavailable(WRAPS_DIFFER)
        return Opened(key, tuple((name, version) for name, version, _key in opened))

    def _say_ready(self, stored: StoredKey, mounted: bytes | None) -> None:
        """Log, once per state, that this replica can use the key as it is configured:
        the mount was compared and ``SECRET_KEY`` opens a wrap. A rollout waits for this
        line from every replica."""
        state = (stored, mounted is not None)
        opened = self._opened_key(stored)
        if state == self._said_ready or not opened.by_secret_key:
            return
        self._said_ready = state
        mount = "the mounted key file agrees" if mounted is not None else "no key file is mounted"
        logger.info(
            "webhook fingerprint key ready; wrap versions present: %s; %s; %s", stored.versions, opened, mount,
        )

    def _rewrap(self, stored: StoredKey) -> Rewrap:
        """What to write so ``SECRET_KEY`` has a wrap; the other secret only ever opens.
        The store then holds the wrap this replica opened the key with and the new one.
        Every other wrap must be older than the opened one, which makes it the trace of
        an earlier rotation; a newer one belongs to a rotation this replica does not
        know, and is never displaced: the rotation is refused instead."""
        held = {wrap.root_id: wrap for wrap in stored.wraps}
        (_name, primary), others = self._roots[0], self._roots[1:]
        if primary.root_id in held:
            return Rewrap()
        began_from = next(held[root.root_id] for _name, root in others if root.root_id in held)
        removing = tuple(wrap for wrap in stored.wraps if wrap is not began_from)
        newest = max(wrap.version for wrap in stored.wraps)
        if newest > began_from.version:
            raise KeyUnavailable(ROTATION_CONFLICT % (began_from.version, newest))
        return Rewrap(primary, removing)

    async def _rewrapped(self, db: AsyncSession, stored: StoredKey, key: bytes, rewrap: Rewrap) -> StoredKey:
        """Commit ``rewrap`` and return the rows as they now are. A rival that wrote
        first wins: its rows are read back, and nothing is retried in this call."""
        added = rewrap.wrap(key, stored, self._environment)
        await db.rollback()  # the read above began a transaction; the writes get their own
        if rewrap.removing:
            await db.execute(delete(Wrap).where(Wrap.version.in_([wrap.version for wrap in rewrap.removing])))
        db.add(added.row(self._clock()))
        try:
            await db.commit()
        except IntegrityError:
            await db.rollback()
        else:
            rewrap.log(added)
        return await StoredKey.read(db)
