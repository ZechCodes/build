"""Fixtures the webhook ingress specs share: a device with a real identity key and
recipient-key registrations it signs."""

from __future__ import annotations

import base64
from dataclasses import dataclass
from datetime import timedelta
from uuid import uuid4

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
from skrift.db.models.user import User

from buildapp.db_test_support import add_member
from buildapp.models import Device
from buildapp.webhook_crypto import recipient_key_challenge
from buildapp.webhook_queue_test_support import START, PairedDevice
from buildapp.webhook_recipient_keys import KeyRegistration

CREATED_AT_MS = int(START.timestamp() * 1000)


def raw_public(key) -> bytes:
    return key.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)


def b64url(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode()


@dataclass
class SigningDevice(PairedDevice):
    identity: Ed25519PrivateKey | None = None

    def key_registration(
        self, version: int = 1, recipient: X25519PrivateKey | None = None, *,
        epoch: int | None = None, created_at_ms: int = CREATED_AT_MS, public_key: str | None = None,
    ) -> KeyRegistration:
        epoch = self.epoch if epoch is None else epoch
        public_key = public_key or b64url(raw_public(recipient or X25519PrivateKey.generate()))
        challenge = recipient_key_challenge(str(self.device_id), epoch, version, public_key, created_at_ms)
        signature = base64.b64encode(self.identity.sign(challenge.encode())).decode()
        return KeyRegistration(epoch, version, public_key, created_at_ms, signature)


def _device_row(device_id, owner_user_id, identity, **fields) -> Device:
    return Device(
        id=device_id, name="laptop", owner_user_id=owner_user_id, approved=True,
        identity_public_key_b64=base64.b64encode(raw_public(identity)).decode(),
        transport_public_key_b64="transport", authorization_epoch=0, **fields,
    )


async def signing_device(sessions) -> SigningDevice:
    owner_user_id, device_id, identity = uuid4(), uuid4(), Ed25519PrivateKey.generate()
    email = f"{owner_user_id.hex}@example.com"
    async with sessions() as db:
        db.add(User(id=owner_user_id, email=email, name="Owner"))
        await db.flush()
        await add_member(db, owner_user_id, email)  # device-signed requests need a member
    async with sessions.begin() as db:
        db.add(_device_row(device_id, owner_user_id, identity))
    return SigningDevice(owner_user_id, device_id, 0, identity)


async def recreate_signing_device(sessions, device: SigningDevice) -> SigningDevice:
    """Delete the row and register the same id again, same identity key, epoch 0."""
    async with sessions.begin() as db:
        row = await db.get(Device, device.device_id)
        created_at = row.created_at
        await db.delete(row)
    async with sessions.begin() as db:
        db.add(_device_row(
            device.device_id, device.owner_user_id, device.identity, created_at=created_at + timedelta(minutes=20),
        ))
    return SigningDevice(device.owner_user_id, device.device_id, 0, device.identity)


async def repair_signing_device(sessions, device: SigningDevice) -> SigningDevice:
    async with sessions.begin() as db:
        (await db.get(Device, device.device_id)).authorization_epoch += 1
    return SigningDevice(device.owner_user_id, device.device_id, device.epoch + 1, device.identity)
