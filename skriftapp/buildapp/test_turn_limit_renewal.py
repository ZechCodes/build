"""A quota refusal must not withdraw the signed-in direct WebRTC session."""

import pytest

from buildapp import ice_servers
from buildapp.models import AccountPolicy
from buildapp.skrift_app_test_support import on_database
from buildapp.test_disabled_account_access import account as account, skrift_app as skrift_app
from buildapp.test_rtc_sessions import check, issue
from buildapp.test_turn_logins import provider as provider, rows, servers


@pytest.mark.parametrize("in_flight", [False, True])
def test_renewal_cutoff_keeps_direct_session(account, provider, monkeypatch, in_flight):
    body = issue(account).json()
    session = body["rtc_session_id"]
    assert body["turn_ttl_s"] == 600
    monkeypatch.setenv("TURN_PREVIEW_LIMITS", "1")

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
    else:
        # Fresh, zero use through the beginning of this UTC month.
        from buildapp.clock import utc_now
        from buildapp import turn_limits
        async def fresh(*args):
            return turn_limits.Measurement(0, 0, True, utc_now(), False)
        monkeypatch.setattr(turn_limits, "measure", fresh)
    response = issue(account)
    payload = response.json()
    assert response.status_code == 200
    assert payload["iceServers"] == ice_servers.STUN_ONLY
    assert payload["rtc_session_id"] == session and "turn_ttl_s" not in payload
    assert payload["turn_notice"]["decision"] == "limit"
    assert payload["turn_notice"]["reset_at"]
    logins = rows(account)
    assert len(logins) == (2 if in_flight else 1)
    assert all(row.retry_at for row in logins)
    if in_flight:
        assert logins[-1].username == "racing-login"
    check(account, session, True)
    account.disable()
    assert issue(account).status_code == 403
