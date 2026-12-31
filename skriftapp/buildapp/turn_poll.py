"""Observation only. Re-read recent complete UTC buckets to capture late estimates."""

import asyncio
import logging
import os
from dataclasses import dataclass, field
from datetime import datetime, timedelta

import requests
from skrift.hooks import APP_SHUTDOWN, APP_STARTUP, action
from sqlalchemy import delete, insert, select, text

from buildapp.build_channel import provide_build_channel
from buildapp.clock import utc_now
from buildapp.ice_servers import CF_TURN_KEY_ID_ENV
from buildapp.turn_models import PROVIDER, UNKNOWN, UNTAGGED, TurnBucket, TurnTag
from buildapp.webhook_queue_provider import app_session_maker

logger = logging.getLogger(__name__)
LOCK = int.from_bytes(b"turnpoll", "big")
STEP = timedelta(minutes=5)
WINDOW = timedelta(hours=1)
LIMIT = 10000
QUERY = """
query Turn($account: string!, $key: string!, $start: Time!, $end: Time!) {
  viewer {
    accounts(filter: {accountTag: $account}) {
      detail: callsTurnUsageAdaptiveGroups(
        filter: {keyId: $key, datetime_geq: $start, datetime_lt: $end}, limit: 10000
      ) {
        dimensions { keyId datetimeFiveMinutes customIdentifier }
        sum { egressBytes }
      }
      totals: callsTurnUsageAdaptiveGroups(
        filter: {keyId: $key, datetime_geq: $start, datetime_lt: $end}, limit: 10000
      ) {
        dimensions { keyId datetimeFiveMinutes }
        sum { egressBytes }
      }
    }
  }
}
"""


@dataclass(frozen=True)
class Config:
    environment: str
    account: str
    key: str
    token: str = field(repr=False)


def _read(config, start, end, send):
    variables = dict(account=config.account, key=config.key,
                     start=start.isoformat(), end=end.isoformat())
    response = send(
        "https://api.cloudflare.com/client/v4/graphql",
        headers={"Authorization": f"Bearer {config.token}"},
        json={"query": QUERY, "variables": variables}, timeout=10, allow_redirects=False,
    )
    if response.status_code != 200:
        raise ValueError("analytics HTTP error")
    data = response.json()
    if data.get("errors"):
        raise ValueError("incomplete analytics")
    try:
        account, = data["data"]["viewer"]["accounts"]
        detail = _groups(account["detail"], config.key, start, end, True)
        totals = _groups(account["totals"], config.key, start, end, False)
    except (KeyError, TypeError, AttributeError) as exc:
        raise ValueError("invalid analytics result") from exc
    if {t for t, _ in detail} - {t for t, _ in totals}:
        raise ValueError("missing key totals")
    return detail, totals


def _groups(rows, key, start, end, detail):
    # Cloudflare's adaptive sums are already estimates. Never scale by a sample rate.
    if not isinstance(rows, list) or len(rows) >= LIMIT:
        raise ValueError("missing or potentially truncated groups")
    groups = {}
    for row in rows:
        dims = row["dimensions"]
        t = datetime.fromisoformat(dims["datetimeFiveMinutes"])
        if dims["keyId"] != key or not start <= t < end or (t - start) % STEP:
            raise ValueError("group outside requested key or window")
        tag = dims["customIdentifier"] if detail else PROVIDER
        if tag is None:
            tag = UNTAGGED
        size = row["sum"]["egressBytes"]
        if not isinstance(tag, str) or type(size) is not int or not 0 <= size < 2**63:
            raise ValueError("invalid group")
        if groups.setdefault((t, tag), size) != size:
            raise ValueError("conflicting duplicate")
    return groups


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


async def collect(sessions, config: Config, now: datetime, send=requests.post):
    end = now.replace(minute=now.minute // 5 * 5, second=0, microsecond=0)
    start = end - WINDOW
    detail, totals = await asyncio.to_thread(_read, config, start, end, send)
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
            if amount and (old is None or amount != old.egress_bytes):
                delay = int((now - bucket - STEP).total_seconds())
            values.append(dict(environment=config.environment, bucket=bucket, key_id=config.key,
                               tag=tag, egress_bytes=amount, polled_at=now, delay_seconds=delay))
        await db.execute(delete(TurnBucket).where(*scope).execution_options(synchronize_session=False))
        await db.execute(insert(TurnBucket), values)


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
