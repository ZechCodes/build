"""Hosted recipient-key registrations: signed by the paired identity, pinned to the
pairing (device row, epoch), monotonic in version, never reactivated."""

import base64

import pytest
import pytest_asyncio
from sqlalchemy import func, select

from buildapp.db_test_support import create_skrift_tables, engine_for, in_memory_session_maker
from buildapp.webhook_ingress_test_support import (
    b64url,
    raw_public,
    recreate_signing_device,
    repair_signing_device,
    signing_device,
)
from buildapp.webhook_ingress_models import HostedWebhookRecipientKey
from buildapp.webhook_queue_test_support import FakeClock
from buildapp.webhook_recipient_keys import (
    MAX_KEPT_KEYS,
    InvalidKeyRegistration,
    NoRecipientKey,
    RecipientKeyConflict,
    RecipientKeys,
    recipient_key_for,
)
from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey

pytestmark = pytest.mark.asyncio


@pytest_asyncio.fixture
async def sessions():
    maker = in_memory_session_maker()
    await create_skrift_tables(engine_for(maker))
    yield maker
    await engine_for(maker).dispose()


@pytest.fixture
def clock():
    return FakeClock()


@pytest.fixture
def keys(sessions, clock):
    return RecipientKeys(sessions, clock=clock)


@pytest_asyncio.fixture
async def device(sessions):
    return await signing_device(sessions)


async def sealing_key(sessions, device):
    async with sessions() as db:
        return await recipient_key_for(db, device.device_id, device.epoch)


async def key_rows(sessions):
    async with sessions() as db:
        return await db.scalar(select(func.count()).select_from(HostedWebhookRecipientKey))


async def test_a_signed_key_becomes_the_current_sealing_key(keys, sessions, device):
    recipient = X25519PrivateKey.generate()
    receipt = await keys.register(device.actor, device.key_registration(1, recipient))
    assert (receipt.key_version, receipt.device_epoch, receipt.state) == (1, 0, "current")
    key = await sealing_key(sessions, device)
    assert (key.key_version, key.public_key, key.device_epoch) == (1, raw_public(recipient), 0)


async def test_an_identical_retry_returns_the_first_receipt(keys, sessions, clock, device):
    registration = device.key_registration(1)
    first = await keys.register(device.actor, registration)
    clock.now = clock.now.replace(minute=5)
    assert await keys.register(device.actor, registration) == first
    assert await key_rows(sessions) == 1


async def test_other_key_material_at_a_used_version_conflicts(keys, device):
    await keys.register(device.actor, device.key_registration(1))
    with pytest.raises(RecipientKeyConflict):
        await keys.register(device.actor, device.key_registration(1))


async def test_versions_only_move_forward_and_a_superseded_key_stays_superseded(keys, sessions, device):
    first = device.key_registration(1)
    await keys.register(device.actor, first)
    await keys.register(device.actor, device.key_registration(3))
    assert (await keys.register(device.actor, first)).state == "superseded"
    with pytest.raises(RecipientKeyConflict):
        await keys.register(device.actor, device.key_registration(2))
    assert (await sealing_key(sessions, device)).key_version == 3


@pytest.mark.parametrize("tamper", ["signature", "epoch", "padded", "alphabet"])
async def test_unsigned_or_misencoded_registrations_are_refused(keys, sessions, device, tamper):
    raw = bytes([0xFB]) * 32  # standard base64 spells this with "+" and "/"
    registrations = {
        "signature": device.key_registration(1)._replace(signature=base64.b64encode(bytes(64)).decode()),
        "epoch": device.key_registration(1, epoch=1),
        "padded": device.key_registration(1, public_key=b64url(raw) + "="),
        "alphabet": device.key_registration(1, public_key=base64.b64encode(raw).decode().rstrip("=")),
    }
    with pytest.raises(InvalidKeyRegistration):
        await keys.register(device.actor, registrations[tamper])
    assert await key_rows(sessions) == 0


async def test_withdrawal_stops_sealing_and_is_idempotent(keys, sessions, device):
    registration = device.key_registration(1)
    await keys.register(device.actor, registration)
    withdrawn = await keys.withdraw(device.actor, 1)
    assert withdrawn.state == "withdrawn"
    assert await keys.withdraw(device.actor, 1) == withdrawn
    with pytest.raises(NoRecipientKey):
        await sealing_key(sessions, device)
    assert (await keys.register(device.actor, registration)).state == "withdrawn"
    with pytest.raises(NoRecipientKey):
        await sealing_key(sessions, device)
    await keys.register(device.actor, device.key_registration(2))
    assert (await sealing_key(sessions, device)).key_version == 2


async def test_withdrawing_an_unknown_version_is_refused(keys, device):
    with pytest.raises(RecipientKeyConflict):
        await keys.withdraw(device.actor, 4)


async def test_a_listing_reports_the_epoch_and_every_kept_key(keys, device):
    await keys.register(device.actor, device.key_registration(1))
    await keys.register(device.actor, device.key_registration(2))
    listing = await keys.listing(device.actor)
    assert listing.device_epoch == 0
    assert [(k.key_version, k.state) for k in listing.keys] == [(2, "current"), (1, "superseded")]


async def test_a_recreated_device_starts_without_keys_or_receipts(keys, sessions, device):
    await keys.register(device.actor, device.key_registration(1))
    recreated = await recreate_signing_device(sessions, device)
    with pytest.raises(NoRecipientKey):
        await sealing_key(sessions, recreated)
    fresh = X25519PrivateKey.generate()
    receipt = await keys.register(recreated.actor, recreated.key_registration(1, fresh))
    assert receipt.state == "current"
    assert (await sealing_key(sessions, recreated)).public_key == raw_public(fresh)


async def test_a_repaired_device_cannot_seal_to_its_old_epoch_key(keys, sessions, device):
    await keys.register(device.actor, device.key_registration(1))
    repaired = await repair_signing_device(sessions, device)
    with pytest.raises(NoRecipientKey):
        await sealing_key(sessions, repaired)
    with pytest.raises(NoRecipientKey):
        await sealing_key(sessions, device)


async def test_a_stale_pairing_cannot_register(keys, sessions, device):
    await repair_signing_device(sessions, device)
    with pytest.raises(InvalidKeyRegistration):
        await keys.register(device.actor, device.key_registration(1))


async def test_old_retired_keys_are_pruned_but_the_newest_is_kept(keys, sessions, device):
    for version in range(1, MAX_KEPT_KEYS + 4):
        await keys.register(device.actor, device.key_registration(version))
    assert await key_rows(sessions) == MAX_KEPT_KEYS
    with pytest.raises(RecipientKeyConflict):
        await keys.register(device.actor, device.key_registration(1))
