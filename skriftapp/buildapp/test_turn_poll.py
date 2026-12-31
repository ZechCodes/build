"""Exercise Cloudflare and the real SQL store without contacting a provider."""

import asyncio
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace

import pytest
import pytest_asyncio
from sqlalchemy import select

from buildapp import turn_poll as poll
from buildapp.db_test_support import add_account, create_skrift_tables, engine_for, in_memory_session_maker
from buildapp.turn_models import PROVIDER, UNKNOWN, UNTAGGED, TurnBucket, TurnTag

NOW = datetime(2027, 1, 1, 0, 5, tzinfo=UTC)
TAG = "a"*32
TOKEN = "fixture-only-sensitive"


def group(amount, tag=None, minutes=5):
    dims = {"keyId": "dev-key", "datetimeFiveMinutes": (NOW - timedelta(minutes=minutes)).isoformat()}
    if tag is not None:
        dims["customIdentifier"] = tag
    return {"dimensions": dims, "sum": {"egressBytes": amount}}


class Cloudflare:
    def __init__(self):
        self.account = {
            "detail": [group(50, TAG), group(50, TAG), group(4, ""), group(11, "foreign"), group(9, TAG, 10)],
            "totals": [group(66), group(9, minutes=10)],
        }
        self.errors = None

    def __call__(self, url, *, headers, json, timeout, allow_redirects):
        assert url == "https://api.cloudflare.com/client/v4/graphql"
        assert not allow_redirects and timeout <= 15
        assert headers == {"Authorization": f"Bearer {TOKEN}"}
        assert json["variables"]["account"] == "cf-account"
        if "settings" in json["query"]:
            limits = dict(enabled=True, notOlderThan=3900, maxDuration=3600, maxPageSize=10000)
            settings = {"settings": {"callsTurnUsageAdaptiveGroups": limits}}
            return SimpleNamespace(status_code=200, json=lambda: {"data": {"viewer": {"accounts": [settings]}}})
        assert json["variables"]["key"] == "dev-key"
        query = json["query"]
        assert query.count("callsTurnUsageAdaptiveGroups") == 2
        assert "customIdentifier" in query and "egressBytes" in query
        assert "datetime_geq" in query and "datetime_lt:" in query and "username" not in query
        data = {"data": {"viewer": {"accounts": [self.account]}}, "errors": self.errors}
        return SimpleNamespace(status_code=200, json=lambda: data)


@pytest_asyncio.fixture
async def sessions():
    maker = in_memory_session_maker()
    await create_skrift_tables(engine_for(maker))
    async with maker.begin() as db:
        user = await add_account(db, "private@example.test")
    async with maker.begin() as db:
        db.add(TurnTag(user_id=user, tag=TAG, environment="dev"))
    yield maker
    await engine_for(maker).dispose()


async def rows(sessions):
    async with sessions() as db:
        return {(r.bucket, r.tag): (r.egress_bytes, r.delay_seconds) for r in
                await db.scalars(select(TurnBucket).where(TurnBucket.egress_bytes > 0))}


async def collect(sessions, fake, now=NOW):
    config = poll.Config("dev", "cf-account", "dev-key", TOKEN)
    assert TOKEN not in repr(config)
    await poll.collect(sessions, config, now, send=fake)


@pytest.mark.asyncio
async def test_estimates_replace_duplicates_late_corrections_and_omitted_groups(sessions):
    fake = Cloudflare()
    await collect(sessions, fake)
    await collect(sessions, fake)
    midnight = NOW - timedelta(minutes=5)
    before = midnight - timedelta(minutes=5)
    assert await rows(sessions) == {
        (before, TAG): (9, 300), (before, PROVIDER): (9, 300),
        (midnight, TAG): (50, 0), (midnight, PROVIDER): (66, 0),
        (midnight, UNTAGGED): (4, 0), (midnight, UNKNOWN): (11, 0),
    }
    fake.account["detail"] = [group(42, TAG), group(9, TAG, 10)]
    fake.account["totals"] = [group(42), group(9, minutes=10)]
    await collect(sessions, fake, NOW + timedelta(minutes=10))
    await collect(sessions, Cloudflare(), NOW + timedelta(minutes=5))  # slower replica
    assert await rows(sessions) == {
        (before, TAG): (9, 300), (before, PROVIDER): (9, 300),
        (midnight, TAG): (42, 600), (midnight, PROVIDER): (42, 600),
    }


@pytest.mark.asyncio
@pytest.mark.parametrize("bad", ["graphql", "wrong-key", "negative", "duplicate", "limit", "outside", "missing"])
async def test_incomplete_reads_never_replace_previous_data(sessions, bad):
    fake = Cloudflare()
    await collect(sessions, fake)
    previous = await rows(sessions)
    if bad == "graphql":
        fake.errors = [{"message": TOKEN}]
    elif bad == "wrong-key":
        fake.account["totals"][0]["dimensions"]["keyId"] = "other"
    elif bad == "negative":
        fake.account["detail"].append(group(-1, TAG))
    elif bad == "duplicate":
        fake.account["detail"].append(group(51, TAG))
    elif bad == "limit":
        fake.account["detail"] = [group(1, TAG)] * 10000
    elif bad == "outside":
        fake.account["totals"].append(group(1, minutes=0))
    else:
        del fake.account["detail"][0]["dimensions"]["customIdentifier"]
    with pytest.raises(ValueError) as failure:
        await collect(sessions, fake, NOW + timedelta(seconds=1))
    assert TOKEN not in str(failure.value)
    assert await rows(sessions) == previous


@pytest.mark.asyncio
async def test_job_disabled_without_token_and_errors_redacted(monkeypatch, caplog):
    app = SimpleNamespace(state=SimpleNamespace(), routes=[SimpleNamespace(path="/api/rtc/ice-servers")])
    monkeypatch.setenv("CF_TURN_KEY_ID", "dev-key")
    monkeypatch.setenv("CF_TURN_ACCOUNT_ID", "cf-account")
    monkeypatch.delenv("CF_TURN_ANALYTICS_TOKEN", raising=False)
    await poll.start_polling(app)
    assert not getattr(app.state, "turn_poll", None)
    monkeypatch.setenv("CF_TURN_ANALYTICS_TOKEN", TOKEN)
    monkeypatch.setattr(poll, "app_session_maker", lambda app: None)
    invoked = asyncio.Event()

    async def failed(*args):
        invoked.set()
        raise RuntimeError(TOKEN)

    monkeypatch.setattr(poll, "collect", failed)
    await poll.start_polling(app)
    task = app.state.turn_poll
    await asyncio.wait_for(invoked.wait(), timeout=1)
    assert not task.done()
    await poll.stop_polling(app)
    assert task.done() and "TURN" in caplog.text and TOKEN not in caplog.text


class History:
    """One TURN key with usage every five minutes and account-specific query limits."""

    def __init__(self, retention, duration=21600, limit=10000):
        self.settings = dict(enabled=True, notOlderThan=retention, maxDuration=duration, maxPageSize=limit)
        self.requests = []

    def __call__(self, url, *, headers, json, **kwargs):
        assert headers == {"Authorization": f"Bearer {TOKEN}"}
        if "settings" in json["query"]:
            assert json["variables"] == {"account": "cf-account"}
            account = {"settings": {"callsTurnUsageAdaptiveGroups": self.settings}}
        else:
            variables = json["variables"]
            start, end = (datetime.fromisoformat(variables[key]) for key in ("start", "end"))
            self.requests.append((start, end))
            assert 0 < (end-start).total_seconds() <= self.settings["maxDuration"]
            assert variables["limit"] <= self.settings["maxPageSize"]
            account = {"detail": [], "totals": []}
            while start < end and len(account["detail"]) < variables["limit"]:
                minutes = int((NOW-start).total_seconds() / 60)
                account["detail"].append(group(1, TAG, minutes))
                account["totals"].append(group(1, minutes=minutes))
                start += poll.STEP
        payload = {"data": {"viewer": {"accounts": [account]}}}
        return SimpleNamespace(status_code=200, json=lambda: payload)


@pytest.mark.asyncio
async def test_late_start_is_bounded_and_resumes_including_previous_month(sessions):
    fake = History(retention=40 * 86400)
    now = NOW + timedelta(hours=12)
    await collect(sessions, fake, now)
    assert 1 < len(fake.requests) <= 12
    assert fake.requests[0] == (now - poll.WINDOW, now)
    assert min(t for t, _ in fake.requests) < NOW.replace(minute=0)
    earlier = set(fake.requests[1:])
    fake.requests.clear()
    await collect(sessions, fake, now + poll.STEP)
    assert earlier.isdisjoint(fake.requests[1:])
    assert min(t for t, _ in fake.requests) < min(t for t, _ in earlier)
    saved = await rows(sessions)
    assert all(t >= datetime(2026, 12, 1, tzinfo=UTC) for t, tag in saved)
    assert all(delay is None for (t, tag), (_, delay) in saved.items() if t < now - poll.WINDOW)


@pytest.mark.asyncio
async def test_outage_repaired_without_crossing_retention_or_replacing_covered_buckets(sessions):
    fake = History(retention=4 * 3600 + 60, duration=1800)
    await collect(sessions, fake, NOW)
    now = NOW + timedelta(hours=3)
    fake.requests.clear()
    await collect(sessions, fake, now)
    assert all(start >= NOW for start, _ in fake.requests)
    saved = await rows(sessions)
    assert min(t for t, tag in saved) == NOW - timedelta(hours=4)
    assert len(saved) == 2 * 7 * 12
    assert all(amount == 1 for amount, delay in saved.values())


@pytest.mark.asyncio
async def test_late_in_month_backfill_stops_at_month_start_and_splits_full_pages(sessions):
    fake = History(retention=90 * 86400, duration=3600, limit=10)
    now = NOW + timedelta(days=4)
    await collect(sessions, fake, now)
    assert len(fake.requests) <= 12
    assert all(t >= NOW.replace(minute=0) for t, _ in fake.requests)
    saved = await rows(sessions)
    assert (now - poll.STEP, TAG) in saved
    assert len(saved) > 2 * 10  # Full pages must split and advance within the budget.


@pytest.mark.asyncio
async def test_covered_zeroes_survive_restarts_and_only_internal_gaps_are_fetched(sessions):
    from sqlalchemy import delete

    class Quiet(History):
        def __call__(self, url, **kwargs):
            response = super().__call__(url, **kwargs)
            if "settings" not in kwargs["json"]["query"]:
                response.json()["data"]["viewer"]["accounts"][0] = {"detail": [], "totals": []}
            return response

    fake = Quiet(retention=86400 + 60)
    await collect(sessions, fake)
    first = NOW - timedelta(hours=9)
    async with sessions.begin() as db:
        await db.execute(delete(TurnBucket).where(TurnBucket.bucket == first))
    fake.requests.clear()
    await collect(sessions, fake, NOW + poll.STEP)
    assert fake.requests == [(NOW + poll.STEP - poll.WINDOW, NOW + poll.STEP), (first, first + poll.STEP)]
    assert not await rows(sessions)


@pytest.mark.asyncio
async def test_no_settings_keeps_fresh_poll_without_guessing_history(sessions, caplog):
    def provider(url, **kwargs):
        if "settings" in kwargs["json"]["query"]:
            return SimpleNamespace(status_code=403, json=lambda: {"errors": [TOKEN]})
        return Cloudflare()(url, **kwargs)

    await collect(sessions, provider)
    assert (NOW - poll.STEP, TAG) in await rows(sessions)
    assert "deferring backfill" in caplog.text and TOKEN not in caplog.text
