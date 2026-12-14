"""A socket's actor is pinned to the device row it authenticated against. A row
replaced under the same id and the same epoch must not let the old socket recover,
store or settle the calls of the pairing it held, nor the new pairing's."""

from datetime import timedelta

import pytest
import pytest_asyncio

from buildapp.db_test_support import (
    create_skrift_tables,
    engine_for,
    file_session_maker,
)
from buildapp.models import Device
from buildapp.webhook_queue import AckResult, FinalOutcome, HookNotFound
from buildapp.webhook_queue_test_support import (
    FakeClock,
    PairedDevice,
    call,
    paired_device,
    queue_over,
    recreate_device,
    registration,
    repair_device,
    seal,
)
from buildapp.webhook_socket_test_support import pinned

pytestmark = pytest.mark.asyncio


async def recreate_a_microsecond_later(sessions, device: PairedDevice) -> PairedDevice:
    """Same id, same epoch 0, a creation time one microsecond after the old row's."""
    async with sessions.begin() as db:
        row = await db.get(Device, device.device_id)
        created_at = row.created_at
        await db.delete(row)
    async with sessions.begin() as db:
        db.add(
            Device(
                id=device.device_id,
                name="laptop",
                owner_user_id=device.owner_user_id,
                approved=True,
                identity_public_key_b64="identity",
                transport_public_key_b64="transport",
                authorization_epoch=0,
                created_at=created_at + timedelta(microseconds=1),
            )
        )
    return PairedDevice(device.owner_user_id, device.device_id, 0)


REPLACEMENTS = [repair_device, recreate_device, recreate_a_microsecond_later]


@pytest_asyncio.fixture
async def sessions(tmp_path):
    maker = file_session_maker(tmp_path / "queue.db")
    await create_skrift_tables(engine_for(maker))
    yield maker
    await engine_for(maker).dispose()


@pytest.fixture
def queue(sessions):
    return queue_over(sessions, FakeClock())


async def pending_call(queue, sessions):
    device = await paired_device(sessions)
    hook = await queue.register(device.actor, registration())
    receipt = await queue.accept(await queue.authenticate(hook.secret), call("a"), seal)
    return device, receipt


async def test_the_pinned_actor_acts_while_its_row_stands(queue, sessions):
    device, receipt = await pending_call(queue, sessions)
    actor = await pinned(sessions, device.device_id)
    page = await queue.recover(actor)
    assert [d.delivery_id for d in page.deliveries] == [receipt.delivery_id]
    assert await queue.mark_stored(actor, receipt.delivery_id) is AckResult.APPLIED
    assert (
        await queue.settle(actor, receipt.delivery_id, FinalOutcome("delivered", None))
        is AckResult.APPLIED
    )


@pytest.mark.parametrize("replace_pairing", REPLACEMENTS)
async def test_a_replaced_row_cannot_recover(queue, sessions, replace_pairing):
    device, _ = await pending_call(queue, sessions)
    actor = await pinned(sessions, device.device_id)
    await replace_pairing(sessions, device)
    with pytest.raises(HookNotFound):
        await queue.recover(actor)


@pytest.mark.parametrize("replace_pairing", REPLACEMENTS)
async def test_a_replaced_row_cannot_store(queue, sessions, replace_pairing):
    device, receipt = await pending_call(queue, sessions)
    actor = await pinned(sessions, device.device_id)
    await replace_pairing(sessions, device)
    assert await queue.mark_stored(actor, receipt.delivery_id) is AckResult.REFUSED


@pytest.mark.parametrize("replace_pairing", REPLACEMENTS)
async def test_a_replaced_row_cannot_settle(queue, sessions, replace_pairing):
    device, receipt = await pending_call(queue, sessions)
    actor = await pinned(sessions, device.device_id)
    assert await queue.mark_stored(actor, receipt.delivery_id) is AckResult.APPLIED
    await replace_pairing(sessions, device)
    outcome = FinalOutcome("refused", "target_closed")
    assert await queue.settle(actor, receipt.delivery_id, outcome) is AckResult.REFUSED


async def test_an_old_socket_cannot_act_for_its_successor(queue, sessions):
    device, _ = await pending_call(queue, sessions)
    stale = await pinned(sessions, device.device_id)
    successor = await recreate_a_microsecond_later(sessions, device)
    hook = await queue.register(successor.actor, registration("reg-2"))
    receipt = await queue.accept(await queue.authenticate(hook.secret), call("b"), seal)
    with pytest.raises(HookNotFound):
        await queue.recover(stale)
    assert await queue.mark_stored(stale, receipt.delivery_id) is AckResult.REFUSED
    fresh = await pinned(sessions, device.device_id)
    assert [d.delivery_id for d in (await queue.recover(fresh)).deliveries] == [
        receipt.delivery_id
    ]
