"""Wakes for webhook sockets: in process always, across replicas on PostgreSQL.

The PostgreSQL cases are opt-in like ``test_webhook_queue_postgres``:
WEBHOOK_QUEUE_TEST_POSTGRES_URL names a loopback-only disposable server whose
database and role are both ``webhook_queue_test``."""

import asyncio
import os
from contextlib import asynccontextmanager
from uuid import uuid4

import pytest
from buildapp.db_test_support import (
    disposable_postgres_database,
    engine_for,
    in_memory_session_maker,
    postgres_proof_engine,
    session_maker_for,
)
from buildapp.webhook_socket_wakeups import (
    WakeRegistry,
    listen_for_deliveries,
    notify_delivery_committed,
)
from sqlalchemy import text
from sqlalchemy.ext.asyncio import create_async_engine

pytestmark = pytest.mark.asyncio


async def test_a_committed_call_wakes_every_socket_of_its_device_only():
    wakes = WakeRegistry()
    device, other = uuid4(), uuid4()
    with (
        wakes.subscribe(device) as first,
        wakes.subscribe(str(device)) as second,
        wakes.subscribe(other) as third,
    ):
        await notify_delivery_committed(
            engine_for(in_memory_session_maker()), device, wakes
        )
        assert first.is_set() and second.is_set() and not third.is_set()


async def test_a_closed_socket_stops_listening():
    wakes = WakeRegistry()
    device = uuid4()
    with wakes.subscribe(device) as event:
        pass
    wakes.wake(device)
    assert not event.is_set()
    assert wakes._events == {}


async def test_a_session_is_accepted_in_place_of_an_engine():
    wakes = WakeRegistry()
    device = uuid4()
    maker = in_memory_session_maker()
    with wakes.subscribe(device) as event:
        async with maker() as db:
            await notify_delivery_committed(db, device, wakes)
    assert event.is_set()


async def test_the_apps_session_maker_is_accepted_as_intake_passes_it():
    wakes = WakeRegistry()
    device = uuid4()
    with wakes.subscribe(device) as event:
        await notify_delivery_committed(in_memory_session_maker(), device, wakes)
    assert event.is_set()


async def test_a_failing_notify_does_not_raise():
    wakes = WakeRegistry()
    device = uuid4()
    # Nothing listens on this port: the NOTIFY is refused, the local wake still happens.
    engine = postgres_proof_engine("postgresql+asyncpg://nobody@127.0.0.1:9/none")
    try:
        with wakes.subscribe(device) as event:
            await notify_delivery_committed(engine, device, wakes)
        assert event.is_set()
    finally:
        await engine.dispose()


async def test_the_listener_is_a_no_op_off_postgres():
    await asyncio.wait_for(
        listen_for_deliveries(engine_for(in_memory_session_maker()), WakeRegistry()), 1
    )


@asynccontextmanager
async def postgres():
    raw_url = os.environ.get("WEBHOOK_QUEUE_TEST_POSTGRES_URL")
    if not raw_url:
        pytest.skip("requires explicitly configured disposable local PostgreSQL")
    async with disposable_postgres_database(
        raw_url, role="webhook_queue_test"
    ) as engine:
        yield engine


async def test_a_call_committed_on_one_replica_wakes_another():
    async with postgres() as engine:
        here, there = WakeRegistry(), WakeRegistry()
        device = uuid4()
        with here.subscribe(device) as event:
            listener = asyncio.create_task(listen_for_deliveries(engine, here))
            try:
                await asyncio.wait_for(
                    event.wait(), 5
                )  # subscribed: wakes everyone once
                event.clear()
                with here.subscribe(uuid4()) as bystander:
                    await notify_delivery_committed(engine, device, there)
                    await asyncio.wait_for(event.wait(), 5)
                    assert not bystander.is_set()
            finally:
                listener.cancel()
                await asyncio.gather(listener, return_exceptions=True)


async def test_the_listener_leaves_the_request_pool_available():
    async with postgres() as database:
        requests = create_async_engine(
            database.url, pool_size=1, max_overflow=0, pool_timeout=0.2
        )
        wakes = WakeRegistry()
        try:
            with wakes.subscribe(uuid4()) as ready:
                listener = asyncio.create_task(listen_for_deliveries(requests, wakes))
                try:
                    await asyncio.wait_for(ready.wait(), 5)
                    async with requests.connect() as connection:
                        assert await connection.scalar(text("SELECT 1")) == 1
                finally:
                    listener.cancel()
                    await asyncio.gather(listener, return_exceptions=True)
        finally:
            await requests.dispose()


async def test_intake_waking_through_the_session_maker_reaches_another_replica():
    async with postgres() as engine:
        here, there = WakeRegistry(), WakeRegistry()
        device = uuid4()
        with here.subscribe(device) as event:
            listener = asyncio.create_task(listen_for_deliveries(engine, here))
            try:
                await asyncio.wait_for(event.wait(), 5)
                event.clear()
                await notify_delivery_committed(
                    session_maker_for(engine), device, there
                )
                await asyncio.wait_for(event.wait(), 5)
            finally:
                listener.cancel()
                await asyncio.gather(listener, return_exceptions=True)
