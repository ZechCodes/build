"""One bridge's webhook socket after authentication: what it streams, when it
resends, what it acknowledges and when it stops. The bridge is scripted."""

import asyncio
import base64
from dataclasses import replace
from datetime import datetime, timedelta, timezone

import pytest
import pytest_asyncio

from buildapp.db_test_support import (
    create_skrift_tables,
    engine_for,
    live_session_maker,
)
from buildapp.webhook_models import HostedWebhookDelivery
from buildapp.webhook_queue_scope import OwnerActor
from buildapp.webhook_queue_test_support import (
    FakeClock,
    call,
    paired_device,
    queue_over,
    recreate_device,
    registration,
    repair_device,
    seal,
)
from buildapp.webhook_socket_test_support import FAST, pinned, running_session

pytestmark = pytest.mark.asyncio

EPOCH = datetime(1970, 1, 1, tzinfo=timezone.utc)


@pytest_asyncio.fixture
async def sessions(tmp_path):
    # A file, not memory: hanging up cancels the session mid-query, which discards
    # a single shared in-memory connection along with its database.
    maker = live_session_maker(tmp_path / "queue.db")
    await create_skrift_tables(engine_for(maker))
    yield maker
    await engine_for(maker).dispose()


class TickingClock(FakeClock):
    """Each reading is a millisecond later, so calls accepted in turn have a receipt order."""

    def __call__(self) -> datetime:
        self.advance(timedelta(milliseconds=1))
        return self.now


@pytest.fixture
def queue(sessions):
    return queue_over(sessions, TickingClock())


@pytest_asyncio.fixture
async def device(sessions):
    return await paired_device(sessions)


@pytest_asyncio.fixture
async def actor(sessions, device):
    return await pinned(sessions, device.device_id)


@pytest_asyncio.fixture
async def hook(queue, device):
    return await queue.register(device.actor, registration())


async def accept(queue, hook, key):
    return await queue.accept(await queue.authenticate(hook.secret), call(key), seal)


async def statuses(sessions):
    async with sessions() as db:
        from sqlalchemy import select

        return sorted((await db.scalars(select(HostedWebhookDelivery.status))).all())


# Handshake and streaming


async def test_welcome_names_the_epoch_and_only_live_hooks(queue, device, actor, hook):
    gone = await queue.register(
        device.actor, registration("reg-2", project_id="project-2")
    )
    await queue.delete(device.actor, gone.hook_id)
    async with running_session(queue, actor) as (bridge, _):
        welcome = await bridge.next()
    assert welcome == {
        "type": "welcome",
        "device_epoch": 0,
        "hooks": [
            {
                "hook_id": hook.hook_id,
                "project_id": "project-1",
                "target_agent_id": "agent-1",
                "handler_revision": "rev-1",
            }
        ],
    }


async def test_pending_calls_stream_oldest_first_with_their_binding(queue, actor, hook):
    first = await accept(queue, hook, "a")
    second = await accept(queue, hook, "b")
    async with running_session(queue, actor) as (bridge, _):
        frames = await bridge.calls(2)
    assert [frame["delivery_id"] for frame in frames] == [
        first.delivery_id,
        second.delivery_id,
    ]
    frame = frames[0]
    assert (
        base64.urlsafe_b64decode(frame["envelope"] + "==")
        == b"sealed:" + first.delivery_id.encode()
    )
    assert "=" not in frame["envelope"]
    assert (
        frame["hook_id"],
        frame["project_id"],
        frame["target_agent_id"],
        frame["handler_revision"],
    ) == (
        hook.hook_id,
        "project-1",
        "agent-1",
        "rev-1",
    )
    assert (frame["device_epoch"], frame["key_version"]) == (0, 3)
    assert frame["received_at_ms"] == (first.received_at - EPOCH) // timedelta(
        milliseconds=1
    )


async def test_a_stored_receipt_is_recorded_then_acknowledged(
    queue, sessions, actor, hook
):
    receipt = await accept(queue, hook, "a")
    async with running_session(queue, actor) as (bridge, _):
        await bridge.next_of("call")
        bridge.reply({"type": "stored", "delivery_id": receipt.delivery_id})
        assert await bridge.next_of("stored_ack") == {
            "type": "stored_ack",
            "delivery_id": receipt.delivery_id,
            "result": "applied",
        }
        # The reply was lost; the bridge says it again.
        bridge.reply({"type": "stored", "delivery_id": receipt.delivery_id})
        assert (await bridge.next_of("stored_ack"))["result"] == "already_applied"
        assert [
            frame
            for frame in await bridge.silence(FAST.resend_after * 2)
            if frame["type"] == "call"
        ] == []
    assert await statuses(sessions) == ["stored"]


# Lost acknowledgements, replayed pages and wakeups


async def test_an_unacknowledged_call_is_sent_again_with_growing_gaps(
    queue, sessions, actor, hook
):
    await accept(queue, hook, "a")
    limits = replace(FAST, resend_after=0.2, retry_base=0.2, retry_cap=0.8)
    loop = asyncio.get_running_loop()
    async with running_session(queue, actor, limits=limits) as (bridge, _):
        times, ids = [], set()
        for _ in range(4):
            ids.add((await bridge.next_of("call", timeout=3))["delivery_id"])
            times.append(loop.time())
    assert len(ids) == 1
    gaps = [later - earlier for earlier, later in zip(times, times[1:])]
    # Each gap is the ack wait plus a backoff that doubles up to its cap.
    assert gaps[0] >= limits.resend_after + limits.retry_base * 0.9
    assert gaps[-1] >= limits.resend_after + limits.retry_cap * 0.9
    # Never acknowledged, so it is still waiting for a receipt (and will expire).
    assert await statuses(sessions) == ["pending"]


async def test_a_nacked_call_is_retried_on_the_same_connection(
    queue, sessions, actor, hook
):
    receipt = await accept(queue, hook, "a")
    limits = replace(FAST, retry_base=0.2, resend_after=5, poll_every=5)
    async with running_session(queue, actor, limits=limits) as (bridge, _):
        await bridge.next_of("call")
        bridge.reply(
            {"type": "nack", "delivery_id": receipt.delivery_id, "reason": "storage"}
        )
        assert [
            f
            for f in await bridge.silence(limits.retry_base * 0.5)
            if f["type"] == "call"
        ] == []
        again = await bridge.next_of("call", timeout=2)
        assert again["delivery_id"] == receipt.delivery_id
        bridge.reply({"type": "stored", "delivery_id": receipt.delivery_id})
        assert (await bridge.next_of("stored_ack"))["result"] == "applied"
    assert await statuses(sessions) == ["stored"]


async def test_a_healthy_hook_is_reached_behind_a_thousand_blocked_calls(
    queue, sessions, device, actor, hook
):
    for index in range(1000):
        await accept(queue, hook, f"blocked-{index}")
    healthy = await queue.register(
        device.actor, registration("reg-2", project_id="project-2")
    )
    late = await accept(queue, healthy, "healthy")
    limits = replace(
        FAST,
        page_size=100,
        max_pages=2,
        retry_base=1.0,
        retry_cap=2.0,
        resend_after=5,
        poll_every=5,
    )
    async with running_session(queue, actor, limits=limits) as (bridge, _):
        storage_broken = True
        stored = set()
        deadline = asyncio.get_running_loop().time() + 20
        while len(stored) < 20:
            assert asyncio.get_running_loop().time() < deadline, f"stored {len(stored)}"
            frame = await bridge.next_of("call", timeout=10)
            if frame["delivery_id"] == late.delivery_id:
                # Storage comes back once the healthy hook's call got through.
                storage_broken = False
            if storage_broken:
                bridge.reply(
                    {
                        "type": "nack",
                        "delivery_id": frame["delivery_id"],
                        "reason": "storage",
                    }
                )
            else:
                bridge.reply({"type": "stored", "delivery_id": frame["delivery_id"]})
                stored.add(frame["delivery_id"])
    assert late.delivery_id in stored
    assert (await statuses(sessions)).count("stored") >= 20


async def test_repeated_pages_do_not_resend_a_call_still_in_flight(queue, actor, hook):
    await accept(queue, hook, "a")
    wake = asyncio.Event()
    limits = replace(FAST, resend_after=5, poll_every=5)
    async with running_session(queue, actor, limits=limits, wake=wake) as (bridge, _):
        await bridge.next_of("call")
        for _ in range(3):
            wake.set()
            await asyncio.sleep(0.05)
        assert [f for f in await bridge.silence(0.2) if f["type"] == "call"] == []


async def test_a_wake_streams_a_new_call_at_once(queue, actor, hook):
    wake = asyncio.Event()
    limits = replace(FAST, poll_every=30)
    async with running_session(queue, actor, limits=limits, wake=wake) as (bridge, _):
        await bridge.next_of("welcome")
        receipt = await accept(queue, hook, "late")
        wake.set()
        assert (await bridge.next_of("call", timeout=1))[
            "delivery_id"
        ] == receipt.delivery_id


async def test_a_missed_wake_is_covered_by_the_periodic_pass(queue, actor, hook):
    async with running_session(queue, actor) as (bridge, _):
        await bridge.next_of("welcome")
        receipt = await accept(queue, hook, "late")
        frame = await bridge.next_of("call", timeout=FAST.poll_every * 3)
        assert frame["delivery_id"] == receipt.delivery_id


async def test_a_call_accepted_by_another_replica_reaches_this_one(tmp_path):
    database = tmp_path / "shared.db"
    first, second = live_session_maker(database), live_session_maker(database)
    await create_skrift_tables(engine_for(first))
    try:
        here, there = queue_over(first, FakeClock()), queue_over(second, FakeClock())
        device = await paired_device(first)
        hook = await there.register(device.actor, registration())
        async with running_session(here, await pinned(first, device.device_id)) as (
            bridge,
            _,
        ):
            await bridge.next_of("welcome")
            receipt = await accept(there, hook, "elsewhere")
            frame = await bridge.next_of("call", timeout=FAST.poll_every * 3)
            assert frame["delivery_id"] == receipt.delivery_id
            bridge.reply({"type": "stored", "delivery_id": receipt.delivery_id})
            assert (await bridge.next_of("stored_ack"))["result"] == "applied"
        # The other replica sees the receipt.
        [summary] = await there.hooks(device.actor)
        assert (summary.pending_count, summary.stored_count) == (0, 1)
    finally:
        await engine_for(first).dispose()
        await engine_for(second).dispose()


# Backpressure and fairness


async def test_one_busy_hook_cannot_take_the_whole_window(queue, device, actor, hook):
    quiet = await queue.register(
        device.actor, registration("reg-2", project_id="project-2")
    )
    for index in range(12):
        await accept(queue, hook, f"busy-{index}")
    late = await accept(queue, quiet, "quiet")
    limits = replace(FAST, per_hook=4, in_flight=6, resend_after=5, poll_every=5)
    async with running_session(queue, actor, limits=limits) as (bridge, _):
        frames = await bridge.calls(5)
        assert [f for f in await bridge.silence(0.2) if f["type"] == "call"] == []
    by_hook = [frame["hook_id"] for frame in frames]
    assert by_hook.count(hook.hook_id) == 4
    assert frames[-1]["delivery_id"] == late.delivery_id


async def test_a_receipt_frees_room_for_the_next_call(queue, actor, hook):
    receipts = [await accept(queue, hook, f"k{index}") for index in range(3)]
    limits = replace(FAST, per_hook=2, in_flight=2, resend_after=5, poll_every=5)
    async with running_session(queue, actor, limits=limits) as (bridge, _):
        first, _second = await bridge.calls(2)
        bridge.reply({"type": "stored", "delivery_id": first["delivery_id"]})
        third = await bridge.next_of("call", timeout=1)
    assert third["delivery_id"] == receipts[2].delivery_id


# Outcomes


async def test_outcomes_settle_once_and_survive_a_lost_reply(
    queue, sessions, actor, hook
):
    receipt = await accept(queue, hook, "a")
    await queue.mark_stored(actor, receipt.delivery_id)
    outcome = {
        "type": "outcome",
        "delivery_id": receipt.delivery_id,
        "status": "refused",
        "code": "target_closed",
    }
    async with running_session(queue, actor) as (bridge, _):
        bridge.reply(outcome)
        assert await bridge.next_of("outcome_ack") == {
            "type": "outcome_ack",
            "delivery_id": receipt.delivery_id,
            "result": "applied",
        }
        bridge.reply(outcome)
        assert (await bridge.next_of("outcome_ack"))["result"] == "already_applied"
        bridge.reply({**outcome, "status": "delivered", "code": None})
        assert (await bridge.next_of("outcome_ack"))["result"] == "refused"
    assert await statuses(sessions) == ["refused"]


@pytest.mark.parametrize(
    "status, code",
    [("refused", "not_a_code"), ("delivered", "target_closed"), ("lost", None)],
)
async def test_an_outcome_outside_the_allowlist_is_answered_invalid(
    queue, sessions, actor, hook, status, code
):
    receipt = await accept(queue, hook, "a")
    async with running_session(queue, actor) as (bridge, _):
        bridge.reply(
            {
                "type": "outcome",
                "delivery_id": receipt.delivery_id,
                "status": status,
                "code": code,
            }
        )
        assert (await bridge.next_of("outcome_ack"))["result"] == "invalid"
    assert await statuses(sessions) == ["pending"]


@pytest.mark.parametrize(
    "frame",
    [
        {"type": "dance"},
        {"type": "stored"},
        {"type": "stored", "delivery_id": 7},
        {"type": "stored", "delivery_id": "x" * 129},
        {"type": "outcome", "delivery_id": "d", "status": "delivered"},
        ["not", "an", "object"],
    ],
)
async def test_a_malformed_frame_closes_the_socket(queue, actor, hook, frame):
    async with running_session(queue, actor) as (bridge, task):
        await bridge.next_of("welcome")
        bridge.reply(frame)
        await asyncio.wait_for(task, 2)
    assert bridge.close_code == 4400


# Replaced pairings


@pytest.mark.parametrize("replace_pairing", [repair_device, recreate_device])
async def test_a_replaced_pairing_stops_the_stream_without_acknowledging(
    queue, sessions, device, actor, hook, replace_pairing
):
    receipt = await accept(queue, hook, "a")
    async with running_session(queue, actor) as (bridge, task):
        await bridge.next_of("call")
        successor = await replace_pairing(sessions, device)
        bridge.reply({"type": "stored", "delivery_id": receipt.delivery_id})
        await asyncio.wait_for(task, 2)
        assert [f for f in await bridge.silence(0.1) if f["type"] == "stored_ack"] == []
    assert bridge.close_code == 4409
    assert await statuses(sessions) == ["pending"]
    # The successor never sees the old pairing's call.
    async with running_session(queue, await pinned(sessions, successor.device_id)) as (
        bridge,
        _,
    ):
        welcome = await bridge.next_of("welcome")
        assert welcome["hooks"] == []
        assert [
            f
            for f in await bridge.silence(FAST.poll_every * 1.5)
            if f["type"] == "call"
        ] == []


@pytest.mark.parametrize("replace_pairing", [repair_device, recreate_device])
async def test_a_successor_executes_only_its_own_live_hooks(
    queue, sessions, device, hook, replace_pairing
):
    """The settings inventory keeps the earlier pairing's hooks for history; the
    welcome is the execution list and names only the current pairing's live hooks."""
    successor = await replace_pairing(sessions, device)
    current = await queue.register(
        successor.actor, registration("reg-2", handler_revision="rev-2")
    )
    owner = OwnerActor(device.owner_user_id)
    inventory = {h.hook_id: h.state for h in await queue.hooks(owner)}
    assert inventory == {hook.hook_id: "pairing_replaced", current.hook_id: "active"}
    async with running_session(queue, await pinned(sessions, successor.device_id)) as (
        bridge,
        _,
    ):
        welcome = await bridge.next_of("welcome")
    assert [h["hook_id"] for h in welcome["hooks"]] == [current.hook_id]
    assert welcome["device_epoch"] == successor.epoch


async def test_a_pairing_replaced_while_idle_closes_on_the_next_pass(
    queue, sessions, device, actor, hook
):
    async with running_session(queue, actor) as (bridge, task):
        await bridge.next_of("welcome")
        await recreate_device(sessions, device)
        await asyncio.wait_for(task, FAST.poll_every * 3)
    assert bridge.close_code == 4409


async def test_a_deleted_hook_is_announced_before_further_calls(
    queue, device, actor, hook
):
    other = await queue.register(
        device.actor, registration("reg-2", project_id="project-2")
    )
    wake = asyncio.Event()
    async with running_session(queue, actor, wake=wake) as (bridge, _):
        await bridge.next_of("welcome")
        await queue.delete(device.actor, other.hook_id)
        wake.set()
        hooks = await bridge.next_of("hooks")
    assert hooks == {
        "type": "hooks",
        "device_epoch": 0,
        "hooks": [
            {
                "hook_id": hook.hook_id,
                "project_id": "project-1",
                "target_agent_id": "agent-1",
                "handler_revision": "rev-1",
            },
        ],
    }
