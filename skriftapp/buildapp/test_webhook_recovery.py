"""#1521 recovery checks on the hosted side: a receipt the store could not commit,
a bridge that fails over to another replica, and a receipt that arrives after the
call expired. Each starts from a committed 202 and asks where the call ends up."""

import asyncio
from datetime import timedelta

import pytest
import pytest_asyncio
from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey
from litestar.testing import AsyncTestClient
from sqlalchemy import select
from sqlalchemy.exc import OperationalError

from buildapp.db_test_support import (
    create_skrift_tables,
    engine_for,
    file_session_maker,
    in_memory_session_maker,
)
from buildapp.test_webhook_crypto import _decode_plaintext, _open
from buildapp.test_webhook_intake import BODY, World, app_for, post
from buildapp.webhook_intake_controller import INTAKE_PATH, TOKEN_HEADER
from buildapp.webhook_models import HostedWebhookDelivery
from buildapp.webhook_queue import AckResult, WebhookQueue
from buildapp.webhook_queue_test_support import (
    FakeClock,
    call,
    paired_device,
    queue_over,
    registration,
    seal,
)
from buildapp.webhook_socket_test_support import FAST, pinned, running_session

pytestmark = pytest.mark.asyncio


@pytest_asyncio.fixture
async def replicas(tmp_path):
    """Two replicas: separate engines and queues over one database file."""
    database = tmp_path / "shared.db"
    first, second = file_session_maker(database), file_session_maker(database)
    await create_skrift_tables(engine_for(first))
    yield first, second
    await engine_for(first).dispose()
    await engine_for(second).dispose()


async def accept(queue, hook, key):
    return await queue.accept(await queue.authenticate(hook.secret), call(key), seal)


async def delivery_rows(sessions):
    async with sessions() as db:
        rows = (await db.scalars(select(HostedWebhookDelivery))).all()
        return [(row.status, row.envelope is not None) for row in rows]


class FailingReceipts:
    """A queue whose receipt commit fails, standing in for a crash or a lost
    database between the bridge's ``stored`` and the hosted commit."""

    def __init__(self, queue):
        self._queue = queue
        self.attempts = 0

    def __getattr__(self, name):
        return getattr(self._queue, name)

    async def mark_stored(self, actor, delivery_id):
        self.attempts += 1
        raise OperationalError("UPDATE", {}, Exception("database is gone"))


async def test_a_receipt_the_store_could_not_commit_is_never_acknowledged(replicas):
    sessions, _ = replicas
    queue = queue_over(sessions, FakeClock())
    device = await paired_device(sessions)
    hook = await queue.register(device.actor, registration())
    receipt = await accept(queue, hook, "a")
    failing = FailingReceipts(queue)
    async with running_session(failing, await pinned(sessions, device.device_id)) as (
        bridge,
        _,
    ):
        await bridge.next_of("call")
        bridge.reply({"type": "stored", "delivery_id": receipt.delivery_id})
        frames = await bridge.silence(FAST.resend_after + FAST.retry_cap + 0.3)
    assert failing.attempts == 1  # the fault was actually reached
    assert [f for f in frames if f["type"] == "stored_ack"] == []
    # The bridge's copy is not acknowledged, so hosted keeps the sealed bytes and
    # sends the call again; the bridge answers `stored` once more from its inbox.
    assert [f["delivery_id"] for f in frames if f["type"] == "call"] == [
        receipt.delivery_id
    ]
    assert await delivery_rows(sessions) == [("pending", True)]


async def test_a_bridge_that_fails_over_mid_call_is_served_by_the_other_replica(
    replicas,
):
    first, second = replicas
    here, there = queue_over(first, FakeClock()), queue_over(second, FakeClock())
    device = await paired_device(first)
    hook = await here.register(device.actor, registration())
    receipt = await accept(here, hook, "a")
    actor = await pinned(first, device.device_id)

    # Replica A sends the call; the socket drops before the bridge says `stored`.
    async with running_session(here, actor) as (bridge, _):
        assert (await bridge.next_of("call"))["delivery_id"] == receipt.delivery_id

    # The bridge reconnects through replica B, which resends from the shared queue.
    async with running_session(there, actor) as (bridge, _):
        assert (await bridge.next_of("call"))["delivery_id"] == receipt.delivery_id
        bridge.reply({"type": "stored", "delivery_id": receipt.delivery_id})
        assert (await bridge.next_of("stored_ack"))["result"] == "applied"

    # A late duplicate through replica A changes nothing.
    assert (
        await here.mark_stored(actor, receipt.delivery_id) is AckResult.ALREADY_APPLIED
    )
    [summary] = await there.hooks(device.actor)
    assert (summary.pending_count, summary.stored_count) == (0, 1)
    assert await delivery_rows(first) == [("stored", False)]


async def test_two_sockets_for_one_device_store_a_call_once(replicas):
    first, second = replicas
    here, there = queue_over(first, FakeClock()), queue_over(second, FakeClock())
    device = await paired_device(first)
    hook = await here.register(device.actor, registration())
    receipt = await accept(here, hook, "a")
    actor = await pinned(first, device.device_id)
    async with (
        running_session(here, actor) as (a, _),
        running_session(there, actor) as (b, _),
    ):
        await asyncio.gather(a.next_of("call"), b.next_of("call"))
        a.reply({"type": "stored", "delivery_id": receipt.delivery_id})
        b.reply({"type": "stored", "delivery_id": receipt.delivery_id})
        results = sorted(
            [
                (await a.next_of("stored_ack"))["result"],
                (await b.next_of("stored_ack"))["result"],
            ]
        )
    assert results == ["already_applied", "applied"]
    [summary] = await here.hooks(device.actor)
    assert (summary.pending_count, summary.stored_count) == (0, 1)


async def test_a_receipt_after_the_seven_day_boundary_settles_as_expired(replicas):
    sessions, _ = replicas
    clock = FakeClock()
    queue = queue_over(sessions, clock)
    device = await paired_device(sessions)
    hook = await queue.register(device.actor, registration())
    receipt = await accept(queue, hook, "a")
    actor = await pinned(sessions, device.device_id)

    clock.advance(timedelta(days=7))
    await queue.sweep()
    # The device was offline for the whole window: the late `stored` is refused,
    # the call stays expired with its bytes purged, and history says so.
    assert await queue.mark_stored(actor, receipt.delivery_id) is AckResult.REFUSED
    assert await delivery_rows(sessions) == [("expired", False)]
    page = await queue.calls(device.actor, hook.hook_id)
    assert [c.status for c in page.calls] == ["expired"]


async def test_a_receipt_just_inside_the_boundary_is_kept_past_it(replicas):
    sessions, _ = replicas
    clock = FakeClock()
    queue = queue_over(sessions, clock)
    device = await paired_device(sessions)
    hook = await queue.register(device.actor, registration())
    receipt = await accept(queue, hook, "a")
    actor = await pinned(sessions, device.device_id)

    clock.advance(timedelta(days=7) - timedelta(milliseconds=1))
    assert await queue.mark_stored(actor, receipt.delivery_id) is AckResult.APPLIED
    clock.advance(timedelta(days=30))
    await queue.sweep()
    assert await delivery_rows(sessions) == [("stored", False)]


async def test_a_sender_retry_through_another_replica_after_rotation_is_a_duplicate(
    replicas,
):
    """Retries dedupe on the deployed fingerprint key alone: another replica and a
    rotated caller secret both see the first call."""
    first, second = replicas
    here, there = queue_over(first, FakeClock()), queue_over(second, FakeClock())
    device = await paired_device(first)
    hook = await here.register(device.actor, registration())
    original = await accept(here, hook, "a")
    rotation = await there.rotate(device.actor, hook.hook_id, None)

    retry = await there.accept(
        await there.authenticate(rotation.secret), call("a"), seal
    )

    assert (retry.delivery_id, retry.duplicate) == (original.delivery_id, True)
    assert await delivery_rows(first) == [("pending", True)]


async def test_a_replica_with_another_fingerprint_key_cannot_recognise_a_retry(
    replicas,
):
    """Why the app keeps one key and never makes a second: a replica keyed
    differently (a regenerated or lost key) stores the same retry as a second call."""
    first, second = replicas
    here = queue_over(first, FakeClock())
    elsewhere = WebhookQueue(second, bytes(32), clock=FakeClock())
    device = await paired_device(first)
    hook = await here.register(device.actor, registration())
    original = await accept(here, hook, "a")

    retry = await accept(elsewhere, hook, "a")

    assert retry.duplicate is False
    assert retry.delivery_id != original.delivery_id
    assert await delivery_rows(first) == [("pending", True), ("pending", True)]


async def test_a_device_offline_for_a_week_of_key_and_secret_rotations_gets_every_call():
    """Offline almost seven days: the device's sealing key and the hook's secret both
    roll over meanwhile. Each call stays sealed to the key that was current when it
    arrived, and a receipt just inside the window keeps both past it."""
    sessions = in_memory_session_maker()
    await create_skrift_tables(engine_for(sessions))
    world = await World(sessions, FakeClock()).pair()
    async with AsyncTestClient(app=app_for(world)) as client:
        assert (
            await post(client, world, **{"idempotency-key": "old"})
        ).status_code == 202

        world.clock.advance(timedelta(days=3))
        replacement = X25519PrivateKey.generate()
        await world.keys.register(
            world.device.actor, world.device.key_registration(2, replacement)
        )
        rotation = await world.queue.rotate(
            world.device.actor, world.hook.hook_id, timedelta(minutes=15)
        )
        world.clock.advance(timedelta(minutes=15))
        assert (
            await post(client, world, **{"idempotency-key": "late"})
        ).status_code == 401
        new_secret = {TOKEN_HEADER: rotation.secret, "idempotency-key": "new"}
        reply = await client.post(INTAKE_PATH, content=BODY, headers=new_secret)
        assert reply.status_code == 202

        # The app's engine is the in-memory database: stay inside the client.
        world.clock.advance(timedelta(days=4, minutes=-16))
        page = await world.queue.recover(world.device.actor)
        by_version = {call.key_version: call for call in page.deliveries}
        assert sorted(by_version) == [1, 2]
        for version, private in ((1, world.recipient), (2, replacement)):
            assert (
                _decode_plaintext(_open(private, by_version[version].envelope))[1]
                == BODY
            )
            receipt = await world.queue.mark_stored(
                world.device.actor, by_version[version].delivery_id
            )
            assert receipt is AckResult.APPLIED

        world.clock.advance(timedelta(days=30))
        await world.queue.sweep()
        assert await delivery_rows(sessions) == [("stored", False), ("stored", False)]
