"""Opt-in PostgreSQL witness for device rotate/delete (same server rules as
test_webhook_queue_postgres): two requests sharing an operation id but naming
different hooks lock different rows, so both can pass the prior-outcome check; the
later one must still refuse as a conflict and change nothing."""

import asyncio

import pytest
import pytest_asyncio
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError

import buildapp.webhook_hook_lifecycle as lifecycle_module
from buildapp.db_test_support import create_skrift_tables, session_maker_for
from buildapp.test_webhook_queue_postgres import count, fresh_database
from buildapp.webhook_hook_lifecycle import HookLifecycle, OperationConflict
from buildapp.webhook_ingress_models import HostedWebhookOperation
from buildapp.webhook_models import HostedWebhookCredential
from buildapp.webhook_queue_test_support import (
    FakeClock,
    paired_device,
    queue_over,
    registration,
)

pytestmark = pytest.mark.asyncio


@pytest_asyncio.fixture
async def sessions():
    async with fresh_database() as engine:
        await create_skrift_tables(engine)
        yield session_maker_for(engine)


@pytest.mark.parametrize("second", ["rotate", "delete"])
async def test_racing_requests_for_one_operation_id_leave_one_winner(
    sessions, monkeypatch, second
):
    clock = FakeClock()
    queue, lifecycle = queue_over(sessions, clock), HookLifecycle(sessions, clock=clock)
    device = await paired_device(sessions)
    first_hook = await queue.register(device.actor, registration("reg-1"))
    second_hook = await queue.register(device.actor, registration("reg-2"))
    both_looked = asyncio.Barrier(2)
    looked_up = lifecycle_module._prior

    async def prior_then_meet(*args):
        found = await looked_up(*args)
        await asyncio.wait_for(both_looked.wait(), 10)
        return found

    monkeypatch.setattr(lifecycle_module, "_prior", prior_then_meet)
    requests = {
        "rotate": lambda: lifecycle.rotate(
            device.actor, second_hook.hook_id, "immediate", "op-1"
        ),
        "delete": lambda: lifecycle.delete(
            device.actor, second_hook.hook_id, 0, "op-1"
        ),
    }
    outcomes = await asyncio.wait_for(
        asyncio.gather(
            lifecycle.rotate(device.actor, first_hook.hook_id, "immediate", "op-1"),
            requests[second](),
            return_exceptions=True,
        ),
        30,
    )
    [lost] = [
        index
        for index, outcome in enumerate(outcomes)
        if isinstance(outcome, OperationConflict)
    ]
    winner = outcomes[1 - lost]
    assert not isinstance(winner, BaseException), winner
    untouched = (first_hook, second_hook)[lost]
    assert await queue.authenticate(untouched.secret) is not None
    assert await count(sessions, HostedWebhookCredential) == 2 + (
        getattr(winner, "secret", None) is not None
    )


async def test_an_unrelated_integrity_error_propagates_and_changes_nothing(
    sessions, monkeypatch
):
    clock = FakeClock()
    queue, lifecycle = queue_over(sessions, clock), HookLifecycle(sessions, clock=clock)
    device = await paired_device(sessions)
    first_hook = await queue.register(device.actor, registration("reg-1"))
    second_hook = await queue.register(device.actor, registration("reg-2"))
    await lifecycle.rotate(device.actor, first_hook.hook_id, "immediate", "op-1")
    async with sessions() as db:
        taken = await db.scalar(select(HostedWebhookOperation.id))
    monkeypatch.setattr(lifecycle_module, "uuid4", lambda: taken)
    with pytest.raises(IntegrityError):
        await lifecycle.rotate(device.actor, second_hook.hook_id, "immediate", "op-2")
    assert await queue.authenticate(second_hook.secret) is not None
    assert await count(sessions, HostedWebhookCredential) == 3
