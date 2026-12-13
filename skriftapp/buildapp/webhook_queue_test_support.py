"""Fixtures the webhook queue specs share: a movable clock, a paired device, a
stand-in sealer and a queue over a given session maker."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from uuid import UUID, uuid4

from advanced_alchemy.extensions.litestar import SQLAlchemyAsyncConfig, SQLAlchemyPlugin
from litestar import Litestar
from skrift.db.models.user import User
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from buildapp.models import Device
from buildapp.webhook_queue import (
    DeliveryBinding,
    DeviceActor,
    HookRegistration,
    IncomingCall,
    SealedPayload,
    WebhookQueue,
)

FINGERPRINT_KEY = bytes(range(32))
START = datetime(2026, 12, 1, 12, 0, 0, 123456, tzinfo=timezone.utc)


class FakeClock:
    def __init__(self, now: datetime = START):
        self.now = now

    def __call__(self) -> datetime:
        return self.now

    def advance(self, delta: timedelta) -> None:
        self.now += delta


def seal(binding: DeliveryBinding) -> SealedPayload:
    return SealedPayload(binding, b"sealed:" + binding.delivery_id.encode(), 3)


def queue_over(
    sessions: async_sessionmaker[AsyncSession], clock: FakeClock, **options,
) -> WebhookQueue:
    return WebhookQueue(sessions, FINGERPRINT_KEY, clock=clock, **options)


@dataclass
class PairedDevice:
    owner_user_id: UUID
    device_id: UUID
    epoch: int = 0

    @property
    def actor(self) -> DeviceActor:
        return DeviceActor(self.device_id, self.epoch)


async def paired_device(sessions, email: str | None = None) -> PairedDevice:
    owner_user_id, device_id = uuid4(), uuid4()
    async with sessions.begin() as db:
        db.add(User(id=owner_user_id, email=email or f"{owner_user_id.hex}@example.com", name="Owner"))
        await db.flush()
        db.add(Device(
            id=device_id, name="laptop", owner_user_id=owner_user_id, approved=True,
            identity_public_key_b64="identity", transport_public_key_b64="transport",
            authorization_epoch=0,
        ))
    return PairedDevice(owner_user_id, device_id)


async def repair_device(sessions, device: PairedDevice) -> PairedDevice:
    """Re-pair the same device id: a new authorization epoch."""
    async with sessions.begin() as db:
        row = await db.get(Device, device.device_id)
        row.authorization_epoch += 1
    return PairedDevice(device.owner_user_id, device.device_id, device.epoch + 1)


async def recreate_device(sessions, device: PairedDevice) -> PairedDevice:
    """Revoke the device, delete its row (as the stale-device purge does) and register
    the same device id again: a new row whose epoch starts over at 0."""
    async with sessions.begin() as db:
        row = await db.get(Device, device.device_id)
        created_at = row.created_at
        await db.delete(row)
    async with sessions.begin() as db:
        db.add(Device(
            id=device.device_id, name="laptop", owner_user_id=device.owner_user_id, approved=True,
            identity_public_key_b64="identity", transport_public_key_b64="transport",
            authorization_epoch=0, created_at=created_at + timedelta(minutes=20),
        ))
    return PairedDevice(device.owner_user_id, device.device_id, 0)


def registration(key: str = "reg-1", **overrides) -> HookRegistration:
    fields = dict(
        registration_key=key, project_id="project-1", target_agent_id="agent-1",
        handler_revision="rev-1", label="Deploys",
    )
    fields.update(overrides)
    return HookRegistration(**fields)


def call(sender_key: str | None = "sender-1", digest: bytes = b"d" * 32, body_bytes: int = 10) -> IncomingCall:
    return IncomingCall(sender_key=sender_key, content_digest=digest, body_bytes=body_bytes)


def default_key_app(maker: async_sessionmaker[AsyncSession], **options) -> Litestar:
    """An app keeping its maker under the default ``session_maker_class`` state key, as
    the first Skrift app in a process and the test apps do."""
    app = Litestar(**options)
    app.state.session_maker_class = maker
    return app


def renamed_key_app(maker: async_sessionmaker[AsyncSession], **options) -> Litestar:
    """An app whose SQLAlchemy plugin keeps its maker under a renamed state key, as
    advanced_alchemy does for every config after the first in a process; nothing is
    left under the default key."""
    config = SQLAlchemyAsyncConfig(
        engine_instance=maker.kw["bind"],
        session_maker_app_state_key="session_maker_class_7",
    )
    app = Litestar(plugins=[SQLAlchemyPlugin(config=config)], **options)
    app.state[config.session_maker_app_state_key] = maker
    return app


APPS_BY_STATE_KEY = [default_key_app, renamed_key_app]
