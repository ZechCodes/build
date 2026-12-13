"""Opt-in PostgreSQL witnesses for hosted webhook intake (same server rules as
test_webhook_queue_postgres): concurrent sender retries store one call, and a
recipient key withdrawal serializes against an admission that is sealing."""

import asyncio

import pytest
import pytest_asyncio
from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey

import buildapp.webhook_intake as intake_module
from buildapp.db_test_support import create_skrift_tables, session_maker_for
from buildapp.test_webhook_queue_postgres import BLOCKED_WINDOW, count, fresh_database
from buildapp.webhook_ingress_test_support import signing_device
from buildapp.webhook_intake import HookRateLimit, WebhookIntake
from buildapp.webhook_models import HostedWebhookDelivery
from buildapp.webhook_queue_test_support import FakeClock, queue_over, registration
from buildapp.webhook_recipient_keys import NoRecipientKey, RecipientKeys

pytestmark = pytest.mark.asyncio

BODY = b'{"event":"push"}'


@pytest_asyncio.fixture
async def sessions():
    async with fresh_database() as engine:
        await create_skrift_tables(engine)
        yield session_maker_for(engine)


@pytest_asyncio.fixture
async def world(sessions):
    clock = FakeClock()
    queue = queue_over(sessions, clock)
    keys = RecipientKeys(sessions, clock=clock)
    device = await signing_device(sessions)
    await keys.register(device.actor, device.key_registration(1, X25519PrivateKey.generate()))
    hook = await queue.register(device.actor, registration())
    wakes = []

    async def wake(device_id):
        wakes.append(device_id)

    intake = WebhookIntake(queue, wake=wake, rate=HookRateLimit(clock=clock))
    return intake, keys, device, hook, wakes


async def test_concurrent_sender_retries_store_one_call_and_wake_once(sessions, world):
    intake, _, _, hook, wakes = world
    receipts = await asyncio.gather(*(
        intake.receive(hook.secret, BODY, [("idempotency-key", b"delivery-1")]) for _ in range(8)
    ))
    assert len({receipt.delivery_id for receipt in receipts}) == 1
    assert sorted(receipt.duplicate for receipt in receipts) == [False] + [True] * 7
    assert await count(sessions, HostedWebhookDelivery) == 1 and len(wakes) == 1


async def test_a_withdrawal_waits_for_a_sealing_admission_then_refuses_the_next(sessions, world, monkeypatch):
    intake, keys, device, hook, _ = world
    entered, release = asyncio.Event(), asyncio.Event()
    original = intake_module.recipient_key_for

    async def held_key_read(db, device_id, epoch):
        key = await original(db, device_id, epoch)
        entered.set()
        await release.wait()
        return key

    monkeypatch.setattr(intake_module, "recipient_key_for", held_key_read)
    admitting = asyncio.create_task(intake.receive(hook.secret, BODY, [("idempotency-key", b"first")]))
    await asyncio.wait_for(entered.wait(), 5)
    withdrawing = asyncio.create_task(keys.withdraw(device.actor, 1))
    await asyncio.sleep(BLOCKED_WINDOW)
    assert not withdrawing.done(), "withdrawal did not wait for the sealing admission"
    release.set()
    first = await asyncio.wait_for(admitting, 5)
    await asyncio.wait_for(withdrawing, 5)
    monkeypatch.setattr(intake_module, "recipient_key_for", original)
    with pytest.raises(NoRecipientKey):
        await intake.receive(hook.secret, BODY, [("idempotency-key", b"second")])
    again = await intake.receive(hook.secret, BODY, [("idempotency-key", b"first")])
    assert (again.delivery_id, again.duplicate) == (first.delivery_id, True)
    assert await count(sessions, HostedWebhookDelivery) == 1
