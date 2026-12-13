"""A device actor pinned to the device row it authenticated against refuses a
re-created row with the same id and epoch."""

from datetime import timedelta

import pytest
import pytest_asyncio

from buildapp.db_test_support import create_skrift_tables, engine_for, in_memory_session_maker
from buildapp.models import Device
from buildapp.webhook_queue import HookNotFound
from buildapp.webhook_queue_scope import DeviceActor
from buildapp.webhook_queue_test_support import paired_device, recreate_device

pytestmark = pytest.mark.asyncio


@pytest_asyncio.fixture
async def sessions():
    maker = in_memory_session_maker()
    await create_skrift_tables(engine_for(maker))
    yield maker
    await engine_for(maker).dispose()


async def created_at(sessions, device_id):
    async with sessions() as db:
        return (await db.get(Device, device_id)).created_at


async def test_a_pinned_actor_holds_its_own_row(sessions):
    device = await paired_device(sessions)
    actor = DeviceActor(device.device_id, 0, pairing_created_at=await created_at(sessions, device.device_id))
    async with sessions() as db:
        assert (await actor.pairing(db)).created_at == actor.pairing_created_at


async def test_a_pinned_actor_refuses_a_recreated_row(sessions):
    device = await paired_device(sessions)
    actor = DeviceActor(device.device_id, 0, pairing_created_at=await created_at(sessions, device.device_id))
    await recreate_device(sessions, device)
    async with sessions() as db:
        assert await actor.current(db) is None
        with pytest.raises(HookNotFound):
            await actor.pairing(db)


async def test_an_unpinned_actor_follows_the_current_row(sessions):
    device = await paired_device(sessions)
    await recreate_device(sessions, device)
    async with sessions() as db:
        assert await DeviceActor(device.device_id, 0).current(db) is not None


async def test_a_pin_one_microsecond_off_is_refused(sessions):
    device = await paired_device(sessions)
    pin = await created_at(sessions, device.device_id) + timedelta(microseconds=1)
    async with sessions() as db:
        assert await DeviceActor(device.device_id, 0, pairing_created_at=pin).current(db) is None
