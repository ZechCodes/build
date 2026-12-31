"""UTC account history and dev operator report from the same stored estimates."""

import argparse
import asyncio
import json
import re
import sys
from datetime import UTC, datetime, timedelta
from statistics import median
from uuid import UUID

from sqlalchemy import and_, case, extract, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from buildapp.account_policy import policy_session
from buildapp.clock import utc_now
from buildapp.dev_bootstrap import dev_database_url
from buildapp.turn_models import PROVIDER, UNTAGGED, TurnBucket as Bucket, TurnTag

STALE_AFTER = timedelta(minutes=15)


def month_bounds(month: str | None, now: datetime) -> tuple[datetime, datetime]:
    if month is None:
        month = now.astimezone(UTC).strftime("%Y-%m")
    if not re.fullmatch(r"[0-9]{4}-[0-9]{2}", month):
        raise ValueError("expected YYYY-MM")
    start = datetime.strptime(month, "%Y-%m").replace(tzinfo=UTC)
    end = start.replace(year=start.year + 1, month=1) if start.month == 12 else start.replace(month=start.month + 1)
    return start, end


def status(last_poll, now, end):
    if last_poll is None:
        return "unavailable"
    return "stale" if min(now, end) - last_poll > STALE_AFTER else "available"


def utc_bucket(db):
    # UTC grouping even when the PostgreSQL session timezone is local.
    stamp = Bucket.bucket
    if db.get_bind().dialect.name == "postgresql":
        stamp = func.timezone("UTC", stamp)
    return stamp


async def account_history(db: AsyncSession, user_id: UUID, environment: str, now: datetime):
    tag = await db.scalar(select(TurnTag.tag).where(
        TurnTag.environment == environment, TurnTag.user_id == user_id,
    ))
    stamp = utc_bucket(db)
    year, month = extract("year", stamp), extract("month", stamp)
    rows = await db.execute(
        select(year, month, func.sum(case((Bucket.tag == tag, Bucket.egress_bytes), else_=0)),
               func.max(Bucket.polled_at), func.min(Bucket.bucket), func.count(Bucket.bucket.distinct()))
        .where(Bucket.environment == environment, Bucket.tag.in_([PROVIDER, tag]))
        .group_by(year, month).order_by(year.desc(), month.desc())
    )
    history = []
    for y, m, amount, updated, first, covered in rows:
        label = f"{int(y):04}-{int(m):02}"
        _, end = month_bounds(label, now)
        history.append(dict(month=label, egress_bytes=int(amount), updated_at=updated.isoformat(),
                            status=status(updated, now, end), coverage_start=first.isoformat(),
                            covered_buckets=covered))
    return history


def month_filter(environment, start, end):
    return and_(Bucket.environment == environment, Bucket.bucket >= start, Bucket.bucket < end)


TAG_JOIN = and_(Bucket.environment == TurnTag.environment, Bucket.tag == TurnTag.tag)


def by_account(environment, start, end):
    return (
        select(TurnTag.user_id, func.sum(Bucket.egress_bytes).label("egress_bytes"))
        .select_from(Bucket).join(TurnTag, TAG_JOIN)
        .where(month_filter(environment, start, end)).group_by(TurnTag.user_id)
    )


async def totals(db, environment, start, end, now):
    # The provider's separately sampled key totals may disagree with the sum
    # of individual tags. Expose the signed difference, never apportion it.
    def amount(condition):
        return func.sum(case((condition, Bucket.egress_bytes), else_=0))

    provider, untagged, tagged, attributed, first, updated, covered, delay = (await db.execute(
        select(amount(Bucket.tag == PROVIDER), amount(Bucket.tag == UNTAGGED),
               amount(Bucket.tag.not_in([PROVIDER, UNTAGGED])), amount(TurnTag.user_id.is_not(None)),
               func.min(Bucket.bucket), func.max(Bucket.polled_at), func.count(Bucket.bucket.distinct()),
               func.max(Bucket.delay_seconds))
        .select_from(Bucket).outerjoin(TurnTag, TAG_JOIN).where(month_filter(environment, start, end))
    )).one()
    return dict(
        month=start.date().isoformat()[:7], estimated=True, status=status(updated, now, end),
        coverage_start=first.isoformat() if first else None, covered_buckets=covered,
        last_poll_at=updated.isoformat() if updated else None, max_reporting_delay_seconds=delay,
        provider_bytes=int(provider) if covered else None,
        attributed_bytes=int(attributed) if covered else None,
        untagged_bytes=int(untagged) if covered else None,
        unknown_bytes=int(tagged - attributed) if covered else None,
        reconciliation_delta_bytes=int(provider - untagged - tagged) if covered else None,
    )


async def report(db, month, now):
    start, end = month_bounds(month, now)
    summary = await totals(db, "dev", start, end, now)
    usage = by_account("dev", start, end).subquery()
    rows = await db.execute(select(usage).order_by(usage.c.egress_bytes.desc(), usage.c.user_id))
    accounts = [dict(account_id=str(user), egress_bytes=int(size)) for user, size in rows]
    amounts = [row["egress_bytes"] for row in accounts if row["egress_bytes"]]
    return dict(summary, accounts=accounts, median_egress_bytes=median(amounts) if amounts else None,
                max_egress_bytes=max(amounts, default=None))


async def dev_report(month):
    async with policy_session(dev_database_url(), "dev") as db:
        return await report(db, month, utc_now())


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("command", choices=["report"])
    parser.add_argument("--month")
    args = parser.parse_args(argv)
    try:
        print(json.dumps(asyncio.run(dev_report(args.month))))
    except Exception:
        print("TURN usage report unavailable", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
