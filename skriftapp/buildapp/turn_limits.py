"""Opt-in issuer policy. The caller serializes issuance with account revocation."""

import logging
import os
from dataclasses import dataclass
from datetime import datetime, timedelta
from functools import lru_cache

from skrift.db.models.user import User
from sqlalchemy import case, func, literal, select

from buildapp.alpha_membership import redeemed_invites_for
from buildapp.build_channel import provide_build_channel
from buildapp.ice_servers import CF_TURN_KEY_ID_ENV
from buildapp.models import AccountPolicy
from buildapp.plans import plan_for
from buildapp.turn_analytics import STEP
from buildapp.turn_models import PROVIDER, TurnBucket as Bucket, TurnLogin, TurnTag
from buildapp.turn_usage import STALE_AFTER, by_account, month_bounds, month_filter

logger = logging.getLogger(__name__)
MINT_WINDOW = timedelta(minutes=1)
MINTS_PER_WINDOW = 30


def budget():
    value = os.getenv("TURN_GLOBAL_LIMIT_BYTES", "")
    if not value:
        return None
    if not value.isdecimal() or len(value) > 19:
        logger.error("Invalid TURN_GLOBAL_LIMIT_BYTES, pausing TURN")
        return 0
    return int(value)


def enabled():
    return (os.getenv("TURN_PREVIEW_LIMITS") == "1" or os.getenv("TURN_GLOBAL_STOP") == "1"
            or budget() is not None)


@dataclass(frozen=True)
class Decision:
    reason: str | None = None
    require_tag: bool = False
    pause_at: datetime | None = None
    near_limit: bool = False

    @property
    def cutoff(self):
        return self.reason in ("limit", "global", "stopped")

    @property
    def denied(self):
        return self.cutoff or self.reason in ("rate", "unavailable")

    def notice(self, now):
        if not self.reason:
            return None
        _, end = month_bounds(None, now)
        retry = {"rate": MINT_WINDOW, "unavailable": STEP, "stopped": STEP,
                 "retry": timedelta(seconds=30)}.get(self.reason)
        notice = dict(decision=self.reason, reset_at=None if retry else end.isoformat(),
                      retry_at=(now + retry).isoformat() if retry else None)
        if self.pause_at:
            notice.update(pause_at=self.pause_at.isoformat(), near_limit=self.near_limit)
        return notice


async def _allowance(db, user_id, now, issuing):
    """Read the invite, override and mint count in one round trip under the user lock."""
    if os.getenv("TURN_PREVIEW_LIMITS") != "1":
        return None, 0
    recent = select(func.count()).select_from(TurnLogin).where(
        TurnLogin.environment == provide_build_channel(), TurnLogin.user_id == user_id,
        TurnLogin.issued_at > now - MINT_WINDOW,
    ).scalar_subquery() if issuing else literal(0)
    row = (await db.execute(
        select(AccountPolicy, recent).select_from(User).outerjoin(AccountPolicy, AccountPolicy.id == User.id)
        .where(User.id == user_id, redeemed_invites_for(user_id).exists())
        .execution_options(populate_existing=True)
    )).one_or_none()
    if row is None:
        return None, 0
    policy, count = row
    plan = plan_for(policy)
    return (plan.turn_limit_bytes, count) if plan.invite_preview else (None, 0)


@dataclass(frozen=True)
class Measurement:
    used: int
    spend: int
    complete: bool
    through: datetime
    historical_gap: bool


async def measure(db, user_id, now):
    """Across rotated keys, count each completed provider interval only once."""
    start, _ = month_bounds(None, now)
    expected = (now - start) // STEP
    end = start + expected * STEP
    env = provide_build_channel()
    tag = select(TurnTag.tag).where(TurnTag.environment == env, TurnTag.user_id == user_id).scalar_subquery()
    provider = Bucket.tag == PROVIDER
    key = os.getenv(CF_TURN_KEY_ID_ENV)
    live = provider & (Bucket.key_id == key) if key else provider

    def amount(condition):
        return func.coalesce(func.sum(case((condition, Bucket.egress_bytes), else_=0)), 0)

    def newest(column):
        # Until the first successful poll after rotation, retain the last
        # coverage in this environment. Never borrow from another channel.
        return func.coalesce(func.max(case((live, column))), func.max(case((provider, column))))

    used, total, detail, covered, latest, polled = (await db.execute(select(
        amount(Bucket.tag == tag), amount(provider), amount(~provider),
        func.count(case((provider, Bucket.bucket)).distinct()),
        newest(Bucket.bucket), newest(Bucket.polled_at),
    ).where(month_filter(env, start, end)))).one()
    # A recent backfill is not a live poll. Bound freshness by the end of
    # the latest covered interval, even if it was only just backfilled.
    through = min(latest + STEP, polled) if latest else start
    return Measurement(int(used), int(max(total, detail)), covered == expected, through,
                       covered < (through - start) // STEP)


def _gap_decision(reading, allowance, now):
    near = allowance is not None and reading.used * 5 >= allowance * 4
    if now - reading.through <= STALE_AFTER:
        reason = "incomplete" if reading.historical_gap else None
        return Decision("warning" if near else reason, allowance is not None)
    pause = reading.through + timedelta(hours=1 if near else 24)
    if now >= pause:
        return Decision("unavailable")
    return Decision("grace", allowance is not None, pause, near)


def _decision(reading, allowance, ceiling, now):
    # A partial sum already over the allowance is sufficient for cutoff.
    # Both the mint path and the active-login sweep use this decision.
    if allowance is not None and reading.used >= allowance:
        return Decision("limit")
    if ceiling is not None and reading.spend >= ceiling:
        return Decision("global")
    if not reading.complete or now - reading.through > STALE_AFTER:
        return _gap_decision(reading, allowance, now)
    if allowance is None:
        return Decision()
    return Decision("warning" if reading.used * 5 >= allowance * 4 else None, True)


async def evaluate(db, user_id, now, *, issuing=False):
    if os.getenv("TURN_GLOBAL_STOP") == "1":
        return Decision("stopped")
    ceiling = budget()
    allowance, recent = await _allowance(db, user_id, now, issuing)
    if allowance is None and ceiling is None:
        return Decision()
    decision = _decision(await measure(db, user_id, now), allowance, ceiling, now)
    if decision.require_tag and recent >= MINTS_PER_WINDOW:
        return Decision("rate")
    return decision


@lru_cache(maxsize=2)
def _spend_alert(month, threshold):
    # Only deduplicate the operator warning. Every stop uses a fresh read.
    logger.warning("TURN global budget at or above %d%% for %s", threshold, month)


async def candidates(db, now):
    """Find potential cutoffs in bulk. This read never authorizes revocation."""
    env = provide_build_channel()
    active = select(TurnLogin.user_id).where(
        TurnLogin.environment == env, TurnLogin.retry_at.is_(None),
        TurnLogin.revoked_at.is_(None), TurnLogin.expires_at > now,
    ).distinct()
    if os.getenv("TURN_GLOBAL_STOP") == "1":
        return list(await db.scalars(active))
    ceiling = budget()
    if ceiling is not None:
        reading = await measure(db, None, now)
        if reading.spend * 5 >= ceiling * 4:
            _spend_alert(now.strftime("%Y-%m"), 100 if reading.spend >= ceiling else 80)
        if reading.spend >= ceiling:
            return list(await db.scalars(active))
    if os.getenv("TURN_PREVIEW_LIMITS") != "1":
        return []
    start, end = month_bounds(None, now)
    amounts = by_account(env, start, end).subquery()
    users = active.subquery()
    rows = await db.execute(select(users.c.user_id, AccountPolicy, amounts.c.egress_bytes)
                            .outerjoin(AccountPolicy, AccountPolicy.id == users.c.user_id)
                            .outerjoin(amounts, amounts.c.user_id == users.c.user_id))
    return [user for user, policy, used in rows if (used or 0) >= plan_for(policy).turn_limit_bytes]
