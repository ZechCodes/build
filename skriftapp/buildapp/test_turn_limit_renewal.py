"""A quota refusal must not withdraw the signed-in direct WebRTC session."""

from datetime import UTC, datetime, timedelta

import pytest
from sqlalchemy import select

from buildapp import ice_servers, turn_logins
from buildapp.build_channel import provide_build_channel
from buildapp.models import AccountPolicy
from buildapp.skrift_app_test_support import on_database
from buildapp.test_disabled_account_access import account as account, skrift_app as skrift_app
from buildapp.test_rtc_sessions import check, issue
from buildapp.test_turn_logins import provider as provider, rows, servers
from buildapp.turn_models import PROVIDER, TurnBucket, TurnTag


@pytest.mark.parametrize("in_flight", [False, True])
def test_renewal_cutoff_keeps_direct_session(account, provider, monkeypatch, in_flight):
    now = datetime(2026, 12, 1, 0, 5, tzinfo=UTC)
    monkeypatch.setattr(turn_logins, "utc_now", lambda: now)
    body = issue(account).json()
    session = body["rtc_session_id"]
    assert body["turn_ttl_s"] == 600
    monkeypatch.setenv("TURN_PREVIEW_LIMITS", "1")

    async def warn(db):
        tag = await db.scalar(select(TurnTag.tag).where(TurnTag.user_id == account.user))
        for series in [PROVIDER, tag]:
            db.add(TurnBucket(environment=provide_build_channel(), key_id="test-key", tag=series,
                              bucket=now - timedelta(minutes=5), polled_at=now, egress_bytes=8_000_000_000))
        await db.commit()

    on_database(account.client, warn)
    warning = issue(account).json()
    assert warning["turn_notice"]["decision"] == "warning"
    assert warning["turn_ttl_s"] == 600 and warning["rtc_session_id"] == session

    async def cutoff(db):
        db.add(AccountPolicy(id=account.user, turn_limit_bytes=0))
        await db.commit()

    def provider_call(*args, **kwargs):
        assert in_flight
        on_database(account.client, cutoff)
        return servers("racing-login")

    monkeypatch.setattr(ice_servers, "ice_servers", provider_call)
    if not in_flight:
        on_database(account.client, cutoff)
    response = issue(account)
    payload = response.json()
    assert response.status_code == 200
    assert payload["iceServers"] == ice_servers.STUN_ONLY
    assert payload["rtc_session_id"] == session and "turn_ttl_s" not in payload
    assert payload["turn_notice"]["decision"] == "limit"
    assert payload["turn_notice"]["reset_at"]
    logins = rows(account)
    assert len(logins) == (3 if in_flight else 2)
    assert all(row.retry_at for row in logins)
    if in_flight:
        assert "racing-login" in {login.username for login in logins}
    check(account, session, True)
    account.disable()
    assert issue(account).status_code == 403
