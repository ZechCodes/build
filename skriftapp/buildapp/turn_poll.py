"""Observation only. Re-read recent complete UTC buckets to capture late estimates."""

import asyncio
import logging
import os
from datetime import datetime, timedelta

import requests
from skrift.hooks import APP_SHUTDOWN, APP_STARTUP, action
from sqlalchemy import delete, insert, select, text

from buildapp.build_channel import provide_build_channel
from buildapp.clock import utc_now
from buildapp.ice_servers import CF_TURN_KEY_ID_ENV
from buildapp.turn_analytics import Config, FullPage, Limits, STEP, LIMIT, read_limits, read_window
from buildapp.turn_models import PROVIDER, UNKNOWN, UNTAGGED, TurnBucket, TurnTag
from buildapp.webhook_queue_provider import app_session_maker

logger = logging.getLogger(__name__)
LOCK = int.from_bytes(b"turnpoll", "big")
WINDOW = timedelta(hours=1)
BACKFILL_SPAN = timedelta(hours=6)
MAX_WINDOWS = 12  # includes retries of potentially truncated pages


async def _series(db, config, start, end, detail, totals):
    # Never store arbitrary provider labels. Keep unknown and absent tags separate.
    known = set(await db.scalars(select(TurnTag.tag).where(
        TurnTag.environment == config.environment, TurnTag.tag.in_({tag for _, tag in detail}),
    )))
    series = dict(totals)
    bucket = start
    while bucket < end:
        # A successful empty bucket is coverage. A failed poll records nothing.
        series.setdefault((bucket, PROVIDER), 0)
        bucket += STEP
    for (bucket, tag), amount in detail.items():
        identity = tag if tag in known or tag == UNTAGGED else UNKNOWN
        index = (bucket, identity)
        series[index] = series.get(index, 0) + amount
    return series


async def _store(sessions, config, now, start, end, detail, totals):
    # Hold a database connection only while applying the complete result.
    async with sessions.begin() as db:
        if db.get_bind().dialect.name == "postgresql":
            await db.execute(text("SELECT pg_advisory_xact_lock(:key)"), {"key": LOCK})
        scope = (
            TurnBucket.environment == config.environment, TurnBucket.key_id == config.key,
            TurnBucket.bucket >= start, TurnBucket.bucket < end,
        )
        previous = {(r.bucket, r.tag): r for r in await db.scalars(select(TurnBucket).where(*scope))}
        if any(r.polled_at >= now for r in previous.values()):
            return
        series = await _series(db, config, start, end, detail, totals)
        values = []
        for (bucket, tag), amount in series.items():
            old = previous.get((bucket, tag))
            delay = old.delay_seconds if old else None
            if amount and now - bucket - STEP < WINDOW and (old is None or amount != old.egress_bytes):
                delay = int((now - bucket - STEP).total_seconds())
            values.append(dict(environment=config.environment, bucket=bucket, key_id=config.key,
                               tag=tag, egress_bytes=amount, polled_at=now, delay_seconds=delay))
        await db.execute(delete(TurnBucket).where(*scope).execution_options(synchronize_session=False))
        await db.execute(insert(TurnBucket), values)


def _earliest(now, end, retention):
    month = end.replace(day=1, hour=0, minute=0)
    if end.day <= 3:
        month = (month - timedelta(days=1)).replace(day=1)
    # Round inward and leave a little time for the request to reach the provider.
    steps = (retention - (now - end) - timedelta(seconds=1)) // STEP
    return max(month, end - steps * STEP)


async def _missing(sessions, config, earliest, end):
    # Only the independent provider series marks a complete bucket. Empty
    # intervals count, so a quiet month makes progress and survives restarts.
    async with sessions() as db:
        covered = set(await db.scalars(select(TurnBucket.bucket).where(
            TurnBucket.environment == config.environment, TurnBucket.key_id == config.key,
            TurnBucket.bucket >= earliest, TurnBucket.bucket < end, TurnBucket.tag == PROVIDER,
        )))
    while end > earliest:
        if end - STEP in covered:
            end -= STEP
            continue
        start = end - STEP
        while start > earliest and start - STEP not in covered:
            start -= STEP
        yield start, end
        end = start


async def _windows(sessions, config, now, limits):
    end = now.replace(minute=now.minute // 5 * 5, second=0, microsecond=0)
    earliest = _earliest(now, end, limits.retention)
    if earliest >= end or limits.duration < STEP:
        raise ValueError("no complete bucket within provider limits")
    # Always refresh recent traffic first. Then resume with the newest hole.
    start = max(earliest, end - WINDOW)
    yield start, end
    async for gap in _missing(sessions, config, earliest, start):
        yield gap


async def collect(sessions, config: Config, now: datetime, send=requests.post):
    try:
        limits = await asyncio.to_thread(read_limits, config, send)
    except (requests.RequestException, ValueError, TypeError, KeyError, AttributeError):
        # Failure to discover older boundaries must not stop the live poll.
        logger.warning("TURN analytics limits unavailable, deferring backfill")
        limits = Limits(WINDOW + STEP, WINDOW, LIMIT)
    span = min(limits.duration, BACKFILL_SPAN) // STEP
    remaining = MAX_WINDOWS
    async for earliest, end in _windows(sessions, config, now, limits):
        while end > earliest:
            if not remaining:
                return
            remaining -= 1
            start = max(earliest, end - span * STEP)
            try:
                groups = await asyncio.to_thread(read_window, config, send, start, end, limits.page_size)
            except FullPage:
                if end - start == STEP:
                    raise
                span = (end - start) // STEP // 2
                continue
            await _store(sessions, config, now, start, end, *groups)
            end = start


async def _run(sessions, config):
    while True:
        try:
            await collect(sessions, config, utc_now())
        except Exception:
            # Both exception text and provider payloads can contain secrets.
            logger.warning("TURN analytics poll failed, keeping previous estimates")
        await asyncio.sleep(STEP.total_seconds())


@action(APP_STARTUP)
async def start_polling(app):
    token = os.environ.get("CF_TURN_ANALYTICS_TOKEN", "").strip()
    account = os.environ.get("CF_TURN_ACCOUNT_ID")
    key = os.environ.get(CF_TURN_KEY_ID_ENV)
    if not (token and account and key):
        return
    from buildapp.rtc_controller import ICE_SERVERS_ROUTE_PATH

    if any(route.path == ICE_SERVERS_ROUTE_PATH for route in app.routes):
        config = Config(provide_build_channel(), account, key, token)
        app.state.turn_poll = asyncio.create_task(_run(app_session_maker(app), config), name="turn-poll")


@action(APP_SHUTDOWN)
async def stop_polling(app):
    if task := getattr(app.state, "turn_poll", None):
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        app.state.turn_poll = None
