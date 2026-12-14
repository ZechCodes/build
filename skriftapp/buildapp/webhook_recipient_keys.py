"""The X25519 keys a device's hosted webhook calls are sealed to.

A bridge registers each key signed by its paired identity key, for its current pairing
(device row and epoch), with a version above every version it used before. Registering
a key supersedes the current one; withdrawing it leaves the device with no key, which
stops intake for its hooks until it registers a newer one. A retired key never becomes
current again, and a retry of a registration or a withdrawal returns its first receipt.

Registration and withdrawal take the device row exclusively; acceptance holds it shared
while it reads the sealing key (``recipient_key_for``), so a seal never uses a key that
a committed withdrawal or replacement already retired."""

from __future__ import annotations

import base64

from collections.abc import Callable
from dataclasses import dataclass
from datetime import datetime
from typing import NamedTuple
from uuid import UUID, uuid4

from sqlalchemy import ColumnElement, and_, delete, func, or_, select, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from buildapp.clock import utc_now
from buildapp.models import Device
from buildapp.webhook_crypto import RecipientKey, verify_recipient_key
from buildapp.webhook_ingress_models import HostedWebhookRecipientKey as Key
from buildapp.webhook_queue_scope import CurrentPairing, DeviceActor

MAX_KEPT_KEYS = 8
MAX_SIGNATURE_CHARS = 128
MAX_KEY_VERSION = 2**53
MAX_CREATED_AT_MS = 2**53


class InvalidKeyRegistration(Exception):
    """Not signed by the paired identity, not canonical, or not for the current pairing."""


class RecipientKeyConflict(Exception):
    """The version is already used by other key material, is behind the newest, or is unknown."""


class NoRecipientKey(Exception):
    """The device has no current key to seal to: intake for its hooks is closed."""


class KeyRegistration(NamedTuple):
    device_epoch: int
    key_version: int
    public_key: str
    created_at_ms: int
    signature: str


@dataclass(frozen=True)
class KeyReceipt:
    key_version: int
    device_epoch: int
    state: str
    registered_at: datetime
    retired_at: datetime | None

    @classmethod
    def of(cls, row: Key) -> KeyReceipt:
        return cls(row.key_version, row.device_epoch, row.retired_code or "current", row.registered_at, row.retired_at)


@dataclass(frozen=True)
class KeyListing:
    device_epoch: int
    keys: tuple[KeyReceipt, ...]


def pairing_keys(actor: DeviceActor, pairing: CurrentPairing) -> ColumnElement[bool]:
    return and_(
        Key.device_id == actor.device_id,
        Key.device_epoch == actor.authorization_epoch,
        Key.pairing_created_at == pairing.created_at,
    )


def _in_range(value: object, low: int, high: int) -> bool:
    return type(value) is int and low <= value <= high


def _well_formed(registration: KeyRegistration) -> bool:
    return (
        _in_range(registration.key_version, 1, MAX_KEY_VERSION)
        and _in_range(registration.created_at_ms, 0, MAX_CREATED_AT_MS)
        and isinstance(registration.signature, str) and len(registration.signature) <= MAX_SIGNATURE_CHARS
        and isinstance(registration.public_key, str)
    )


def _signed(identity_public_key_b64: str, actor: DeviceActor, registration: KeyRegistration) -> bool:
    return registration.device_epoch == actor.authorization_epoch and verify_recipient_key(
        identity_public_key_b64, str(actor.device_id), *registration,
    ) is not None


async def recipient_key_for(db: AsyncSession, device_id: UUID, device_epoch: int) -> RecipientKey:
    """The key to seal a call for this pairing to. Reads without locking: the caller
    already holds the device row (acceptance holds it shared)."""
    statement = select(Key).join(Device, and_(
        Device.id == Key.device_id,
        Device.authorization_epoch == Key.device_epoch,
        Device.created_at == Key.pairing_created_at,
        Device.approved.is_(True),
    )).where(Key.device_id == device_id, Key.device_epoch == device_epoch, Key.retired_at.is_(None))
    row = await db.scalar(statement)
    if row is None:
        raise NoRecipientKey
    return _sealing_key(row)


def _sealing_key(row: Key) -> RecipientKey:
    """Stored keys passed the canonical unpadded base64url check at registration."""
    raw = base64.urlsafe_b64decode(row.public_key + "=")
    return RecipientKey(str(row.device_id), row.key_version, raw, row.device_epoch)


class RecipientKeys:
    def __init__(self, sessions: async_sessionmaker[AsyncSession], *, clock: Callable[[], datetime] = utc_now):
        self._sessions = sessions
        self._clock = clock

    async def register(self, actor: DeviceActor, registration: KeyRegistration) -> KeyReceipt:
        if not _well_formed(registration):
            raise InvalidKeyRegistration
        async with self._sessions.begin() as db:
            pairing = await actor.current(db, exclusive=True)
            if pairing is None:
                raise InvalidKeyRegistration
            identity = await db.scalar(select(Device.identity_public_key_b64).where(Device.id == actor.device_id))
            if not _signed(identity, actor, registration):
                raise InvalidKeyRegistration
            return await self._register_signed(db, actor, pairing, registration)

    async def _register_signed(self, db, actor, pairing, registration) -> KeyReceipt:
        scope = pairing_keys(actor, pairing)
        existing = await db.scalar(select(Key).where(scope, Key.key_version == registration.key_version))
        if existing is not None:
            if existing.public_key != registration.public_key:
                raise RecipientKeyConflict
            return KeyReceipt.of(existing)
        newest = await db.scalar(select(func.max(Key.key_version)).where(scope))
        if newest is not None and registration.key_version <= newest:
            raise RecipientKeyConflict
        now = self._clock()
        await db.execute(
            update(Key).where(scope, Key.retired_at.is_(None)).values(retired_at=now, retired_code="superseded"),
        )
        row = Key(
            id=uuid4(), device_id=actor.device_id, device_epoch=actor.authorization_epoch,
            pairing_created_at=pairing.created_at, key_version=registration.key_version,
            public_key=registration.public_key, created_at_ms=registration.created_at_ms,
            signature=registration.signature, registered_at=now,
        )
        db.add(row)
        await db.flush()
        await _prune(db, actor, scope)
        return KeyReceipt.of(row)

    async def withdraw(self, actor: DeviceActor, key_version: int) -> KeyReceipt:
        async with self._sessions.begin() as db:
            pairing = await actor.pairing(db, exclusive=True)
            row = await db.scalar(select(Key).where(pairing_keys(actor, pairing), Key.key_version == key_version))
            if row is None:
                raise RecipientKeyConflict
            if row.retired_at is None:
                row.retired_at, row.retired_code = self._clock(), "withdrawn"
                await db.flush()
            return KeyReceipt.of(row)

    async def listing(self, actor: DeviceActor) -> KeyListing:
        async with self._sessions() as db:
            pairing = await actor.pairing(db)
            rows = await db.scalars(select(Key).where(pairing_keys(actor, pairing)).order_by(Key.key_version.desc()))
            return KeyListing(actor.authorization_epoch, tuple(KeyReceipt.of(row) for row in rows))


async def _prune(db: AsyncSession, actor: DeviceActor, scope: ColumnElement[bool]) -> None:
    """Keep the newest ``MAX_KEPT_KEYS`` of this pairing and none of earlier pairings."""
    kept = select(Key.id).where(scope).order_by(Key.key_version.desc()).limit(MAX_KEPT_KEYS)
    kept_ids = list(await db.scalars(kept))
    await db.execute(delete(Key).where(
        Key.device_id == actor.device_id,
        or_(~scope, Key.id.not_in(kept_ids)),
    ))
