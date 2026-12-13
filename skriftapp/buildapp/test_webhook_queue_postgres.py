"""Opt-in PostgreSQL concurrency witnesses for the hosted webhook queue.

WEBHOOK_QUEUE_TEST_POSTGRES_URL must name a loopback-only disposable server whose
database and role are both ``webhook_queue_test``. Each case creates and drops its
own database. The normal unit gate skips these cases when the URL is absent.
"""

import asyncio
import os
from contextlib import asynccontextmanager

import pytest
import pytest_asyncio
from alembic.autogenerate import compare_metadata
from alembic.migration import MigrationContext
from alembic.operations import Operations
from sqlalchemy import func, select

from buildapp.db_test_support import create_skrift_tables, disposable_postgres_database, session_maker_for
from buildapp.migration_test_support import load_migration, migration_path
from buildapp.test_webhook_migration import MIGRATION, model_metadata
from buildapp.webhook_models import HostedWebhookDelivery, HostedWebhookHook
from buildapp.webhook_queue import (
    AckResult,
    FinalOutcome,
    NotAccepting,
    OwnerActor,
    QueueFull,
)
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

pytestmark = pytest.mark.asyncio

ROLE = "webhook_queue_test"
# How long a blocked transaction is given to (wrongly) get through.
BLOCKED_WINDOW = 0.3


@asynccontextmanager
async def fresh_database():
    raw_url = os.environ.get("WEBHOOK_QUEUE_TEST_POSTGRES_URL")
    if not raw_url:
        pytest.skip("requires explicitly configured disposable local PostgreSQL")
    async with disposable_postgres_database(raw_url, role=ROLE) as engine:
        yield engine


@pytest_asyncio.fixture
async def sessions():
    async with fresh_database() as engine:
        await create_skrift_tables(engine)
        yield session_maker_for(engine)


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
    return await queue.register(device.actor, registration())


async def count(sessions, model) -> int:
    async with sessions() as db:
        return await db.scalar(select(func.count()).select_from(model))


class HeldSeal:
    """A sealer that holds the accepting transaction open until released."""

    def __init__(self):
        self.entered = asyncio.Event()
        self.release = asyncio.Event()

    async def __call__(self, binding):
        self.entered.set()
        await self.release.wait()
        return seal(binding)


async def while_accept_is_sealing(queue, hook, competitor):
    """Start an accept, run ``competitor`` once it holds the hook lock, prove the
    competitor waits, then let both finish. Returns (receipt, competitor result)."""
    held = HeldSeal()
    credential = await queue.authenticate(hook.secret)
    accepting = asyncio.create_task(queue.accept(credential, call(), held))
    await asyncio.wait_for(held.entered.wait(), 5)
    competing = asyncio.create_task(competitor())
    await asyncio.sleep(BLOCKED_WINDOW)
    assert not competing.done(), "competitor did not wait for the accepting transaction"
    held.release.set()
    return await asyncio.wait_for(accepting, 5), await asyncio.wait_for(competing, 5)


async def test_concurrent_retries_store_one_call(queue, sessions, hook):
    credential = await queue.authenticate(hook.secret)
    receipts = await asyncio.gather(*(queue.accept(credential, call(), seal) for _ in range(8)))
    assert len({r.delivery_id for r in receipts}) == 1
    assert sorted(r.duplicate for r in receipts) == [False] + [True] * 7
    assert await count(sessions, HostedWebhookDelivery) == 1


async def test_concurrent_registrations_create_one_hook(queue, sessions, device):
    results = await asyncio.gather(*(queue.register(device.actor, registration()) for _ in range(6)))
    assert len({r.hook_id for r in results}) == 1
    assert sum(r.created for r in results) == 1
    assert await count(sessions, HostedWebhookHook) == 1


async def test_a_full_hook_admits_exactly_its_cap_under_contention(sessions, clock, device):
    queue = queue_over(sessions, clock, max_pending_per_hook=3)
    hook = await queue.register(device.actor, registration())
    credential = await queue.authenticate(hook.secret)
    results = await asyncio.gather(
        *(queue.accept(credential, call(f"s{n}"), seal) for n in range(8)), return_exceptions=True,
    )
    assert sum(isinstance(r, QueueFull) for r in results) == 5
    assert await count(sessions, HostedWebhookDelivery) == 3


async def test_revocation_waits_for_an_acceptance_then_refuses_the_next(queue, device, hook):
    credential = await queue.authenticate(hook.secret)
    receipt, _ = await while_accept_is_sealing(
        queue, hook, lambda: queue.rotate(device.actor, hook.hook_id, overlap=None),
    )
    with pytest.raises(NotAccepting):
        await queue.accept(credential, call("next"), seal)
    [kept] = (await queue.recover(device.actor)).deliveries
    assert kept.delivery_id == receipt.delivery_id


async def test_deletion_waits_for_an_acceptance_then_cancels_it(queue, device, hook):
    receipt, cancelled = await while_accept_is_sealing(
        queue, hook, lambda: queue.delete(device.actor, hook.hook_id),
    )
    assert cancelled == 1
    [view] = (await queue.calls(device.actor, hook.hook_id)).calls
    assert (view.delivery_id, view.status) == (receipt.delivery_id, "cancelled")


async def test_repairing_waits_for_an_acceptance_and_the_new_pairing_never_sees_it(queue, sessions, device, hook):
    receipt, repaired = await while_accept_is_sealing(queue, hook, lambda: repair_device(sessions, device))
    assert (await queue.recover(repaired.actor)).deliveries == []
    assert await queue.mark_stored(repaired.actor, receipt.delivery_id) is AckResult.REFUSED
    assert await queue.mark_stored(device.actor, receipt.delivery_id) is AckResult.REFUSED


async def test_a_replaced_pairing_closes_its_stored_calls(queue, sessions, device, hook):
    credential = await queue.authenticate(hook.secret)
    receipt = await queue.accept(credential, call(), seal)
    await queue.mark_stored(device.actor, receipt.delivery_id)
    await repair_device(sessions, device)
    assert (await queue.sweep()).pairing_replaced == 1
    [view] = (await queue.calls(OwnerActor(device.owner_user_id), hook.hook_id)).calls
    assert (view.status, view.closed_code) == ("cancelled", "pairing_replaced")
    [summary] = await queue.hooks(OwnerActor(device.owner_user_id))
    assert (summary.state, summary.pending_count, summary.stored_count) == ("pairing_replaced", 0, 0)


async def test_a_recreated_device_row_never_revives_the_old_pairing(queue, sessions, device, hook):
    credential = await queue.authenticate(hook.secret)
    waiting = await queue.accept(credential, call("pending"), seal)
    kept = await queue.accept(credential, call("stored"), seal)
    await queue.mark_stored(device.actor, kept.delivery_id)
    recreated = await recreate_device(sessions, device)
    assert recreated.actor == device.actor
    [summary] = await queue.hooks(OwnerActor(device.owner_user_id))
    assert summary.state == "pairing_replaced"
    assert (await queue.recover(recreated.actor)).deliveries == []
    assert await queue.mark_stored(recreated.actor, waiting.delivery_id) is AckResult.REFUSED
    assert await queue.settle(recreated.actor, kept.delivery_id, FinalOutcome("delivered")) is AckResult.REFUSED
    with pytest.raises(NotAccepting):
        await queue.accept(credential, call("new"), seal)
    assert (await queue.sweep()).pairing_replaced == 2
    views = (await queue.calls(OwnerActor(device.owner_user_id), hook.hook_id)).calls
    assert {(view.status, view.closed_code) for view in views} == {("cancelled", "pairing_replaced")}
    fresh = await queue.register(recreated.actor, registration())
    assert fresh.created and fresh.hook_id != hook.hook_id


async def test_an_outcome_racing_a_repair_and_sweep_lands_in_exactly_one_end_state(queue, sessions, device, hook):
    credential = await queue.authenticate(hook.secret)
    receipt = await queue.accept(credential, call(), seal)
    await queue.mark_stored(device.actor, receipt.delivery_id)

    async def repair_then_sweep():
        await repair_device(sessions, device)
        return await queue.sweep()

    settled, swept = await asyncio.gather(
        queue.settle(device.actor, receipt.delivery_id, FinalOutcome("delivered")), repair_then_sweep(),
    )
    [view] = (await queue.calls(OwnerActor(device.owner_user_id), hook.hook_id)).calls
    if settled is AckResult.APPLIED:
        assert (view.status, swept.pairing_replaced) == ("delivered", 0)
    else:
        assert (view.status, view.closed_code, swept.pairing_replaced) == ("cancelled", "pairing_replaced", 1)


async def test_conflicting_final_outcomes_settle_once(queue, device, hook):
    credential = await queue.authenticate(hook.secret)
    receipt = await queue.accept(credential, call(), seal)
    outcomes = [FinalOutcome("delivered"), FinalOutcome("script_failed", "script_timeout")] * 3
    results = await asyncio.gather(*(queue.settle(device.actor, receipt.delivery_id, o) for o in outcomes))
    applied = [o for o, r in zip(outcomes, results) if r is AckResult.APPLIED]
    assert len(applied) == 1
    winners = [r for o, r in zip(outcomes, results) if o == applied[0]]
    assert winners.count(AckResult.ALREADY_APPLIED) == 2
    assert results.count(AckResult.REFUSED) == 3


async def test_racing_receipt_and_outcome_converge_on_the_outcome(queue, device, hook):
    credential = await queue.authenticate(hook.secret)
    receipt = await queue.accept(credential, call(), seal)
    stored, settled = await asyncio.gather(
        queue.mark_stored(device.actor, receipt.delivery_id),
        queue.settle(device.actor, receipt.delivery_id, FinalOutcome("delivered")),
    )
    assert settled is AckResult.APPLIED and stored is not AckResult.REFUSED
    [view] = (await queue.calls(device.actor, hook.hook_id)).calls
    assert view.status == "delivered"


async def test_migration_matches_the_models_on_postgres():
    async with fresh_database() as engine:
        async with engine.begin() as connection:
            drift = await connection.run_sync(_upgrade_and_compare)
    assert drift == []


def _upgrade_and_compare(db):
    with Operations.context(MigrationContext.configure(db)):
        load_migration(migration_path(MIGRATION)).upgrade()
    context = MigrationContext.configure(db, opts={"compare_type": True})
    return compare_metadata(context, model_metadata())
