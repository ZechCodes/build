"""Display units and UTC trends for the read-only usage pages."""

from calendar import monthrange
from collections import Counter
from datetime import date, datetime, timedelta
from decimal import Decimal, ROUND_HALF_UP

from sqlalchemy import extract, func, select

from buildapp.turn_analytics import STEP
from buildapp.turn_models import PROVIDER, TurnBucket
from buildapp.turn_usage import STALE_AFTER, month_filter, utc_bucket

STEPS_PER_DAY = timedelta(days=1) // STEP
GB = 1_000_000_000
SHARED_GB = 1_000
# https://developers.cloudflare.com/realtime/turn/faq/
USD_PER_GB = Decimal("0.05")


def volume(amount):
    if amount is None:
        return "—"
    for multiple, unit in ((GB, "GB"), (1_000_000, "MB"), (1_000, "kB")):
        if abs(amount) >= multiple:
            return f"{amount / multiple:,.2f}".rstrip("0").rstrip(".") + " " + unit
    return f"{amount} B"


def overage(amount):
    if amount is None:
        return "—"
    extra = max(0, amount - SHARED_GB * GB)
    cost = (extra * USD_PER_GB / GB).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
    return f"${cost:,.2f}"


def share(amount, limit):
    if amount is None or not limit:
        return "—"
    percent = amount * 100 / limit
    if 0 < percent < 1:
        return "<1%"
    if 99 < percent < 100:
        return ">99%"
    return f"{percent:,.0f}%"


def warning(amount, limit):
    if amount is None or limit is None:
        return ""
    if amount > limit:
        return "Over limit"
    if amount == limit:
        return "At limit" if limit else "No allowance"
    return "Near limit" if amount * 100 >= limit * 80 else ""


def timestamp(value):
    if isinstance(value, str):
        value = datetime.fromisoformat(value)
    return value.strftime("%d %b %Y, %H:%M") if value else "Never"


async def collection(db, environment, now):
    # A recent backfill can update old records without covering recent traffic.
    # Look across month boundaries for the newest completed five-minute interval.
    latest = (await db.execute(
        select(TurnBucket.bucket, TurnBucket.polled_at)
        .where(TurnBucket.environment == environment, TurnBucket.tag == PROVIDER)
        .order_by(TurnBucket.bucket.desc(), TurnBucket.polled_at.desc()).limit(1)
    )).first()
    if latest is None:
        return {"updated": None, "late": False, "expected": 0}
    through = latest.bucket + STEP
    start = now.replace(day=1, hour=0, minute=0, second=0, microsecond=0)
    return {"updated": latest.polled_at, "through": through, "expected": (through - start) // STEP,
            "late": now - min(through, latest.polled_at) > STALE_AFTER}


def month_steps(period):
    return monthrange(period.year, period.month)[1] * STEPS_PER_DAY


def incomplete(item, now):
    period = date.fromisoformat(item["month"] + "-01")
    return item["status"] == "stale" or (
        period < now.date().replace(day=1) and item["covered_buckets"] < month_steps(period)
    )


def series(periods, values, counts, current, *, monthly):
    # The current period is still open. The page banner reports any gaps in it.
    points = []
    for period in periods:
        expected = month_steps(period) if monthly else STEPS_PER_DAY
        partial = period < current and 0 < counts[period] < expected
        label = period.strftime("%b %Y" if monthly else "%d %b")
        points.append((label, values.get(period), partial))
    return {"points": points, "peak": max(values.values(), default=None),
            "partial": any(partial for _, _, partial in points)}


async def trends(db, environment, start, end, now):
    """One bounded query over Cloudflare totals. Preserve gaps as missing data."""
    months = [start.date()]
    for _ in range(11):
        months.append((months[-1] - timedelta(days=1)).replace(day=1))
    since = start.replace(year=months[-1].year, month=months[-1].month)
    stamp = utc_bucket(db)
    parts = [extract(part, stamp) for part in ("year", "month", "day")]
    rows = await db.execute(
        select(*parts, func.sum(TurnBucket.egress_bytes), func.count(TurnBucket.bucket.distinct()))
        .where(month_filter(environment, since, end), TurnBucket.tag == PROVIDER)
        .group_by(*parts)
    )
    daily, monthly = {}, Counter()
    day_counts, month_counts = Counter(), Counter()
    for year, month, day, value, count in rows:
        period = date(int(year), int(month), int(day))
        first = period.replace(day=1)
        monthly[first] += int(value)
        month_counts[first] += count
        if first == start.date():
            daily[period] = int(value)
            day_counts[period] = count
    days = (start.date().replace(day=d) for d in range(1, now.day + 1))
    return (
        series(days, daily, day_counts, now.date(), monthly=False),
        series(reversed(months), monthly, month_counts, start.date(), monthly=True),
    )
