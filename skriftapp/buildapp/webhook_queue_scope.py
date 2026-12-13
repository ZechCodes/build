"""Who may touch which hosted webhook rows.

A device acts only for the pairing it holds now. A pairing is the device row's
``(id, created_at, authorization_epoch)`` while it is approved; the epoch alone is not
enough, because a deleted device id that registers again starts over at epoch 0. Hooks
and calls pin all three, so a re-paired or re-created device never sees or
acknowledges the previous pairing's calls. An owner acts for every hook they own,
whatever its pairing, so they can always rotate, delete and read history.
"""

from __future__ import annotations

import base64
import binascii
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from uuid import UUID

from sqlalchemy import ColumnElement, and_, exists, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from buildapp.models import Device
from buildapp.webhook_models import HostedWebhookDelivery, HostedWebhookHook

OPEN_STATUSES = ("pending", "stored")
CLOSED_STATUSES = ("expired", "cancelled")
SETTLED_STATUSES = ("delivered", "script_failed", "refused")


class HookNotFound(LookupError):
    """No hook in the actor's scope has this id (or the actor's pairing is stale)."""


def as_uuid(value: UUID | str) -> UUID | None:
    if isinstance(value, UUID):
        return value
    try:
        return UUID(str(value))
    except ValueError:
        return None


@dataclass(frozen=True)
class CurrentPairing:
    """The approved device row a pairing epoch currently belongs to."""

    owner_user_id: UUID
    created_at: datetime

    def holds(self, hook: HostedWebhookHook) -> bool:
        return (self.owner_user_id, self.created_at) == (hook.owner_user_id, hook.pairing_created_at)


async def current_pairing(
    db: AsyncSession, device_id: UUID, epoch: int, *, exclusive: bool = False,
) -> CurrentPairing | None:
    """The approved device row at exactly this pairing epoch, or None.

    The row lock serialises with re-pairing: exclusive for registration, shared for
    every other device action."""
    statement = select(Device.owner_user_id, Device.created_at).where(
        Device.id == device_id, Device.authorization_epoch == epoch, Device.approved.is_(True),
    )
    row = (await db.execute(statement.with_for_update(read=not exclusive))).first()
    return None if row is None else CurrentPairing(row.owner_user_id, row.created_at)


def pairing_replaced() -> ColumnElement[bool]:
    """True for a hook whose device no longer holds the pairing it was registered
    under: re-paired, unapproved, gone or re-created. No device can act for its calls again."""
    return ~exists().where(
        Device.id == HostedWebhookHook.device_id,
        Device.authorization_epoch == HostedWebhookHook.device_epoch,
        Device.created_at == HostedWebhookHook.pairing_created_at,
        Device.approved.is_(True),
    )


@dataclass(frozen=True)
class DeviceActor:
    """An authenticated bridge at its current pairing epoch.

    ``pairing_created_at`` pins the device row the bridge authenticated against: a
    row deleted and re-created with the same id and epoch is then not current."""

    device_id: UUID
    authorization_epoch: int
    pairing_created_at: datetime | None = None

    async def current(self, db: AsyncSession, *, exclusive: bool = False) -> CurrentPairing | None:
        pairing = await current_pairing(db, self.device_id, self.authorization_epoch, exclusive=exclusive)
        if pairing is None or self.pairing_created_at in (None, pairing.created_at):
            return pairing
        return None

    async def pairing(self, db: AsyncSession, *, exclusive: bool = False) -> CurrentPairing:
        pairing = await self.current(db, exclusive=exclusive)
        if pairing is None:
            raise HookNotFound("device pairing is not current")
        return pairing

    async def hook_scope(self, db: AsyncSession) -> ColumnElement[bool]:
        return self.pinned_hooks(await self.pairing(db))

    def pinned_hooks(self, pairing: CurrentPairing) -> ColumnElement[bool]:
        return and_(
            HostedWebhookHook.device_id == self.device_id,
            HostedWebhookHook.device_epoch == self.authorization_epoch,
            HostedWebhookHook.pairing_created_at == pairing.created_at,
        )

    def delivery_scope(self, pairing: CurrentPairing) -> ColumnElement[bool]:
        return and_(
            HostedWebhookDelivery.device_id == self.device_id,
            HostedWebhookDelivery.device_epoch == self.authorization_epoch,
            HostedWebhookDelivery.pairing_created_at == pairing.created_at,
        )


@dataclass(frozen=True)
class OwnerActor:
    """The signed-in account that owns the hooks."""

    user_id: UUID

    async def hook_scope(self, db: AsyncSession) -> ColumnElement[bool]:
        return HostedWebhookHook.owner_user_id == self.user_id


Actor = DeviceActor | OwnerActor

_EPOCH = datetime(1970, 1, 1, tzinfo=timezone.utc)
_MILLISECOND = timedelta(milliseconds=1)


def whole_milliseconds(moment: datetime) -> datetime:
    return moment.replace(microsecond=moment.microsecond - moment.microsecond % 1000)


def encode_cursor(received_at: datetime, row_id: UUID) -> str:
    token = f"{(received_at - _EPOCH) // _MILLISECOND}.{row_id.hex}".encode()
    return base64.urlsafe_b64encode(token).decode().rstrip("=")


def decode_cursor(cursor: str) -> tuple[datetime, UUID]:
    try:
        raw = base64.urlsafe_b64decode(cursor + "=" * (-len(cursor) % 4)).decode()
        milliseconds, row_hex = raw.split(".")
        return _EPOCH + int(milliseconds) * _MILLISECOND, UUID(hex=row_hex)
    except (ValueError, binascii.Error, UnicodeDecodeError) as error:
        raise ValueError("unknown cursor") from error


def after_in_receipt_order(cursor: str) -> ColumnElement[bool]:
    received_at, row_id = decode_cursor(cursor)
    return or_(
        HostedWebhookDelivery.received_at > received_at,
        and_(HostedWebhookDelivery.received_at == received_at, HostedWebhookDelivery.id > row_id),
    )


def before_in_receipt_order(cursor: str) -> ColumnElement[bool]:
    received_at, row_id = decode_cursor(cursor)
    return or_(
        HostedWebhookDelivery.received_at < received_at,
        and_(HostedWebhookDelivery.received_at == received_at, HostedWebhookDelivery.id < row_id),
    )
