"""Best-effort opaque TURN attribution, after the RTC eligibility check."""

import asyncio
import logging
from dataclasses import dataclass, field
from secrets import token_hex
from uuid import UUID

from sqlalchemy import select
from sqlalchemy.dialects import postgresql, sqlite
from sqlalchemy.ext.asyncio import AsyncSession

from buildapp.build_channel import provide_build_channel
from buildapp.turn_limits import Decision
from buildapp.turn_models import TurnTag

logger = logging.getLogger(__name__)
# Includes the shared commit. Allow a cold write, leaving time for provider
# requests (2s tagged + 10s fallback) within the 15s client deadline.
TAG_TIMEOUT_SECONDS = 1.5


@dataclass
class Mint:
    tag: str | None = field(default=None, repr=False)
    decision: Decision = Decision()
    notice: dict | None = None
    renewable: bool = False
    session_id: UUID | None = field(default=None, repr=False)


async def _insert_tag(db, statement):
    if db.get_bind().dialect.name != "sqlite":
        return await db.scalar(statement)

    # Local aiosqlite waits out a native busy handler even on cancellation.
    # Limit the insert's lock wait, restoring the pooled connection's setting.
    connection = await db.connection()
    previous = (await connection.exec_driver_sql("PRAGMA busy_timeout")).scalar_one()
    try:
        await connection.exec_driver_sql("PRAGMA busy_timeout=200")
        return await db.scalar(statement)
    finally:
        await connection.exec_driver_sql(f"PRAGMA busy_timeout={int(previous)}")


async def _account_tag(db: AsyncSession, user_id: UUID) -> str | None:
    environment = provide_build_channel()
    lookup = select(TurnTag.tag).where(
        TurnTag.environment == environment, TurnTag.user_id == user_id,
    )
    existing = await db.scalar(lookup)
    if existing is not None:
        return existing

    # A concurrent first insert must never roll back the login reservation.
    dialect = sqlite if db.get_bind().dialect.name == "sqlite" else postgresql
    statement = dialect.insert(TurnTag).values(
        environment=environment, user_id=user_id, tag=token_hex(16),
    ).on_conflict_do_nothing(index_elements=["environment", "user_id"]).returning(TurnTag.tag)
    return await _insert_tag(db, statement) or await db.scalar(lookup)


async def for_mint(db: AsyncSession, user_id: UUID) -> str | None:
    """Commit the mapping and login together, or discard both before retry."""
    try:
        async with asyncio.timeout(TAG_TIMEOUT_SECONDS):
            tag = await _account_tag(db, user_id)
            if not tag:
                raise ValueError("missing mapping")
            await db.commit()
            return tag
    except Exception as exc:
        reason = "timeout" if isinstance(exc, TimeoutError) else "storage unavailable"
        logger.warning("TURN tag skipped (%s)", reason)
        await db.rollback()
        return None
