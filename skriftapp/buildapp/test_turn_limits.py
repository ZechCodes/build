"""No network. Exercise UTC accounting, mint and worker decisions separately."""

from datetime import UTC, datetime, timedelta

import pytest
from sqlalchemy import delete, select

from buildapp import ice_servers, test_usage_controller, turn_limits, turn_logins, turn_tags, usage_controller
from buildapp.db_test_support import add_account, add_member, session_maker_for
from buildapp.models import AccountPolicy
from buildapp.test_rtc_controller import (
    ICE_SERVERS_ROUTE_PATH as ICE, MINTED_SERVERS, _configure_key, client as client, sign_in_member,
)
from buildapp.turn_models import PROVIDER, UNTAGGED, TurnBucket, TurnLogin, TurnTag

usage_client = test_usage_controller.client


@pytest.fixture(autouse=True)
def channel(monkeypatch):
    for module in (turn_tags, turn_limits, turn_logins):
        monkeypatch.setattr(module, "provide_build_channel", lambda: "dev")


START = datetime(2026, 12, 1, tzinfo=UTC)
NOW = START + timedelta(minutes=30)
TAG = "a" * 32
KEY = "key-abc"
GB = 10**9


def series(amount, gaps=(), key=KEY):
    for i in range(6):
        if i not in gaps:
            for tag, size in [(PROVIDER, amount + GB), (TAG, amount), (UNTAGGED, GB)]:
                yield TurnBucket(environment="dev", key_id=key, bucket=START + timedelta(minutes=i * 5),
                                 tag=tag, egress_bytes=size if i == 0 else 0, polled_at=NOW)


def run(client, operation):
    async def apply():
        async with client.app.state.make_session() as db:
            result = await operation(db)
            await db.commit()
            return result
    with client.portal() as portal:
        return portal.call(apply)


def seed(client, user, amount, gaps=()):
    async def insert(db):
        db.add(TurnTag(user_id=user, tag=TAG, environment="dev"))
        db.add_all(series(amount, gaps))
    run(client, insert)


@pytest.fixture
def mints(client, monkeypatch):
    user = sign_in_member(client)
    monkeypatch.setattr(turn_logins, "utc_now", lambda: NOW)
    _configure_key(monkeypatch)
    calls = []

    def mint(*args, **kwargs):
        calls.append(kwargs)
        return MINTED_SERVERS

    monkeypatch.setattr(ice_servers, "ice_servers", mint)
    return user, calls


@pytest.mark.parametrize("size,notice", [(8*GB-1, None), (8*GB, "warning"), (10*GB, "limit")])
def test_preview_boundary_legacy_and_rollback(client, mints, monkeypatch, size, notice):
    user, calls = mints
    seed(client, user, size)
    assert client.post(ICE).json() == {"iceServers": MINTED_SERVERS}
    monkeypatch.setenv("TURN_PREVIEW_LIMITS", "1")
    result = client.post(ICE).json()
    assert result.get("turn_notice", {}).get("decision") == notice
    assert result["iceServers"] == (ice_servers.STUN_ONLY if notice == "limit" else MINTED_SERVERS)
    if notice:
        assert result["turn_notice"]["reset_at"] == "2027-01-01T00:00:00+00:00"
    if notice == "limit":
        assert len(calls) == 1
        assert run(client, lambda db: db.scalar(select(TurnLogin.retry_at))) == NOW
    monkeypatch.delenv("TURN_PREVIEW_LIMITS")
    assert client.post(ICE).json() == {"iceServers": MINTED_SERVERS}


@pytest.mark.parametrize("gaps,decision", [
    ((1,), "warning"), ((5,), "warning"), ((3,4,5), "warning"),
    ((2,3,4,5), "grace"), (range(6), "grace"),
])
def test_backfill_does_not_hide_outage_or_trigger_cutoff(client, mints, monkeypatch, gaps, decision):
    user, calls = mints
    monkeypatch.setenv("TURN_PREVIEW_LIMITS", "1")
    seed(client, user, 9*GB, gaps)
    result = client.post(ICE).json()
    assert result["turn_notice"]["decision"] == decision
    assert calls and result["iceServers"] == MINTED_SERVERS
    if decision == "grace":
        assert result["turn_notice"]["pause_at"]


def test_global_budget_counts_untagged_and_manual_stop_ignores_coverage(client, mints, monkeypatch):
    user, calls = mints
    seed(client, user, GB, (2,))
    monkeypatch.setenv("TURN_GLOBAL_LIMIT_BYTES", str(2*GB))
    assert client.post(ICE).json()["turn_notice"]["decision"] == "global"
    monkeypatch.delenv("TURN_GLOBAL_LIMIT_BYTES")
    monkeypatch.setenv("TURN_GLOBAL_STOP", "1")
    assert client.post(ICE).json()["turn_notice"]["decision"] == "stopped"
    assert not calls


def test_limit_requires_attribution(client, mints, monkeypatch):
    user, calls = mints
    seed(client, user, GB)
    monkeypatch.setenv("TURN_PREVIEW_LIMITS", "1")

    async def timeout(*args):
        raise TimeoutError

    monkeypatch.setattr(turn_tags, "_account_tag", timeout)
    result = client.post(ICE).json()
    assert result["turn_notice"]["decision"] == "retry"
    assert result["iceServers"] == ice_servers.STUN_ONLY and not calls


def test_enforced_provider_failure_never_retries_plain(client, monkeypatch):
    user, calls = sign_in_member(client), []
    seed(client, user, GB)

    def reject(*args):
        calls.append(args[2])
        raise ice_servers.IceServersUnavailable("failure")

    _configure_key(monkeypatch)
    monkeypatch.setattr(turn_logins, "utc_now", lambda: NOW)
    monkeypatch.setenv("TURN_PREVIEW_LIMITS", "1")
    monkeypatch.setattr(ice_servers, "_mint", reject)
    result = client.post(ICE).json()
    assert result["iceServers"] == ice_servers.STUN_ONLY and len(calls) == 1
    assert calls[0]["customIdentifier"] == TAG and result["turn_notice"]["decision"] == "retry"


@pytest.mark.parametrize("gaps", [(), (5,), (1,), (1, 2, 3, 4, 5)])
def test_worker_revokes_without_waiting_for_reconnect(client, mints, monkeypatch, gaps):
    user, _ = mints
    seed(client, user, 10*GB, gaps)
    assert client.post(ICE).json()["iceServers"] == MINTED_SERVERS
    monkeypatch.setenv("TURN_PREVIEW_LIMITS", "1")
    sent = []
    monkeypatch.setattr("buildapp.turn_revoke_http.revoke", lambda *a: sent.append(a[-1]) or True)
    run(client, lambda db: turn_logins.sweep(session_maker_for(db.bind), NOW))
    assert sent == ["minted-username"]


def test_usage_explains_only_current_month(usage_client, monkeypatch):
    from buildapp.db_test_support import sign_in_member as enroll
    monkeypatch.setattr(usage_controller, "utc_now", lambda: NOW)
    monkeypatch.setenv("TURN_PREVIEW_LIMITS", "1")
    _configure_key(monkeypatch)
    seed(usage_client, enroll(usage_client), 10*GB)
    assert usage_client.get("/api/usage").json()["turn"]["decision"] == "limit"
    assert "decision" not in usage_client.get("/api/usage?month=2026-11").json()["turn"]


@pytest.mark.asyncio
async def test_only_redeemed_preview_uses_override_and_counts_rotated_keys(db, monkeypatch):
    monkeypatch.setenv("TURN_PREVIEW_LIMITS", "1")
    monkeypatch.setenv("CF_TURN_KEY_ID", KEY)
    user = await add_account(db, "operator@example.test", administrator=True)
    db.add(AccountPolicy(id=user, turn_limit_bytes=4*GB))
    db.add(TurnTag(user_id=user, environment="dev", tag=TAG))
    db.add_all(series(2*GB))
    db.add_all(series(2*GB, key="old"))
    await db.commit()
    assert await turn_limits.evaluate(db, user, NOW) == turn_limits.Decision()
    await add_member(db, user, "operator@example.test")
    assert (await turn_limits.evaluate(db, user, NOW)).reason == "limit"
    next_month = datetime(2027, 1, 1, tzinfo=UTC)
    assert not (await turn_limits.evaluate(db, user, next_month + timedelta(minutes=14))).denied
    assert (await turn_limits.evaluate(db, user, next_month + timedelta(hours=24))).reason == "unavailable"


def test_rate_limit_only_pauses_new_mints(client, mints, monkeypatch):
    user, calls = mints
    seed(client, user, GB)
    monkeypatch.setenv("TURN_PREVIEW_LIMITS", "1")
    monkeypatch.setattr(turn_limits, "MINTS_PER_WINDOW", 1)
    assert client.post(ICE).json()["iceServers"] == MINTED_SERVERS
    result = client.post(ICE).json()
    assert result["iceServers"] == ice_servers.STUN_ONLY and len(calls) == 1
    assert result["turn_notice"]["decision"] == "rate"
    assert run(client, lambda db: db.scalar(select(TurnLogin.retry_at))) is None
    monkeypatch.setattr(turn_logins, "utc_now", lambda: NOW + timedelta(seconds=61))
    assert client.post(ICE).json()["iceServers"] == MINTED_SERVERS


def test_manual_stop_during_provider_call_saves_username_and_refuses_release(client, mints, monkeypatch):
    def provider(*args, **kwargs):
        monkeypatch.setenv("TURN_GLOBAL_STOP", "1")
        return MINTED_SERVERS

    monkeypatch.setattr(ice_servers, "ice_servers", provider)
    result = client.post(ICE).json()
    assert result["iceServers"] == ice_servers.STUN_ONLY
    assert result["turn_notice"]["decision"] == "stopped"
    login = run(client, lambda db: db.scalar(select(TurnLogin)))
    assert login.retry_at == NOW and login.username == "minted-username"


@pytest.mark.parametrize("used,hours", [(8*GB-1, 24), (8*GB, 1)])
def test_warn_before_pausing_renewals_then_resume_on_fresh_poll(client, mints, monkeypatch, used, hours):
    user, calls = mints
    seed(client, user, used)
    monkeypatch.setenv("TURN_PREVIEW_LIMITS", "1")
    pause = NOW + timedelta(hours=hours)
    monkeypatch.setattr(turn_logins, "utc_now", lambda: pause - timedelta(minutes=10))
    result = client.post(ICE).json()
    assert result["iceServers"] == MINTED_SERVERS
    assert result["turn_notice"]["decision"] == "grace"
    assert result["turn_notice"]["near_limit"] is (hours == 1)
    assert result["turn_notice"]["pause_at"] == pause.isoformat()
    monkeypatch.setattr(turn_logins, "utc_now", lambda: pause)
    result = client.post(ICE).json()
    assert len(calls) == 1 and result["iceServers"] == ice_servers.STUN_ONLY
    assert result["turn_notice"]["decision"] == "unavailable"
    assert result["turn_notice"]["retry_at"] == (pause + timedelta(minutes=5)).isoformat()
    assert run(client, lambda db: db.scalar(select(TurnLogin.retry_at))) is None

    async def restore(db):
        db.add(TurnBucket(environment="dev", key_id=KEY, bucket=pause - timedelta(minutes=5),
                          tag=PROVIDER, egress_bytes=0, polled_at=pause))

    run(client, restore)
    assert client.post(ICE).json()["iceServers"] == MINTED_SERVERS


@pytest.mark.asyncio
async def test_normal_poll_lag_is_quiet_and_historical_gaps_are_disclosed(db, monkeypatch):
    monkeypatch.setenv("TURN_PREVIEW_LIMITS", "1")
    monkeypatch.setenv("CF_TURN_KEY_ID", KEY)
    user = await add_account(db, "member@example.test")
    await add_member(db, user, "member@example.test")
    db.add(TurnTag(user_id=user, tag=TAG, environment="dev"))
    db.add_all(series(GB, (5,)))
    await db.commit()
    assert (await turn_limits.evaluate(db, user, NOW)).reason is None
    await db.execute(delete(TurnBucket).where(TurnBucket.bucket == START + timedelta(minutes=5)))
    assert (await turn_limits.evaluate(db, user, NOW)).reason == "incomplete"


@pytest.mark.asyncio
async def test_quota_read_budget_inside_renewable_tracking_deadline(db, monkeypatch):
    from sqlalchemy import event

    monkeypatch.setenv("TURN_PREVIEW_LIMITS", "1")
    user = await add_account(db, "timing@example.test")
    await add_member(db, user, "timing@example.test")
    statements = []

    def count(*args):
        statements.append(1)

    engine = db.get_bind()
    event.listen(engine, "before_cursor_execute", count)
    try:
        assert (await turn_limits.evaluate(db, user, NOW, issuing=True)).require_tag
        assert len(statements) <= 2
        statements.clear()
        monkeypatch.delenv("TURN_PREVIEW_LIMITS")
        assert not (await turn_limits.evaluate(db, user, NOW, issuing=True)).require_tag
        assert not statements
    finally:
        event.remove(engine, "before_cursor_execute", count)


@pytest.mark.asyncio
async def test_spend_alert_once_per_threshold_and_period(db, monkeypatch, caplog):
    monkeypatch.setenv("TURN_GLOBAL_LIMIT_BYTES", str(5*GB))
    db.add_all(series(3*GB))
    await db.commit()
    for _ in range(2):
        await turn_limits.candidates(db, NOW)
    assert caplog.text.count("TURN global budget") == 1
    assert "80%" in caplog.text
    db.add_all(series(GB, key="another"))
    await db.commit()
    await turn_limits.candidates(db, NOW)
    assert "100%" in caplog.text


@pytest.mark.parametrize("gaps", [(5,), (1,), (1, 2, 3, 4, 5)])
def test_confirmed_usage_denies_despite_lag_old_gap_or_outage(client, mints, monkeypatch, gaps):
    user, calls = mints
    seed(client, user, 11*GB, gaps)
    monkeypatch.setenv("TURN_PREVIEW_LIMITS", "1")
    if len(gaps) > 1:
        monkeypatch.setattr(turn_logins, "utc_now", lambda: NOW + timedelta(days=2))
    body = client.post(ICE).json()
    assert body["turn_notice"]["decision"] == "limit"
    assert body["iceServers"] == ice_servers.STUN_ONLY and not calls


@pytest.mark.asyncio
async def test_midmonth_key_rotation_uses_previous_coverage_for_grace(db, monkeypatch):
    monkeypatch.setenv("TURN_PREVIEW_LIMITS", "1")
    monkeypatch.setenv("CF_TURN_KEY_ID", "new-key")
    user = await add_account(db, "rotation@example.test")
    await add_member(db, user, "rotation@example.test")
    now = NOW + timedelta(days=15)
    for env, age in [("dev", 30), ("prod", 0)]:
        through = now - timedelta(minutes=age)
        db.add(TurnBucket(environment=env, key_id="old-key", tag=PROVIDER,
                          bucket=through - timedelta(minutes=5), polled_at=through, egress_bytes=0))
    await db.commit()
    decision = await turn_limits.evaluate(db, user, now)
    assert decision.reason == "grace" and not decision.denied
    assert decision.pause_at == now + timedelta(hours=23, minutes=30)
    db.add(TurnBucket(environment="dev", key_id="new-key", tag=PROVIDER,
                      bucket=now - timedelta(minutes=5), polled_at=now, egress_bytes=0))
    await db.commit()
    assert (await turn_limits.evaluate(db, user, now)).reason == "incomplete"
