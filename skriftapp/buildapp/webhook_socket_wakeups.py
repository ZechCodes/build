"""Wake a device's webhook socket when a call is committed for it, on any replica.

Wakes are hints: a socket that misses one still finds the call on its periodic pass.
In process, a committed call sets the event of every socket the device holds open
here. On PostgreSQL the committing replica also sends ``NOTIFY build_webhook_deliveries``
with the device id, and every replica's listener wakes its own sockets for that
device. A listener that reconnects wakes all of its sockets, because it may have
missed notifications while it was away.
"""

from __future__ import annotations

import asyncio
import logging
from collections import defaultdict
from collections.abc import Iterator
from contextlib import asynccontextmanager, contextmanager
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.ext.asyncio import (
    AsyncEngine,
    AsyncSession,
    async_sessionmaker,
    create_async_engine,
)
from sqlalchemy.pool import NullPool

__all__ = [
    "CHANNEL",
    "WakeRegistry",
    "listen_for_deliveries",
    "notify_delivery_committed",
    "registry",
]

logger = logging.getLogger(__name__)

CHANNEL = "build_webhook_deliveries"
RELISTEN_AFTER = 5.0


class WakeRegistry:
    def __init__(self) -> None:
        self._events: dict[str, set[asyncio.Event]] = defaultdict(set)

    @contextmanager
    def subscribe(self, device_id: UUID | str) -> Iterator[asyncio.Event]:
        key, event = str(device_id), asyncio.Event()
        self._events[key].add(event)
        try:
            yield event
        finally:
            self._events[key].discard(event)
            if not self._events[key]:
                del self._events[key]

    def wake(self, device_id: UUID | str) -> None:
        for event in self._events.get(str(device_id), ()):
            event.set()

    def wake_all(self) -> None:
        for events in self._events.values():
            for event in events:
                event.set()


registry = WakeRegistry()


def _engine_of(
    database: async_sessionmaker | AsyncSession | AsyncEngine,
) -> AsyncEngine | None:
    if isinstance(database, async_sessionmaker):
        return database.kw.get("bind")
    if isinstance(database, AsyncSession):
        return database.bind
    return database


async def notify_delivery_committed(
    database: async_sessionmaker | AsyncSession | AsyncEngine,
    device_id: UUID | str,
    wakes: WakeRegistry = registry,
) -> None:
    """Call after a new call for ``device_id`` has committed, with the app's session
    maker (as intake does), a session or an engine. Never raises: a lost wake only
    delays the call until the socket's next periodic pass."""
    wakes.wake(device_id)
    engine = _engine_of(database)
    if engine is None or engine.dialect.name != "postgresql":
        return
    try:
        async with engine.begin() as connection:
            await connection.execute(
                text("SELECT pg_notify(:channel, :device)"),
                {"channel": CHANNEL, "device": str(device_id)},
            )
    except (SQLAlchemyError, OSError) as error:
        logger.warning("webhook wake not sent: %s", type(error).__name__)


@asynccontextmanager
async def _listening(engine: AsyncEngine, wakes: WakeRegistry):
    async with engine.connect() as connection:
        driver = (await connection.get_raw_connection()).driver_connection
        lost = asyncio.Event()

        def delivered(_connection, _pid, _channel, payload: str) -> None:
            wakes.wake(payload)

        def connection_lost(_connection) -> None:
            lost.set()

        driver.add_termination_listener(connection_lost)
        try:
            await driver.add_listener(CHANNEL, delivered)
            yield lost
        finally:
            if not driver.is_closed():
                driver.remove_termination_listener(connection_lost)
                await driver.remove_listener(CHANNEL, delivered)


async def listen_for_deliveries(
    engine: AsyncEngine, wakes: WakeRegistry = registry
) -> None:
    """Run for the life of the app on PostgreSQL; a no-op on other databases, whose
    single process is covered by the in-process wake. LISTEN has its own
    connection so it never occupies a slot in the app's request pool."""
    if engine.dialect.name != "postgresql":
        return
    listener_engine = create_async_engine(engine.url, poolclass=NullPool)
    try:
        while True:
            try:
                async with _listening(listener_engine, wakes) as lost:
                    wakes.wake_all()
                    await lost.wait()
            except (
                Exception
            ) as error:  # driver errors too: the listener must outlive any outage
                logger.warning(
                    "webhook wake listener unavailable: %s", type(error).__name__
                )
            await asyncio.sleep(RELISTEN_AFTER)
    finally:
        await listener_engine.dispose()
