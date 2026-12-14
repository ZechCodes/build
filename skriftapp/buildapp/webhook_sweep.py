"""The hosted webhook sweep on a schedule: at startup, then every minute.

It runs whether or not any device is connected, so expired calls release their
hook's capacity and calls of replaced pairings close while their bridge is offline.
Replicas share one advisory lock on PostgreSQL: whichever replica takes it sweeps and
the others skip that round. A failed sweep is retried after a doubling backoff.
"""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from datetime import datetime

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from buildapp.webhook_queue import SweepResult, sweep_deliveries

__all__ = ["SWEEP_LOCK", "SweepSchedule", "run_sweeps", "sweep_once"]

logger = logging.getLogger(__name__)

# pg advisory lock key for the webhook sweep ("bwhsweep" as a big-endian int64).
SWEEP_LOCK = int.from_bytes(b"bwhsweep", "big", signed=True)


@dataclass(frozen=True)
class SweepSchedule:
    every: float = 60.0
    retry_base: float = 5.0
    retry_cap: float = 60.0

    def after(self, failures: int) -> float:
        if failures == 0:
            return self.every
        return min(self.retry_base * 2 ** (failures - 1), self.retry_cap)


async def sweep_once(
    sessions: async_sessionmaker[AsyncSession], now: datetime
) -> SweepResult | None:
    """Sweep on one connection, holding the PostgreSQL lock through commit."""
    async with sessions.begin() as db:
        if db.get_bind().dialect.name == "postgresql" and not await db.scalar(
            text("SELECT pg_try_advisory_xact_lock(:key)"), {"key": SWEEP_LOCK}
        ):
            return None
        return await sweep_deliveries(db, now)


async def run_sweeps(
    sweep: Callable[[], Awaitable[object]],
    schedule: SweepSchedule = SweepSchedule(),
    sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
) -> None:
    """Sweep now and on schedule until cancelled; never stops on a failed round."""
    failures = 0
    while True:
        try:
            await sweep()
            failures = 0
        except Exception as error:  # a database outage must not end the schedule
            failures += 1
            logger.warning(
                "webhook sweep failed (%d in a row): %s", failures, type(error).__name__
            )
        await sleep(schedule.after(failures))
