"""The hosted webhook queue: registration, credentials, acceptance, recovery,
acknowledgement and retention. Concurrency witnesses live in
``test_webhook_queue_postgres`` (SQLite takes no row locks)."""

from datetime import timedelta
from uuid import UUID

import pytest
import pytest_asyncio
from sqlalchemy import select

from buildapp.db_test_support import create_skrift_tables, engine_for, in_memory_session_maker
from buildapp.webhook_models import HostedWebhookCredential, HostedWebhookDelivery, HostedWebhookHook
from buildapp.webhook_queue import (
    DELIVERY_TTL,
    DEDUPE_RETENTION,
    MAX_CREDENTIAL_OVERLAP,
    MAX_ENVELOPE_BYTES,
    AckResult,
    DeliveryBinding,
    FinalOutcome,
    HookNotFound,
    IdempotencyConflict,
    InvalidSeal,
    NotAccepting,
    OwnerActor,
    QueueFull,
    RegistrationConflict,
    SealedPayload,
    WebhookQueue,
)
from buildapp.webhook_queue_test_support import (
    FINGERPRINT_KEY,
    FakeClock,
    call,
    paired_device,
    queue_over,
    registration,
    recreate_device,
    repair_device,
    seal,
)

DELIVERED = FinalOutcome("delivered")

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


@pytest_asyncio.fixture
async def device(sessions):
    return await paired_device(sessions)


@pytest_asyncio.fixture
async def hook(queue, device):
    registered = await queue.register(device.actor, registration())
    return registered


async def rows(sessions, model):
    async with sessions() as db:
        return list(await db.scalars(select(model)))


async def accepted(queue, hook, sender_key="sender-1", **kwargs):
    credential = await queue.authenticate(hook.secret)
    return await queue.accept(credential, call(sender_key, **kwargs), seal)


# Registration and credentials


async def test_registration_returns_a_one_time_secret_stored_only_as_a_hash(queue, sessions, hook):
    assert hook.created and hook.secret.startswith("bwh_") and len(hook.secret) > 40
    [credential] = await rows(sessions, HostedWebhookCredential)
    assert credential.secret_hash != hook.secret and hook.secret not in credential.secret_hash
    assert credential.version == 1
    [row] = await rows(sessions, HostedWebhookHook)
    assert (row.device_epoch, row.handler_revision, row.target_agent_id) == (0, "rev-1", "agent-1")


async def test_repeated_registration_key_is_idempotent_without_a_second_secret(queue, device, hook):
    again = await queue.register(device.actor, registration())
    assert (again.hook_id, again.created, again.secret) == (hook.hook_id, False, None)


async def test_registration_key_reused_for_another_target_conflicts(queue, device, hook):
    with pytest.raises(RegistrationConflict):
        await queue.register(device.actor, registration(target_agent_id="agent-2"))


async def test_registration_refuses_a_stale_pairing_epoch(queue, sessions, device):
    await repair_device(sessions, device)
    with pytest.raises(HookNotFound):
        await queue.register(device.actor, registration())


@pytest.mark.parametrize("field", ["handler_revision", "target_agent_id", "project_id"])
async def test_registration_refuses_malformed_identifiers(queue, device, field):
    with pytest.raises(ValueError):
        await queue.register(device.actor, registration(**{field: "has space"}))


async def test_hook_target_and_revision_are_not_mutable_through_the_api(queue):
    mutators = {name for name in dir(queue) if not name.startswith("_")}
    assert mutators.isdisjoint({"retarget", "update", "update_hook", "set_target"})


async def test_immediate_rotation_revokes_the_old_secret(queue, device, hook):
    rotation = await queue.rotate(device.actor, hook.hook_id, overlap=None)
    assert await queue.authenticate(hook.secret) is None
    assert (await queue.authenticate(rotation.secret)).hook_id == hook.hook_id
    assert rotation.version == 2 and rotation.previous_valid_until is None


async def test_overlap_keeps_the_old_secret_until_the_bound(queue, clock, device, hook):
    rotation = await queue.rotate(device.actor, hook.hook_id, overlap=timedelta(minutes=5))
    assert rotation.previous_valid_until == clock.now + timedelta(minutes=5)
    assert await queue.authenticate(hook.secret) is not None
    clock.advance(timedelta(minutes=5))
    assert await queue.authenticate(hook.secret) is None
    assert await queue.authenticate(rotation.secret) is not None


async def test_only_the_newest_previous_secret_overlaps(queue, device, hook):
    second = await queue.rotate(device.actor, hook.hook_id, overlap=timedelta(minutes=5))
    third = await queue.rotate(device.actor, hook.hook_id, overlap=timedelta(minutes=5))
    assert await queue.authenticate(hook.secret) is None
    assert await queue.authenticate(second.secret) is not None
    assert await queue.authenticate(third.secret) is not None


@pytest.mark.parametrize("overlap", [timedelta(0), MAX_CREDENTIAL_OVERLAP + timedelta(seconds=1)])
async def test_overlap_is_bounded(queue, device, hook, overlap):
    with pytest.raises(ValueError):
        await queue.rotate(device.actor, hook.hook_id, overlap=overlap)


async def test_rotation_keeps_accepted_calls(queue, device, hook):
    receipt = await accepted(queue, hook)
    await queue.rotate(device.actor, hook.hook_id, overlap=None)
    page = await queue.recover(device.actor)
    assert [d.delivery_id for d in page.deliveries] == [receipt.delivery_id]


async def test_owner_can_manage_but_another_owner_cannot(queue, sessions, device, hook):
    stranger = await paired_device(sessions)
    with pytest.raises(HookNotFound):
        await queue.rotate(OwnerActor(stranger.owner_user_id), hook.hook_id, overlap=None)
    with pytest.raises(HookNotFound):
        await queue.rotate(stranger.actor, hook.hook_id, overlap=None)
    rotation = await queue.rotate(OwnerActor(device.owner_user_id), hook.hook_id, overlap=None)
    assert rotation.version == 2


# Acceptance


async def test_accept_binds_and_stores_only_the_sealed_envelope(queue, sessions, device, hook):
    seen = []

    def recording_seal(binding):
        seen.append(binding)
        return seal(binding)

    credential = await queue.authenticate(hook.secret)
    receipt = await queue.accept(credential, call(), recording_seal)
    [binding] = seen
    assert binding == DeliveryBinding(
        device_id=str(device.device_id), device_epoch=0, hook_id=str(hook.hook_id),
        delivery_id=receipt.delivery_id, handler_revision="rev-1", received_at=receipt.received_at,
    )
    assert receipt.received_at.microsecond % 1000 == 0 and not receipt.duplicate
    [row] = await rows(sessions, HostedWebhookDelivery)
    assert row.envelope == b"sealed:" + receipt.delivery_id.encode() and row.key_version == 3
    assert row.expires_at == receipt.received_at + DELIVERY_TTL and row.status == "pending"
    assert b"sender-1" not in row.sender_key_mac and row.content_mac != b"d" * 32


async def test_a_transaction_sealer_reads_inside_the_acceptance_transaction(queue, sessions, hook):
    """It sees the hook row the acceptance holds, and a failure while sealing rolls the
    whole acceptance back."""
    seen = []

    async def reading_seal(db, binding):
        seen.append(await db.scalar(select(HostedWebhookHook.handler_revision).where(
            HostedWebhookHook.id == UUID(binding.hook_id))))
        if len(seen) == 2:
            raise LookupError("no key")
        return seal(binding)

    credential = await queue.authenticate(hook.secret)
    await queue.accept_sealing_in_transaction(credential, call("one"), reading_seal)
    with pytest.raises(LookupError):
        await queue.accept_sealing_in_transaction(credential, call("two"), reading_seal)
    assert seen == ["rev-1", "rev-1"] and len(await rows(sessions, HostedWebhookDelivery)) == 1


async def test_sender_retry_returns_the_original_receipt(queue, sessions, hook):
    first = await accepted(queue, hook)
    again = await accepted(queue, hook)
    assert again.delivery_id == first.delivery_id and again.duplicate
    assert len(await rows(sessions, HostedWebhookDelivery)) == 1


async def test_same_sender_key_with_a_different_body_conflicts(queue, hook):
    await accepted(queue, hook)
    with pytest.raises(IdempotencyConflict):
        await accepted(queue, hook, digest=b"e" * 32)


async def test_sender_keys_are_scoped_per_hook(queue, device, hook):
    other = await queue.register(device.actor, registration("reg-2"))
    first = await accepted(queue, hook)
    second = await accepted(queue, other)
    assert first.delivery_id != second.delivery_id and not second.duplicate


async def test_calls_without_a_sender_key_are_never_deduplicated(queue, sessions, hook):
    await accepted(queue, hook, sender_key=None)
    await accepted(queue, hook, sender_key=None)
    assert len(await rows(sessions, HostedWebhookDelivery)) == 2


async def test_dedupe_survives_payload_purge(queue, device, hook):
    first = await accepted(queue, hook)
    assert await queue.mark_stored(device.actor, first.delivery_id) is AckResult.APPLIED
    again = await accepted(queue, hook)
    assert again.delivery_id == first.delivery_id and again.duplicate


async def test_a_full_hook_refuses_rather_than_evicting(sessions, clock, device):
    queue = queue_over(sessions, clock, max_pending_per_hook=2)
    hook = await queue.register(device.actor, registration())
    kept = [await accepted(queue, hook, sender_key=f"s{n}") for n in range(2)]
    with pytest.raises(QueueFull):
        await accepted(queue, hook, sender_key="s3")
    page = await queue.recover(device.actor)
    assert {d.delivery_id for d in page.deliveries} == {r.delivery_id for r in kept}


async def test_a_seal_for_another_binding_is_refused(queue, sessions, hook):
    def wrong(binding):
        return SealedPayload(
            DeliveryBinding(**{**binding.__dict__, "handler_revision": "rev-2"}), b"x", 1,
        )

    credential = await queue.authenticate(hook.secret)
    with pytest.raises(InvalidSeal):
        await queue.accept(credential, call(), wrong)
    assert await rows(sessions, HostedWebhookDelivery) == []


@pytest.mark.parametrize("envelope", [b"", b"x" * (MAX_ENVELOPE_BYTES + 1), "text"])
async def test_only_bounded_sealed_bytes_are_accepted(queue, hook, envelope):
    credential = await queue.authenticate(hook.secret)
    with pytest.raises(InvalidSeal):
        await queue.accept(credential, call(), lambda b: SealedPayload(b, envelope, 1))


async def test_an_unsealed_return_is_refused(queue, hook):
    credential = await queue.authenticate(hook.secret)
    with pytest.raises(InvalidSeal):
        await queue.accept(credential, call(), lambda binding: b"plaintext")


async def test_an_async_sealer_is_awaited(queue, hook):
    async def async_seal(binding):
        return seal(binding)

    credential = await queue.authenticate(hook.secret)
    assert (await queue.accept(credential, call(), async_seal)).delivery_id


async def test_revocation_after_authentication_refuses_acceptance(queue, device, hook):
    credential = await queue.authenticate(hook.secret)
    await queue.rotate(device.actor, hook.hook_id, overlap=None)
    with pytest.raises(NotAccepting):
        await queue.accept(credential, call(), seal)


async def test_a_repaired_device_stops_its_old_hooks(queue, sessions, device, hook):
    credential = await queue.authenticate(hook.secret)
    await repair_device(sessions, device)
    with pytest.raises(NotAccepting):
        await queue.accept(credential, call(), seal)


# Deletion


async def test_deletion_cancels_open_calls_and_refuses_new_ones(queue, sessions, clock, device, hook):
    pending = await accepted(queue, hook, sender_key="a")
    stored = await accepted(queue, hook, sender_key="b")
    await queue.mark_stored(device.actor, stored.delivery_id)
    credential = await queue.authenticate(hook.secret)
    assert await queue.delete(device.actor, hook.hook_id) == 2
    assert await queue.authenticate(hook.secret) is None
    with pytest.raises(NotAccepting):
        await queue.accept(credential, call("c"), seal)
    calls = {c.delivery_id: c for c in (await queue.calls(device.actor, hook.hook_id)).calls}
    for receipt in (pending, stored):
        view = calls[receipt.delivery_id]
        assert (view.status, view.closed_code, view.closed_at) == ("cancelled", "hook_revoked", clock.now)
    assert all(row.envelope is None for row in await rows(sessions, HostedWebhookDelivery))
    assert (await queue.recover(device.actor)).deliveries == []


# Recovery


async def test_recovery_pages_in_receipt_order(queue, clock, device, hook):
    receipts = []
    for n in range(5):
        receipts.append(await accepted(queue, hook, sender_key=f"s{n}"))
        clock.advance(timedelta(milliseconds=1))
    seen, cursor = [], None
    while True:
        page = await queue.recover(device.actor, after=cursor, limit=2)
        seen += [d.delivery_id for d in page.deliveries]
        if page.next_cursor is None:
            break
        cursor = page.next_cursor
    assert seen == [r.delivery_id for r in receipts]


async def test_recovery_carries_the_pinned_target(queue, device, hook):
    receipt = await accepted(queue, hook)
    [delivery] = (await queue.recover(device.actor)).deliveries
    assert (delivery.delivery_id, delivery.hook_id, delivery.target_agent_id) == (
        receipt.delivery_id, str(hook.hook_id), "agent-1",
    )
    assert (delivery.handler_revision, delivery.device_epoch, delivery.key_version) == ("rev-1", 0, 3)
    assert delivery.envelope == b"sealed:" + receipt.delivery_id.encode()


async def test_recovery_never_crosses_devices_or_pairings(queue, sessions, device, hook):
    await accepted(queue, hook)
    stranger = await paired_device(sessions)
    assert (await queue.recover(stranger.actor)).deliveries == []
    repaired = await repair_device(sessions, device)
    assert (await queue.recover(repaired.actor)).deliveries == []
    with pytest.raises(HookNotFound):
        await queue.recover(device.actor)


async def test_stored_calls_leave_recovery(queue, device, hook):
    receipt = await accepted(queue, hook)
    await queue.mark_stored(device.actor, receipt.delivery_id)
    assert (await queue.recover(device.actor)).deliveries == []


async def test_a_foreign_cursor_is_refused(queue, device, hook):
    with pytest.raises(ValueError):
        await queue.recover(device.actor, after="not-a-cursor")


# Acknowledgement


async def test_stored_receipt_is_idempotent_and_purges_the_envelope(queue, sessions, device, hook):
    receipt = await accepted(queue, hook)
    assert await queue.mark_stored(device.actor, receipt.delivery_id) is AckResult.APPLIED
    assert await queue.mark_stored(device.actor, receipt.delivery_id) is AckResult.ALREADY_APPLIED
    [row] = await rows(sessions, HostedWebhookDelivery)
    assert (row.status, row.envelope) == ("stored", None)


async def test_stored_calls_never_expire(queue, clock, device, hook):
    receipt = await accepted(queue, hook)
    await queue.mark_stored(device.actor, receipt.delivery_id)
    clock.advance(DELIVERY_TTL * 2)
    assert (await queue.sweep()).expired == 0
    assert await queue.settle(device.actor, receipt.delivery_id, DELIVERED) is AckResult.APPLIED


async def test_a_final_outcome_without_a_receipt_converges(queue, device, hook):
    receipt = await accepted(queue, hook)
    assert await queue.settle(device.actor, receipt.delivery_id, DELIVERED) is AckResult.APPLIED
    assert await queue.mark_stored(device.actor, receipt.delivery_id) is AckResult.ALREADY_APPLIED
    assert await queue.settle(device.actor, receipt.delivery_id, DELIVERED) is AckResult.ALREADY_APPLIED


async def test_a_conflicting_final_outcome_is_refused(queue, sessions, device, hook):
    receipt = await accepted(queue, hook)
    await queue.settle(device.actor, receipt.delivery_id, DELIVERED)
    failed = FinalOutcome("script_failed", "script_timeout")
    assert await queue.settle(device.actor, receipt.delivery_id, failed) is AckResult.REFUSED
    [row] = await rows(sessions, HostedWebhookDelivery)
    assert (row.status, row.failure_code) == ("delivered", None)


async def test_a_late_outcome_settles_an_expired_call_and_keeps_the_expiry(queue, clock, device, hook):
    receipt = await accepted(queue, hook)
    clock.advance(DELIVERY_TTL)
    assert (await queue.sweep()).expired == 1
    expired_at = clock.now
    clock.advance(timedelta(minutes=1))
    assert await queue.settle(device.actor, receipt.delivery_id, DELIVERED) is AckResult.APPLIED
    [view] = (await queue.calls(device.actor, hook.hook_id)).calls
    assert (view.status, view.closed_code, view.closed_at) == ("delivered", "retention_elapsed", expired_at)
    assert view.settled_at == clock.now


async def test_expiry_and_cancellation_never_overwrite_a_final_outcome(queue, clock, device, hook):
    receipt = await accepted(queue, hook)
    await queue.settle(device.actor, receipt.delivery_id, DELIVERED)
    clock.advance(DELIVERY_TTL)
    assert (await queue.sweep()).expired == 0
    await queue.delete(device.actor, hook.hook_id)
    [view] = (await queue.calls(device.actor, hook.hook_id)).calls
    assert (view.status, view.closed_at) == ("delivered", None)


async def test_a_stored_receipt_after_cancellation_is_refused(queue, device, hook):
    receipt = await accepted(queue, hook)
    await queue.delete(device.actor, hook.hook_id)
    assert await queue.mark_stored(device.actor, receipt.delivery_id) is AckResult.REFUSED


async def test_acks_from_another_device_or_pairing_are_refused(queue, sessions, device, hook):
    receipt = await accepted(queue, hook)
    stranger = await paired_device(sessions)
    assert await queue.settle(stranger.actor, receipt.delivery_id, DELIVERED) is AckResult.REFUSED
    repaired = await repair_device(sessions, device)
    assert await queue.settle(repaired.actor, receipt.delivery_id, DELIVERED) is AckResult.REFUSED
    assert await queue.settle(device.actor, receipt.delivery_id, DELIVERED) is AckResult.REFUSED
    [view] = (await queue.calls(OwnerActor(device.owner_user_id), hook.hook_id)).calls
    assert view.status == "pending"


async def test_unknown_delivery_ids_are_refused(queue, device, hook):
    assert await queue.settle(device.actor, "nope", DELIVERED) is AckResult.REFUSED


@pytest.mark.parametrize("outcome", [
    ("delivered", "script_timeout"), ("script_failed", None), ("script_failed", "hook_revoked"),
    ("expired", "retention_elapsed"), ("refused", "anything"),
])
async def test_final_outcomes_use_known_codes(outcome):
    with pytest.raises(ValueError):
        FinalOutcome(*outcome)


async def test_final_outcomes_accept_the_settings_codes():
    for status, code in [
        ("script_failed", "script_interrupted"), ("refused", "target_mismatch"),
        ("refused", "decrypt_failed"), ("refused", "target_missing"),
    ]:
        FinalOutcome(status, code)


# Retention and redacted views


async def test_expired_calls_stay_visible_and_purge_their_envelope(queue, sessions, clock, device, hook):
    await accepted(queue, hook)
    clock.advance(DELIVERY_TTL - timedelta(milliseconds=1))
    assert (await queue.sweep()).expired == 0
    clock.advance(timedelta(milliseconds=1))
    assert (await queue.recover(device.actor)).deliveries == []
    assert (await queue.sweep()).expired == 1
    [row] = await rows(sessions, HostedWebhookDelivery)
    assert (row.status, row.envelope, row.closed_code) == ("expired", None, "retention_elapsed")


async def test_sweep_closes_calls_a_replaced_pairing_can_no_longer_finish(queue, sessions, clock, device, hook):
    waiting = await accepted(queue, hook, sender_key="pending")
    kept = await accepted(queue, hook, sender_key="stored")
    await queue.mark_stored(device.actor, kept.delivery_id)
    finished = await accepted(queue, hook, sender_key="finished")
    await queue.settle(device.actor, finished.delivery_id, DELIVERED)
    other = await paired_device(sessions)
    other_hook = await queue.register(other.actor, registration())
    untouched = await accepted(queue, other_hook)
    await queue.mark_stored(other.actor, untouched.delivery_id)
    repaired = await repair_device(sessions, device)
    clock.advance(timedelta(seconds=1))
    result = await queue.sweep()
    assert (result.pairing_replaced, result.expired) == (2, 0)
    closed = {str(r.id): r for r in await rows(sessions, HostedWebhookDelivery) if r.hook_id == UUID(hook.hook_id)}
    for receipt in (waiting, kept):
        row = closed[receipt.delivery_id]
        assert (row.status, row.closed_code, row.envelope, row.closed_at) == ("cancelled", "pairing_replaced", None, clock.now)
    assert (closed[finished.delivery_id].status, closed[finished.delivery_id].closed_code) == ("delivered", None)
    with pytest.raises(HookNotFound):
        await queue.recover(device.actor)
    assert (await queue.recover(repaired.actor)).deliveries == []
    for actor in (device.actor, repaired.actor):
        for receipt in (waiting, kept):
            assert await queue.mark_stored(actor, receipt.delivery_id) is AckResult.REFUSED
            assert await queue.settle(actor, receipt.delivery_id, DELIVERED) is AckResult.REFUSED
    [survivor] = (await queue.calls(other.actor, other_hook.hook_id)).calls
    assert survivor.status == "stored"
    assert (await queue.sweep()).pairing_replaced == 0


async def test_a_recreated_device_row_never_revives_the_old_pairing(queue, sessions, device, hook):
    waiting = await accepted(queue, hook, sender_key="pending")
    kept = await accepted(queue, hook, sender_key="stored")
    await queue.mark_stored(device.actor, kept.delivery_id)
    old_credential = await queue.authenticate(hook.secret)
    recreated = await recreate_device(sessions, device)
    assert recreated.actor == device.actor
    owner = OwnerActor(device.owner_user_id)
    [summary] = await queue.hooks(owner)
    assert summary.state == "pairing_replaced"
    assert (await queue.recover(recreated.actor)).deliveries == []
    assert await queue.hooks(recreated.actor) == []
    assert await queue.mark_stored(recreated.actor, waiting.delivery_id) is AckResult.REFUSED
    assert await queue.settle(recreated.actor, kept.delivery_id, DELIVERED) is AckResult.REFUSED
    with pytest.raises(NotAccepting):
        await queue.accept(old_credential, call("new"), seal)
    assert (await queue.sweep()).pairing_replaced == 2
    assert await queue.settle(recreated.actor, kept.delivery_id, DELIVERED) is AckResult.REFUSED
    statuses = {view.delivery_id: (view.status, view.closed_code) for view in (await queue.calls(owner, hook.hook_id)).calls}
    assert statuses == {d.delivery_id: ("cancelled", "pairing_replaced") for d in (waiting, kept)}
    fresh = await queue.register(recreated.actor, registration())
    assert fresh.created and fresh.hook_id != hook.hook_id
    assert [s.hook_id for s in await queue.hooks(recreated.actor)] == [fresh.hook_id]


async def test_summaries_mark_hooks_of_a_replaced_pairing(queue, sessions, device, hook):
    await accepted(queue, hook)
    await repair_device(sessions, device)
    [summary] = await queue.hooks(OwnerActor(device.owner_user_id))
    assert summary.state == "pairing_replaced"
    await queue.sweep()
    [summary] = await queue.hooks(OwnerActor(device.owner_user_id))
    assert (summary.state, summary.pending_count, summary.stored_count) == ("pairing_replaced", 0, 0)
    await queue.delete(OwnerActor(device.owner_user_id), hook.hook_id)
    [summary] = await queue.hooks(OwnerActor(device.owner_user_id))
    assert summary.state == "revoked"


async def test_retention_purges_finished_rows_but_never_open_ones(queue, sessions, clock, device, hook):
    await accepted(queue, hook, sender_key="pending")
    stored_call = await accepted(queue, hook, sender_key="stored")
    done = await accepted(queue, hook, sender_key="done")
    await queue.mark_stored(device.actor, stored_call.delivery_id)
    await queue.settle(device.actor, done.delivery_id, DELIVERED)
    clock.advance(DEDUPE_RETENTION)
    result = await queue.sweep()
    assert (result.expired, result.purged) == (1, 1)
    assert sorted(r.status for r in await rows(sessions, HostedWebhookDelivery)) == ["expired", "stored"]
    clock.advance(DEDUPE_RETENTION)
    assert (await queue.sweep()).purged == 1


async def test_a_late_outcome_restarts_the_retention_window(queue, sessions, clock, device, hook):
    receipt = await accepted(queue, hook)
    clock.advance(DEDUPE_RETENTION - timedelta(days=1))
    await queue.sweep()
    await queue.settle(device.actor, receipt.delivery_id, DELIVERED)
    clock.advance(timedelta(days=1))
    assert (await queue.sweep()).purged == 0
    clock.advance(DEDUPE_RETENTION)
    assert (await queue.sweep()).purged == 1


async def test_deleted_hooks_disappear_after_their_last_call(queue, sessions, clock, device, hook):
    receipt = await accepted(queue, hook)
    await queue.settle(device.actor, receipt.delivery_id, DELIVERED)
    await queue.delete(device.actor, hook.hook_id)
    clock.advance(DEDUPE_RETENTION)
    await queue.sweep()
    assert await rows(sessions, HostedWebhookHook) == []
    assert await rows(sessions, HostedWebhookCredential) == []


async def test_summaries_count_open_calls_and_show_credentials(queue, clock, device, hook):
    first = await accepted(queue, hook, sender_key="a")
    clock.advance(timedelta(seconds=1))
    second = await accepted(queue, hook, sender_key="b")
    await queue.mark_stored(device.actor, second.delivery_id)
    rotation = await queue.rotate(device.actor, hook.hook_id, overlap=timedelta(minutes=1))
    [summary] = await queue.hooks(device.actor)
    assert (summary.hook_id, summary.label, summary.state) == (str(hook.hook_id), "Deploys", "active")
    assert (summary.pending_count, summary.oldest_pending_received_at) == (1, first.received_at)
    assert (summary.stored_count, summary.oldest_stored_received_at) == (1, second.received_at)
    assert (summary.credential_version, summary.rotated_at) == (2, clock.now)
    assert summary.previous_valid_until == rotation.previous_valid_until
    assert await queue.hooks(device.actor, project_id="other") == []


async def test_call_history_is_redacted(queue, device, hook):
    await accepted(queue, hook)
    [view] = (await queue.calls(device.actor, hook.hook_id)).calls
    fields = set(view.__dataclass_fields__)
    assert fields.isdisjoint({"envelope", "sender_key", "sender_key_mac", "content_mac", "content_digest"})
    assert view.body_bytes == 10


async def test_call_history_pages_newest_first(queue, clock, device, hook):
    receipts = []
    for n in range(3):
        receipts.append(await accepted(queue, hook, sender_key=f"s{n}"))
        clock.advance(timedelta(milliseconds=1))
    first = await queue.calls(device.actor, hook.hook_id, limit=2)
    rest = await queue.calls(device.actor, hook.hook_id, after=first.next_cursor, limit=2)
    assert [c.delivery_id for c in first.calls + rest.calls] == [r.delivery_id for r in reversed(receipts)]
    assert rest.next_cursor is None


async def test_fingerprint_key_must_be_strong(sessions, clock):
    with pytest.raises(ValueError):
        WebhookQueue(sessions, FINGERPRINT_KEY[:16], clock=clock)
