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
