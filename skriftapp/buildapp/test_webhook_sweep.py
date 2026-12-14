"""The scheduled sweep: no socket needed, safe across replicas, retried after failure.

The PostgreSQL lock case is opt-in through WEBHOOK_QUEUE_TEST_POSTGRES_URL, as in
``test_webhook_queue_postgres``."""

import os
from datetime import timedelta

import pytest
import pytest_asyncio
from sqlalchemy import select, text

from buildapp.db_test_support import (
    create_skrift_tables,
    disposable_postgres_database,
    engine_for,
    file_session_maker,
    session_maker_for,
)
from buildapp.webhook_models import HostedWebhookDelivery
from buildapp.webhook_queue import DELIVERY_TTL, QueueFull
from buildapp.webhook_queue_test_support import (
    FakeClock,
    call,
    paired_device,
    queue_over,
    registration,
    repair_device,
    seal,
)
from buildapp.webhook_sweep import SWEEP_LOCK, SweepSchedule, run_sweeps, sweep_once

pytestmark = pytest.mark.asyncio


class Stop(Exception):
    pass


def sleeps_then_stop(count: int):
    delays: list[float] = []

    async def sleep(delay: float) -> None:
        delays.append(delay)
        if len(delays) >= count:
            raise Stop()

    return delays, sleep


@pytest_asyncio.fixture
async def sessions(tmp_path):
    maker = file_session_maker(tmp_path / "queue.db")
    await create_skrift_tables(engine_for(maker))
    yield maker
    await engine_for(maker).dispose()


async def statuses(sessions):
    async with sessions() as db:
        return sorted((await db.scalars(select(HostedWebhookDelivery.status))).all())


async def one_scheduled_round(sessions, clock):
    _, sleep = sleeps_then_stop(1)
    with pytest.raises(Stop):
        await run_sweeps(lambda: sweep_once(sessions, clock()), sleep=sleep)


async def test_an_expired_call_releases_capacity_with_no_socket_open(sessions):
    clock = FakeClock()
    queue = queue_over(sessions, clock, max_pending_per_hook=1)
    device = await paired_device(sessions)
    hook = await queue.register(device.actor, registration())
    credential = await queue.authenticate(hook.secret)
    await queue.accept(credential, call("a"), seal)
    with pytest.raises(QueueFull):
        await queue.accept(credential, call("b"), seal)
    clock.advance(DELIVERY_TTL)
    await one_scheduled_round(sessions, clock)
    assert await statuses(sessions) == ["expired"]
    await queue.accept(credential, call("b"), seal)


async def test_a_replaced_pairing_closes_its_open_calls(sessions):
    clock = FakeClock()
    queue = queue_over(sessions, clock)
    device = await paired_device(sessions)
    hook = await queue.register(device.actor, registration())
    await queue.accept(await queue.authenticate(hook.secret), call("a"), seal)
    await repair_device(sessions, device)
    await one_scheduled_round(sessions, clock)
    assert await statuses(sessions) == ["cancelled"]


async def test_the_schedule_sweeps_at_once_then_every_interval():
    rounds = []
    delays, sleep = sleeps_then_stop(3)

    async def sweep():
        rounds.append(len(delays))

    with pytest.raises(Stop):
        await run_sweeps(sweep, SweepSchedule(every=60), sleep)
    assert rounds == [0, 1, 2]
    assert delays == [60, 60, 60]


async def test_a_failed_sweep_is_retried_with_backoff_and_the_schedule_survives():
    outcomes = iter([OSError, OSError, OSError, None, OSError])
    delays, sleep = sleeps_then_stop(5)

    async def sweep():
        failure = next(outcomes)
        if failure:
            raise failure("database away")

    with pytest.raises(Stop):
        await run_sweeps(
            sweep, SweepSchedule(every=60, retry_base=5, retry_cap=15), sleep
        )
    assert delays == [5, 10, 15, 60, 5]


async def test_only_one_replica_sweeps_at_a_time():
    raw_url = os.environ.get("WEBHOOK_QUEUE_TEST_POSTGRES_URL")
    if not raw_url:
        pytest.skip("requires explicitly configured disposable local PostgreSQL")
    async with disposable_postgres_database(
        raw_url, role="webhook_queue_test"
    ) as engine:
        await create_skrift_tables(engine)
        sessions = session_maker_for(engine)
        clock = FakeClock()
        queue = queue_over(sessions, clock)
        device = await paired_device(sessions)
        hook = await queue.register(device.actor, registration())
        await queue.accept(await queue.authenticate(hook.secret), call("a"), seal)
        clock.advance(DELIVERY_TTL + timedelta(seconds=1))
        async with engine.connect() as other_replica:
            assert await other_replica.scalar(
                text("SELECT pg_try_advisory_lock(:key)"), {"key": SWEEP_LOCK}
            )
            assert await sweep_once(sessions, clock()) is None
            assert await statuses(sessions) == ["pending"]
            await other_replica.execute(
                text("SELECT pg_advisory_unlock(:key)"), {"key": SWEEP_LOCK}
            )
        result = await sweep_once(sessions, clock())
        assert result.expired == 1
        assert await statuses(sessions) == ["expired"]
        # The lock was released: the next round sweeps too.
        assert await sweep_once(sessions, clock()) is not None
