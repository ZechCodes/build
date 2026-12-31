"""Best-effort opaque TURN attribution, after the RTC eligibility check."""

import asyncio
from contextlib import suppress
from secrets import token_hex
from uuid import UUID

from sqlalchemy import insert, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from buildapp.build_channel import provide_build_channel
from buildapp.turn_models import TurnTag

TAG_TIMEOUT_SECONDS = 0.5


async def _insert_tag(db, statement):
    if db.get_bind().dialect.name != "sqlite":
        await db.execute(statement)
        return

    # Local aiosqlite waits out a native busy handler even on cancellation.
    # Limit the insert's lock wait, restoring the pooled connection's setting.
    connection = await db.connection()
    previous = (await connection.exec_driver_sql("PRAGMA busy_timeout")).scalar_one()
    try:
        await connection.exec_driver_sql("PRAGMA busy_timeout=200")
        await db.execute(statement)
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

    tag = token_hex(16)
    try:
        await _insert_tag(db, insert(TurnTag).values(environment=environment, user_id=user_id, tag=tag))
    except IntegrityError:
        # Another worker may have won the first mint. Never send the losing tag.
        await db.rollback()
        return await db.scalar(lookup)
    return tag


async def for_mint(db: AsyncSession, user_id: UUID) -> str | None:
    """Use the route's read-only eligibility session without borrowing another slot."""
    try:
        async with asyncio.timeout(TAG_TIMEOUT_SECONDS):
            tag = await _account_tag(db, user_id)
            # Persist before handing the tag to Cloudflare and release the
            # pooled slot before a potentially slow network request.
            await db.commit()
            return tag
    except Exception:
        # A missing migration, blocked write or unavailable mapping must not
        # change whether this request can obtain TURN credentials.
        with suppress(Exception):
            await db.rollback()
        return None
