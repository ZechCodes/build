"""Device-driven rotate and delete, made safe to retry by the device's own operation
id: a lost reply never rotates twice nor shows a secret again, and a deletion only
happens if the device saw every open call it is about to cancel."""

from datetime import timedelta

import pytest
import pytest_asyncio
from sqlalchemy import func, select
from sqlalchemy.exc import IntegrityError

from buildapp import webhook_hook_lifecycle as lifecycle_module
from buildapp.db_test_support import create_skrift_tables, engine_for, in_memory_session_maker
from buildapp.models import Device
from buildapp.webhook_hook_lifecycle import (
    OPERATION_RETENTION,
    HookLifecycle,
    OperationConflict,
    PendingChanged,
)
from buildapp.webhook_ingress_models import HostedWebhookOperation
from buildapp.webhook_models import HostedWebhookCredential
from buildapp.webhook_queue import (
    MAX_CREDENTIAL_OVERLAP,
    HookNotFound,
    RegistrationConflict,
)
from buildapp.webhook_queue_scope import DeviceActor, whole_milliseconds
from buildapp.webhook_queue_test_support import (
    FakeClock,
    call,
    paired_device,
    queue_over,
    recreate_device,
    registration,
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
def lifecycle(sessions, clock):
    return HookLifecycle(sessions, clock=clock)


@pytest_asyncio.fixture
async def device(sessions):
    return await paired_device(sessions)


@pytest_asyncio.fixture
async def hook(queue, device):
    return await queue.register(device.actor, registration())


async def accept(queue, secret, sender_key="sender-1"):
    return await queue.accept(await queue.authenticate(secret), call(sender_key), seal)


async def count(sessions, model):
    async with sessions() as db:
        return await db.scalar(select(func.count()).select_from(model))


# Rotation


async def test_immediate_rotation_issues_a_secret_and_revokes_the_old_one(queue, lifecycle, device, hook):
    rotated = await lifecycle.rotate(device.actor, hook.hook_id, "immediate", "op-1")
    assert (rotated.key_version, rotated.previous_valid_until, rotated.replayed) == (2, None, False)
    assert rotated.secret.startswith("bwh_")
    assert await queue.authenticate(hook.secret) is None
    assert await queue.authenticate(rotated.secret) is not None


async def test_overlap_rotation_keeps_the_old_secret_for_the_fixed_window(queue, lifecycle, clock, device, hook):
    rotated = await lifecycle.rotate(device.actor, hook.hook_id, "overlap", "op-1")
    assert rotated.previous_valid_until == whole_milliseconds(clock.now) + MAX_CREDENTIAL_OVERLAP
    assert await queue.authenticate(hook.secret) is not None
    clock.advance(MAX_CREDENTIAL_OVERLAP)
    assert await queue.authenticate(hook.secret) is None


async def test_a_lost_rotation_reply_never_rotates_twice_or_shows_the_secret_again(
    queue, lifecycle, sessions, clock, device, hook,
):
    first = await lifecycle.rotate(device.actor, hook.hook_id, "immediate", "op-1")
    clock.advance(timedelta(seconds=5))
    retry = await lifecycle.rotate(device.actor, hook.hook_id, "immediate", "op-1")
    assert retry.secret is None and retry.replayed
    assert (retry.key_version, retry.rotated_at, retry.previous_valid_until) == (
        first.key_version, first.rotated_at, first.previous_valid_until,
    )
    assert await count(sessions, HostedWebhookCredential) == 2
    assert await queue.authenticate(first.secret) is not None


@pytest.mark.parametrize("change", ["mode", "hook", "kind"])
async def test_an_operation_id_reused_for_another_request_conflicts(queue, lifecycle, device, hook, change):
    other = await queue.register(device.actor, registration("reg-2"))
    await lifecycle.rotate(device.actor, hook.hook_id, "immediate", "op-1")
    reuse = {
        "mode": lambda: lifecycle.rotate(device.actor, hook.hook_id, "overlap", "op-1"),
        "hook": lambda: lifecycle.rotate(device.actor, other.hook_id, "immediate", "op-1"),
        "kind": lambda: lifecycle.delete(device.actor, hook.hook_id, 0, "op-1"),
    }
    with pytest.raises(OperationConflict):
        await reuse[change]()


@pytest.mark.parametrize("change", ["rotate", "delete"])
async def test_losing_a_race_for_an_operation_id_conflicts_and_changes_nothing(
    queue, lifecycle, sessions, device, hook, change, monkeypatch,
):
    """Two requests naming different hooks lock different rows, so both can find no
    prior outcome; the later insert must still refuse as a conflict."""
    other = await queue.register(device.actor, registration("reg-2"))
    await lifecycle.rotate(device.actor, hook.hook_id, "immediate", "op-1")

    async def unseen(*_args):
        return None

    monkeypatch.setattr(lifecycle_module, "_prior", unseen)
    racing = {
        "rotate": lambda: lifecycle.rotate(device.actor, other.hook_id, "immediate", "op-1"),
        "delete": lambda: lifecycle.delete(device.actor, other.hook_id, 0, "op-1"),
    }
    with pytest.raises(OperationConflict):
        await racing[change]()
    assert await queue.authenticate(other.secret) is not None
    assert await count(sessions, HostedWebhookCredential) == 3


async def test_an_unrelated_integrity_error_is_not_reported_as_a_conflict(
    queue, lifecycle, sessions, device, hook, monkeypatch,
):
    """Only a committed row holding this operation id makes a conflict: a different
    violation (here a reused primary key) propagates and still changes nothing."""
    other = await queue.register(device.actor, registration("reg-2"))
    await lifecycle.rotate(device.actor, hook.hook_id, "immediate", "op-1")
    async with sessions() as db:
        taken = await db.scalar(select(HostedWebhookOperation.id))
    monkeypatch.setattr(lifecycle_module, "uuid4", lambda: taken)
    with pytest.raises(IntegrityError):
        await lifecycle.rotate(device.actor, other.hook_id, "immediate", "op-2")
    assert await queue.authenticate(other.secret) is not None
    assert await count(sessions, HostedWebhookCredential) == 3


@pytest.mark.parametrize("bad", [{"mode": "zero"}, {"mode": None}, {"operation_id": ""}, {"operation_id": "a b"},
                                 {"operation_id": "x" * 129}])
async def test_malformed_requests_are_refused_before_any_change(lifecycle, sessions, device, hook, bad):
    args = {"mode": "immediate", "operation_id": "op-1", **bad}
    with pytest.raises(ValueError):
        await lifecycle.rotate(device.actor, hook.hook_id, args["mode"], args["operation_id"])
    assert await count(sessions, HostedWebhookCredential) == 1


# Deletion


async def test_deletion_with_the_seen_count_cancels_and_revokes(queue, lifecycle, device, hook):
    await accept(queue, hook.secret)
    deleted = await lifecycle.delete(device.actor, hook.hook_id, 1, "op-del")
    assert (deleted.cancelled, deleted.replayed) == (1, False)
    assert await queue.authenticate(hook.secret) is None


async def test_a_repeated_deletion_returns_its_first_result(lifecycle, clock, queue, device, hook):
    await accept(queue, hook.secret)
    first = await lifecycle.delete(device.actor, hook.hook_id, 1, "op-del")
    clock.advance(timedelta(minutes=1))
    retry = await lifecycle.delete(device.actor, hook.hook_id, 1, "op-del")
    assert (retry.cancelled, retry.deleted_at, retry.replayed) == (first.cancelled, first.deleted_at, True)


async def test_a_changed_count_refuses_without_deleting(queue, lifecycle, device, hook):
    await accept(queue, hook.secret)
    with pytest.raises(PendingChanged) as refused:
        await lifecycle.delete(device.actor, hook.hook_id, 0, "op-del")
    assert refused.value.actual == 1
    assert (await accept(queue, hook.secret, "sender-2")).duplicate is False
    # The refused attempt recorded nothing: the same id may be used with the right count.
    assert (await lifecycle.delete(device.actor, hook.hook_id, 2, "op-del")).cancelled == 2


async def test_a_stored_call_still_counts_so_storing_is_no_conflict(queue, lifecycle, device, hook):
    receipt = await accept(queue, hook.secret)
    await queue.mark_stored(device.actor, receipt.delivery_id)
    assert (await lifecycle.delete(device.actor, hook.hook_id, 1, "op-del")).cancelled == 1


async def test_an_acceptance_after_the_device_counted_conflicts(queue, lifecycle, device, hook):
    seen = 0
    await accept(queue, hook.secret)
    with pytest.raises(PendingChanged):
        await lifecycle.delete(device.actor, hook.hook_id, seen, "op-del")


async def test_settled_calls_do_not_count(queue, lifecycle, device, hook):
    from buildapp.webhook_queue import FinalOutcome

    receipt = await accept(queue, hook.secret)
    await queue.settle(device.actor, receipt.delivery_id, FinalOutcome("delivered"))
    assert (await lifecycle.delete(device.actor, hook.hook_id, 0, "op-del")).cancelled == 0


@pytest.mark.parametrize("expected", [-1, True, "0", 1.0])
async def test_the_expected_count_must_be_a_non_negative_integer(lifecycle, device, hook, expected):
    with pytest.raises(ValueError):
        await lifecycle.delete(device.actor, hook.hook_id, expected, "op-del")


# After revocation


async def test_a_deleted_hook_cannot_be_rotated_or_deleted_by_a_new_operation(lifecycle, device, hook):
    await lifecycle.delete(device.actor, hook.hook_id, 0, "op-del")
    with pytest.raises(HookNotFound):
        await lifecycle.rotate(device.actor, hook.hook_id, "immediate", "op-rot")
    with pytest.raises(HookNotFound):
        await lifecycle.delete(device.actor, hook.hook_id, 0, "op-del-2")


async def test_a_stale_registration_retry_after_deletion_creates_nothing(queue, lifecycle, device, hook):
    await lifecycle.delete(device.actor, hook.hook_id, 0, "op-del")
    with pytest.raises(RegistrationConflict):
        await queue.register(device.actor, registration())
    assert [(h.hook_id, h.state) for h in await queue.hooks(device.actor)] == [(hook.hook_id, "revoked")]


async def test_another_devices_hook_is_not_found(queue, lifecycle, sessions, hook):
    stranger = await paired_device(sessions)
    with pytest.raises(HookNotFound):
        await lifecycle.rotate(stranger.actor, hook.hook_id, "immediate", "op-1")
    with pytest.raises(HookNotFound):
        await lifecycle.delete(stranger.actor, hook.hook_id, 0, "op-1")


# Pairing scope


async def pinned(sessions, device):
    async with sessions() as db:
        created_at = (await db.get(Device, device.device_id)).created_at
    return DeviceActor(device.device_id, device.epoch, pairing_created_at=created_at)


async def test_a_request_authenticated_before_the_row_was_recreated_changes_nothing(
    queue, lifecycle, sessions, device, hook,
):
    actor = await pinned(sessions, device)
    recreated = await recreate_device(sessions, device)
    fresh = await queue.register(recreated.actor, registration())
    for attempt in (
        lambda: lifecycle.rotate(actor, fresh.hook_id, "immediate", "op-1"),
        lambda: lifecycle.delete(actor, fresh.hook_id, 0, "op-1"),
    ):
        with pytest.raises(HookNotFound):
            await attempt()
    assert await queue.authenticate(fresh.secret) is not None


async def test_a_recreated_device_inherits_no_operation_receipts(queue, lifecycle, sessions, device, hook):
    await lifecycle.rotate(device.actor, hook.hook_id, "immediate", "op-1")
    recreated = await recreate_device(sessions, device)
    fresh = await queue.register(recreated.actor, registration())
    rotated = await lifecycle.rotate(recreated.actor, fresh.hook_id, "immediate", "op-1")
    assert (rotated.replayed, rotated.key_version) == (False, 2) and rotated.secret is not None


# Retention


async def test_operation_receipts_are_kept_for_the_retention_window_only(lifecycle, sessions, clock, queue, device, hook):
    await lifecycle.rotate(device.actor, hook.hook_id, "immediate", "op-1")
    clock.advance(OPERATION_RETENTION - timedelta(seconds=1))
    assert (await lifecycle.rotate(device.actor, hook.hook_id, "immediate", "op-1")).replayed
    clock.advance(timedelta(seconds=2))
    other = await queue.register(device.actor, registration("reg-2"))
    await lifecycle.rotate(device.actor, other.hook_id, "immediate", "op-2")
    assert await count(sessions, HostedWebhookOperation) == 1
