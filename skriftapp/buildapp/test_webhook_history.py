"""The device's bounded history reads: one hook's calls newest first and the
pairing's hook inventory, each paged by cursors bound to the request that issued them."""

from contextlib import contextmanager
from datetime import timedelta
from uuid import uuid4

import pytest
import pytest_asyncio
from sqlalchemy import event

from buildapp.db_test_support import create_skrift_tables, engine_for, in_memory_session_maker
from buildapp.webhook_history import MAX_PAGE, WebhookHistory
from buildapp.webhook_history_cursor import CursorConflict
from buildapp.webhook_queue import DELIVERY_TTL, AckResult, FinalOutcome, HookNotFound
from buildapp.models import Device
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
def queue(sessions, clock):
    return queue_over(sessions, clock)


@pytest.fixture
def history(queue):
    return WebhookHistory.for_queue(queue)


@pytest_asyncio.fixture
async def device(sessions):
    return await paired_device(sessions)


@pytest_asyncio.fixture
async def hook(queue, device):
    return await queue.register(device.actor, registration())


async def accepted(queue, hook, sender_key=None):
    credential = await queue.authenticate(hook.secret)
    return await queue.accept(credential, call(sender_key), seal)


async def move_device_to_new_owner(sessions, device):
    """Re-pair the same device id under another account."""
    new_owner = (await paired_device(sessions)).owner_user_id
    async with sessions.begin() as db:
        row = await db.get(Device, device.device_id)
        row.owner_user_id = new_owner
        row.authorization_epoch += 1
    return PairedDevice(new_owner, device.device_id, device.epoch + 1)


async def second_device_of(sessions, device):
    """Another device paired to the same account."""
    device_id = uuid4()
    async with sessions.begin() as db:
        db.add(Device(
            id=device_id, name="desktop", owner_user_id=device.owner_user_id, approved=True,
            identity_public_key_b64="identity-2", transport_public_key_b64="transport-2",
            authorization_epoch=0,
        ))
    return PairedDevice(device.owner_user_id, device_id)


async def all_calls(history, actor, hook_id, limit):
    pages, cursor = [], None
    while True:
        page = await history.calls(actor, hook_id, cursor, limit)
        pages.append(page)
        if page.next_cursor is None:
            return pages
        cursor = page.next_cursor


async def all_hooks(history, actor, project_id, limit):
    pages, cursor = [], None
    while True:
        page = await history.hooks(actor, project_id, cursor, limit)
        pages.append(page)
        if page.next_cursor is None:
            return pages
        cursor = page.next_cursor


# Calls


async def test_calls_page_newest_first_across_identical_timestamps(history, queue, clock, device, hook):
    receipts = [await accepted(queue, hook) for _ in range(3)]
    clock.advance(timedelta(seconds=1))
    receipts += [await accepted(queue, hook) for _ in range(4)]
    pages = await all_calls(history, device.actor, hook.hook_id, 2)
    assert [len(page.calls) for page in pages] == [2, 2, 2, 1]
    seen = [view.delivery_id for page in pages for view in page.calls]
    assert sorted(seen) == sorted(r.delivery_id for r in receipts) and len(set(seen)) == 7
    assert set(seen[:4]) == {r.delivery_id for r in receipts[3:]}
    received = [view.received_at for page in pages for view in page.calls]
    assert received == sorted(received, reverse=True)


async def test_a_full_last_page_has_no_next_cursor(history, queue, device, hook):
    for _ in range(2):
        await accepted(queue, hook)
    page = await history.calls(device.actor, hook.hook_id, None, 2)
    assert len(page.calls) == 2 and page.next_cursor is None


async def test_a_call_the_bridge_never_saw_is_pending_with_its_expiry(history, queue, device, hook):
    receipt = await accepted(queue, hook)
    [view] = (await history.calls(device.actor, hook.hook_id, None, 10)).calls
    assert (view.status, view.stored_at, view.closed_code, view.failure_code) == ("pending", None, None, None)
    assert view.expires_at == receipt.received_at + DELIVERY_TTL


async def test_expired_cancelled_and_settled_calls_carry_their_closure_and_outcome(
    history, queue, clock, device, hook,
):
    expired = await accepted(queue, hook)
    clock.advance(DELIVERY_TTL + timedelta(seconds=1))
    await queue.sweep()
    delivered = await accepted(queue, hook)
    await queue.mark_stored(device.actor, delivered.delivery_id)
    await queue.settle(device.actor, delivered.delivery_id, FinalOutcome("delivered"))
    failed = await accepted(queue, hook)
    await queue.settle(device.actor, failed.delivery_id, FinalOutcome("script_failed", "script_timeout"))
    cancelled = await accepted(queue, hook)
    await queue.delete(device.actor, hook.hook_id)
    views = {view.delivery_id: view for view in (await history.calls(device.actor, hook.hook_id, None, 10)).calls}
    assert (views[expired.delivery_id].status, views[expired.delivery_id].closed_code) == ("expired", "retention_elapsed")
    assert views[expired.delivery_id].closed_at is not None
    assert (views[delivered.delivery_id].status, views[delivered.delivery_id].failure_code) == ("delivered", None)
    assert views[delivered.delivery_id].stored_at is not None and views[delivered.delivery_id].settled_at is not None
    assert (views[failed.delivery_id].status, views[failed.delivery_id].failure_code) == ("script_failed", "script_timeout")
    assert (views[cancelled.delivery_id].status, views[cancelled.delivery_id].closed_code) == ("cancelled", "hook_revoked")


async def test_a_deleted_hook_keeps_its_history(history, queue, device, hook):
    await accepted(queue, hook)
    await queue.delete(device.actor, hook.hook_id)
    assert len((await history.calls(device.actor, hook.hook_id, None, 10)).calls) == 1


async def test_another_devices_hook_is_not_found(history, sessions, hook):
    other = await paired_device(sessions)
    with pytest.raises(HookNotFound):
        await history.calls(other.actor, hook.hook_id, None, 10)


async def test_a_second_device_of_the_same_owner_sees_none_of_the_first_devices_history(
    history, queue, sessions, device, hook,
):
    await accepted(queue, hook)
    second = await second_device_of(sessions, device)
    with pytest.raises(HookNotFound):
        await history.calls(second.actor, hook.hook_id, None, 10)
    assert (await history.hooks(second.actor, None, None, 10)).hooks == []


async def test_an_earlier_pairings_history_grants_no_management_or_delivery(history, queue, sessions, device, hook):
    receipt = await accepted(queue, hook)
    repaired = await repair_device(sessions, device)
    assert len((await history.calls(repaired.actor, hook.hook_id, None, 10)).calls) == 1
    with pytest.raises(HookNotFound):
        await queue.rotate(repaired.actor, hook.hook_id, None)
    with pytest.raises(HookNotFound):
        await queue.delete(repaired.actor, hook.hook_id)
    assert await queue.mark_stored(repaired.actor, receipt.delivery_id) is AckResult.REFUSED
    assert await queue.settle(repaired.actor, receipt.delivery_id, FinalOutcome("delivered")) is AckResult.REFUSED


async def test_a_repairing_sweep_closes_open_calls_as_pairing_replaced(history, queue, sessions, device, hook):
    receipt = await accepted(queue, hook)
    repaired = await repair_device(sessions, device)
    await queue.sweep()
    [view] = (await history.calls(repaired.actor, hook.hook_id, None, 10)).calls
    assert (view.delivery_id, view.status, view.closed_code) == (receipt.delivery_id, "cancelled", "pairing_replaced")
    assert view.closed_at is not None and view.failure_code is None


async def test_a_late_settlement_keeps_the_closure_beside_its_own_failure(history, queue, device, hook):
    receipt = await accepted(queue, hook)
    await queue.mark_stored(device.actor, receipt.delivery_id)
    await queue.delete(device.actor, hook.hook_id)
    await queue.settle(device.actor, receipt.delivery_id, FinalOutcome("script_failed", "script_timeout"))
    [view] = (await history.calls(device.actor, hook.hook_id, None, 10)).calls
    assert (view.status, view.failure_code, view.closed_code) == ("script_failed", "script_timeout", "hook_revoked")
    assert view.closed_at is not None and view.settled_at is not None


async def test_the_same_owner_keeps_an_earlier_pairings_history(history, queue, sessions, device, hook):
    receipt = await accepted(queue, hook)
    repaired = await repair_device(sessions, device)
    [view] = (await history.calls(repaired.actor, hook.hook_id, None, 10)).calls
    assert view.delivery_id == receipt.delivery_id


async def test_a_device_moved_to_another_owner_sees_none_of_its_earlier_hooks(history, queue, sessions, device, hook):
    await accepted(queue, hook)
    moved = await move_device_to_new_owner(sessions, device)
    with pytest.raises(HookNotFound):
        await history.calls(moved.actor, hook.hook_id, None, 10)
    assert (await history.hooks(moved.actor, None, None, 10)).hooks == []


async def test_an_unknown_or_malformed_hook_id_is_not_found(history, device, hook):
    for hook_id in ("not-a-uuid", "00000000-0000-0000-0000-000000000000"):
        with pytest.raises(HookNotFound):
            await history.calls(device.actor, hook_id, None, 10)


async def test_a_calls_cursor_is_bound_to_its_hook(history, queue, device, hook):
    other = await queue.register(device.actor, registration("reg-2"))
    for _ in range(2):
        await accepted(queue, hook)
        await accepted(queue, other)
    cursor = (await history.calls(device.actor, hook.hook_id, None, 1)).next_cursor
    with pytest.raises(CursorConflict):
        await history.calls(device.actor, other.hook_id, cursor, 1)


async def test_a_cursor_from_a_replaced_pairing_conflicts(history, queue, sessions, device, hook):
    for _ in range(2):
        await accepted(queue, hook)
    cursor = (await history.calls(device.actor, hook.hook_id, None, 1)).next_cursor
    recreated = await recreate_device(sessions, device)
    with pytest.raises(CursorConflict):
        await history.calls(recreated.actor, hook.hook_id, cursor, 1)
    assert len((await history.calls(recreated.actor, hook.hook_id, None, 10)).calls) == 2


async def test_a_hooks_cursor_from_before_repairing_conflicts(history, queue, sessions, device):
    for n in range(2):
        await queue.register(device.actor, registration(f"reg-{n}"))
    cursor = (await history.hooks(device.actor, None, None, 1)).next_cursor
    repaired = await repair_device(sessions, device)
    with pytest.raises(CursorConflict):
        await history.hooks(repaired.actor, None, cursor, 1)


@pytest.mark.parametrize("limit", [0, MAX_PAGE + 1, True, "10", 1.5, None])
async def test_limits_outside_one_to_a_hundred_are_refused(history, device, hook, limit):
    with pytest.raises(ValueError):
        await history.calls(device.actor, hook.hook_id, None, limit)
    with pytest.raises(ValueError):
        await history.hooks(device.actor, None, None, limit)


@pytest.mark.parametrize("cursor", [1, b"x", ["x"]])
async def test_a_cursor_must_be_text_or_null(history, device, hook, cursor):
    with pytest.raises(ValueError):
        await history.calls(device.actor, hook.hook_id, cursor, 10)


async def test_call_views_never_hold_payload_or_fingerprints(history, queue, device, hook):
    await accepted(queue, hook, sender_key="sender-1")
    [view] = (await history.calls(device.actor, hook.hook_id, None, 10)).calls
    fields = set(vars(view))
    assert not fields & {"envelope", "sender_key_mac", "content_mac", "secret", "body", "headers"}


@contextmanager
def statements_on(sessions):
    """Every SQL statement the history reads issue while inside the block."""
    issued = []
    sync_engine = engine_for(sessions).sync_engine

    def record(_conn, _cursor, statement, *_rest):
        issued.append(statement)

    event.listen(sync_engine, "before_cursor_execute", record)
    try:
        yield issued
    finally:
        event.remove(sync_engine, "before_cursor_execute", record)


PAYLOAD_COLUMNS = ("envelope", "sender_key_mac", "content_mac")


async def test_history_reads_never_load_a_pending_calls_envelope_or_macs(history, queue, sessions, device, hook):
    receipt = await accepted(queue, hook, sender_key="sender-1")
    [expected] = (await queue.calls(device.actor, hook.hook_id)).calls
    with statements_on(sessions) as issued:
        [listed] = (await history.calls(device.actor, hook.hook_id, None, 10)).calls
        [entry] = (await history.hooks(device.actor, None, None, 10)).hooks
    delivery_reads = [sql for sql in issued if "hosted_webhook_deliveries" in sql]
    assert len(delivery_reads) >= 2
    for sql in delivery_reads:
        assert not [column for column in PAYLOAD_COLUMNS if column in sql], sql
    assert listed == entry.last_call == expected
    assert (listed.delivery_id, listed.status, listed.body_bytes) == (receipt.delivery_id, "pending", 10)


# Inventory


async def test_inventory_pages_in_creation_order_across_identical_timestamps(history, queue, device):
    created = [await queue.register(device.actor, registration(f"reg-{n}")) for n in range(5)]
    pages = await all_hooks(history, device.actor, None, 2)
    assert [len(page.hooks) for page in pages] == [2, 2, 1]
    seen = [summary.hook_id for page in pages for summary in page.hooks]
    assert sorted(seen) == sorted(hook.hook_id for hook in created) and len(set(seen)) == 5
    assert seen == sorted(seen)  # one creation time: ordered by hook id


async def test_inventory_keeps_sub_millisecond_creation_order(history, queue, clock, device):
    first = await queue.register(device.actor, registration("reg-a"))
    clock.advance(timedelta(microseconds=100))
    second = await queue.register(device.actor, registration("reg-b"))
    pages = await all_hooks(history, device.actor, None, 1)
    assert [page.hooks[0].hook_id for page in pages] == [first.hook_id, second.hook_id]


async def test_inventory_filters_by_project_and_binds_the_cursor_to_it(history, queue, device):
    for n in range(3):
        await queue.register(device.actor, registration(f"a-{n}", project_id="project-a"))
    await queue.register(device.actor, registration("b-0", project_id="project-b"))
    pages = await all_hooks(history, device.actor, "project-a", 2)
    assert {summary.project_id for page in pages for summary in page.hooks} == {"project-a"}
    assert sum(len(page.hooks) for page in pages) == 3
    for scope in ("project-b", None):
        with pytest.raises(CursorConflict):
            await history.hooks(device.actor, scope, pages[0].next_cursor, 2)


async def test_a_hooks_cursor_is_not_a_calls_cursor(history, queue, device, hook):
    await queue.register(device.actor, registration("reg-2"))
    cursor = (await history.hooks(device.actor, None, None, 1)).next_cursor
    with pytest.raises(CursorConflict):
        await history.calls(device.actor, hook.hook_id, cursor, 1)


async def test_inventory_shows_this_devices_hooks_only(history, queue, sessions, device, hook):
    other = await paired_device(sessions)
    await queue.register(other.actor, registration())
    assert [s.hook_id for s in (await history.hooks(device.actor, None, None, 10)).hooks] == [hook.hook_id]


async def test_inventory_keeps_earlier_pairings_hooks_as_replaced(history, queue, sessions, clock, device, hook):
    repaired = await repair_device(sessions, device)
    clock.advance(timedelta(seconds=1))
    current = await queue.register(repaired.actor, registration())
    summaries = (await history.hooks(repaired.actor, None, None, 10)).hooks
    assert [(s.hook_id, s.state) for s in summaries] == [
        (hook.hook_id, "pairing_replaced"), (current.hook_id, "active"),
    ]


async def test_inventory_carries_each_hooks_newest_call(history, queue, clock, device, hook):
    quiet = await queue.register(device.actor, registration("reg-2"))
    await accepted(queue, hook)
    clock.advance(timedelta(seconds=1))
    newest = await accepted(queue, hook)
    await queue.settle(device.actor, newest.delivery_id, FinalOutcome("refused", "target_missing"))
    by_id = {s.hook_id: s for s in (await history.hooks(device.actor, None, None, 10)).hooks}
    assert by_id[quiet.hook_id].last_call is None
    last = by_id[hook.hook_id].last_call
    assert (last.delivery_id, last.status, last.failure_code) == (newest.delivery_id, "refused", "target_missing")
    assert last == (await history.calls(device.actor, hook.hook_id, None, 1)).calls[0]


async def test_inventory_rows_match_the_hook_summary(history, queue, device, hook):
    await accepted(queue, hook)
    await queue.delete(device.actor, hook.hook_id)
    [entry] = (await history.hooks(device.actor, None, None, 10)).hooks
    assert entry.summary == (await queue.hooks(device.actor))[0]
    assert entry.state == "revoked"


@pytest.mark.parametrize("project_id", ["", "bad project", 7, "x" * 129])
async def test_a_malformed_project_scope_is_refused(history, device, project_id):
    with pytest.raises(ValueError):
        await history.hooks(device.actor, project_id, None, 10)
