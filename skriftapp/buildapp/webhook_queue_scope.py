"""Who may touch which hosted webhook rows.

A device acts only for the pairing it holds now: its ``authorization_epoch`` must
match the device row and the hook's pinned epoch, so a re-paired device never sees or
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


async def current_device_owner(db: AsyncSession, device_id: UUID, epoch: int, *, exclusive: bool = False) -> UUID | None:
    """The owner of an approved device at exactly this pairing epoch, or None.

    The row lock serialises with re-pairing: exclusive for registration, shared for
    every other device action."""
    statement = select(Device.owner_user_id).where(
        Device.id == device_id, Device.authorization_epoch == epoch, Device.approved.is_(True),
    )
    return await db.scalar(statement.with_for_update(read=not exclusive))


def pairing_replaced() -> ColumnElement[bool]:
    """True for a hook whose device no longer holds the pairing it was registered
    under: re-paired, unapproved or gone. No device can act for its calls again."""
    return ~exists().where(
        Device.id == HostedWebhookHook.device_id,
        Device.authorization_epoch == HostedWebhookHook.device_epoch,
        Device.approved.is_(True),
    )


@dataclass(frozen=True)
class DeviceActor:
    """An authenticated bridge at its current pairing epoch."""

    device_id: UUID
    authorization_epoch: int

    async def owner(self, db: AsyncSession, *, exclusive: bool = False) -> UUID:
        owner = await current_device_owner(db, self.device_id, self.authorization_epoch, exclusive=exclusive)
        if owner is None:
            raise HookNotFound("device pairing is not current")
        return owner

    async def hook_scope(self, db: AsyncSession) -> ColumnElement[bool]:
        await self.owner(db)
        return and_(
            HostedWebhookHook.device_id == self.device_id,
            HostedWebhookHook.device_epoch == self.authorization_epoch,
        )

    def delivery_scope(self) -> ColumnElement[bool]:
        return and_(
            HostedWebhookDelivery.device_id == self.device_id,
            HostedWebhookDelivery.device_epoch == self.authorization_epoch,
        )

    async def is_current(self, db: AsyncSession) -> bool:
        return await current_device_owner(db, self.device_id, self.authorization_epoch) is not None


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
